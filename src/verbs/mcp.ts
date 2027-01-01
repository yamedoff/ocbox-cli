import { basename } from 'node:path'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import * as z from 'zod'
import manifest from '../../package.json' with { type: 'json' }
import { Api } from '../account/api.js'
import {
  type BoxRequest,
  boxOptions,
  createBox,
  deleteBox,
  listBoxes,
  restBox,
} from '../account/boxes.js'
import { closeConnections } from '../account/http.js'
import { AccountError } from '../account/sign-in.js'
import { chooseMachine, chosenMachine } from '../project/chosen.js'
import { pullFromMachine } from '../project/pull.js'
import { runOnMachine } from '../project/run.js'
import { ProjectError } from '../project/scan.js'
import { TargetError } from '../targets/contract.js'
import { openTarget } from '../targets/open.js'
import { namedBox, shapeLine } from './boxes.js'
import { linkUrl } from './open.js'
import { parseOptions, UsageError } from './options.js'
import { count, currentProject, openPlace, type Project } from './project.js'

export const HELP = `Give an AI agent the same commands, over MCP

Usage: ocbox mcp

Your agent starts it by itself, in the project's folder. To add it to Claude Code:
  claude mcp add ocbox -- ocbox mcp
`

const INSTRUCTIONS = `Runs this project's commands on another machine while you edit files here.
Edit files locally as usual, then call run: it sends what changed and runs the command there.
Files that a command makes there stay there until you call pull.`

const on = z
  .string()
  .optional()
  .describe('Machine for this call only: box:id, docker:container, or the ssh: one in use')
const force = z.boolean().default(false)

/**
 * What an agent reads can talk it into things, so it may not name a new address to send the code
 * to. Boxes are in the person's own account and containers are theirs already; an ssh address has
 * to be the one the person chose in a terminal.
 */
function allowed(project: Project, name: string | undefined): string | undefined {
  if (name === undefined || /^(?:box|docker):/u.test(name)) return name
  if (name === process.env['OCBOX_ON'] || name === chosenMachine(project.state)) return name
  throw new UsageError(
    `An agent cannot choose \`${name}\` by itself. If it is yours, run this in a terminal, in the project's folder:\n  ocbox use ${name}`,
  )
}

interface Answer {
  [extra: string]: unknown
  content: { type: 'text'; text: string }[]
  isError?: boolean
}

function answer(text: string, isError = false): Answer {
  return { content: [{ type: 'text', text }], ...(isError ? { isError } : {}) }
}

/** What went wrong is for the agent to read and act on, so it is an answer too. */
async function told(action: () => Promise<Answer>): Promise<Answer> {
  try {
    return await action()
  } catch (error) {
    if (
      error instanceof TargetError ||
      error instanceof ProjectError ||
      error instanceof AccountError ||
      error instanceof UsageError
    )
      return answer(error.message, true)
    throw error
  }
}

const HEAD = 8_000
const TAIL = 24_000

/** Keeps the start and the end of a long output, where the cause and the result usually are. */
export class Output {
  #head = Buffer.alloc(0)
  #tail: Buffer[] = []
  #tailSize = 0
  #dropped = 0

  add(chunk: Uint8Array): void {
    const room = HEAD - this.#head.length
    if (room > 0) this.#head = Buffer.concat([this.#head, chunk.subarray(0, room)])
    const rest = Buffer.from(chunk.subarray(Math.max(0, room)))
    if (rest.length === 0) return
    this.#tail.push(rest)
    this.#tailSize += rest.length
    if (this.#tailSize < 2 * TAIL) return
    const all = Buffer.concat(this.#tail)
    this.#dropped += all.length - TAIL
    this.#tail = [all.subarray(-TAIL)]
    this.#tailSize = TAIL
  }

  toString(): string {
    const tail = Buffer.concat(this.#tail)
    const cut = Math.max(0, tail.length - TAIL)
    const dropped = this.#dropped + cut
    if (dropped === 0) return Buffer.concat([this.#head, tail]).toString('utf8')
    return `${this.#head.toString('utf8')}\n[... ${dropped} bytes left out ...]\n${tail.subarray(cut).toString('utf8')}`
  }
}

function buildServer(): McpServer {
  const server = new McpServer(
    { name: 'ocbox', version: manifest.version },
    { instructions: INSTRUCTIONS },
  )

  server.registerTool(
    'run',
    {
      description:
        'Send the files that changed here to the machine and run a shell command there, in the ' +
        'project. Returns the output and the exit code.',
      inputSchema: z.object({
        command: z.string().min(1).describe('A shell line, for example `npm test`'),
        folder: z.string().default('').describe('Folder of the project to run in'),
        force: force.describe('Replace files that also changed on the machine'),
        on,
      }),
    },
    ({ command, folder, force, on }, { mcpReq }) =>
      told(async () => {
        const project = currentProject()
        const { machine } = await openPlace(project, allowed(project, on))
        const output = new Output()
        const notes: string[] = []
        try {
          const result = await runOnMachine({
            ...project,
            machine,
            command,
            folder: insideProject(folder),
            replace: force,
            signal: mcpReq.signal,
            stdout: (chunk) => output.add(chunk),
            stderr: (chunk) => output.add(chunk),
            skipped: (files) => {
              for (const { path, reason } of files) notes.push(`left out ${path}: ${reason}`)
            },
          })
          if (result.kind === 'finished')
            return answer(
              [`exit code ${result.exitCode}`, ...notes, String(output)].join('\n'),
              result.exitCode !== 0,
            )
          return answer(
            [
              'The command did not run, and nothing was replaced. The machine has other versions of these files than were last sent:',
              ...result.paths,
              'If nobody changed them there, run with force to send the ones here. If somebody did, call pull to bring those changes here; pull with force would replace the ones here.',
            ].join('\n'),
            true,
          )
        } finally {
          await machine.close()
        }
      }),
  )

  server.registerTool(
    'pull',
    {
      description: 'Bring files that changed on the machine back to this computer.',
      inputSchema: z.object({
        force: force.describe("Take the machine's version of files that changed on both sides"),
        on,
      }),
    },
    ({ force, on }, { mcpReq }) =>
      told(async () => {
        const project = currentProject()
        const { machine } = await openPlace(project, allowed(project, on))
        try {
          const { written, removed, conflicts, skipped } = await pullFromMachine({
            ...project,
            machine,
            replace: force,
            signal: mcpReq.signal,
          })
          if (conflicts.length > 0)
            return answer(
              `Nothing was brought back. These changed on both sides:\n${conflicts.join('\n')}`,
              true,
            )
          return answer(
            [
              `Brought back ${count(written.length + removed.length)}`,
              ...written,
              ...removed.map((path) => `${path} (deleted)`),
              ...skipped.map((path) => `${path} (left out: this computer cannot hold it there)`),
            ].join('\n'),
          )
        } finally {
          await machine.close()
        }
      }),
  )

  server.registerTool(
    'use',
    {
      description:
        'Choose the box or container this project runs on, or say which machine it is. Only the ' +
        'person can choose an ssh machine, with `ocbox use` in a terminal.',
      inputSchema: z.object({
        machine: z.string().optional().describe('box:id or docker:container; leave out to ask'),
      }),
    },
    ({ machine }) =>
      told(async () => {
        const project = currentProject()
        const { root, state } = project
        if (machine === undefined) return answer(chosenMachine(state) ?? 'none')
        allowed(project, machine)
        await (await openTarget(machine, { root, environment: process.env })).close()
        chooseMachine(state, machine)
        return answer(`This project now runs on ${machine}`)
      }),
  )

  server.registerTool(
    'create_box',
    {
      description:
        'Create an OpenCloudBox box and use it for this project. Say what it needs; leave a ' +
        "field out for your plan's default. It costs money while it runs and stops by itself " +
        'when it is not used. Needs a sign-in (`ocbox login`).',
      inputSchema: z
        .object({
          cpu: z.number().int().min(1).optional(),
          memoryGib: z.number().int().min(1).optional(),
          diskGib: z.number().int().min(1).optional(),
          gpuType: z.string().optional(),
          gpuCount: z.number().int().min(1).optional(),
          lifetimeSeconds: z.number().int().min(1).optional(),
        })
        .strict(),
    },
    (args, { mcpReq }) =>
      told(async () => {
        const { root, state } = currentProject()
        const spec: Record<string, number | string> = {}
        for (const field of [
          'cpu',
          'memoryGib',
          'diskGib',
          'gpuType',
          'gpuCount',
          'lifetimeSeconds',
        ] as const) {
          const value = args[field]
          if (value !== undefined) spec[field] = value
        }
        const box = await createBox(new Api(process.env), {
          project: basename(root),
          spec: spec as BoxRequest,
          signal: mcpReq.signal,
        })
        chooseMachine(state, `box:${box.id}`)
        const shape = shapeLine(box.effectiveSpec ?? {})
        return answer(
          shape === ''
            ? `This project now runs on box:${box.id}`
            : `This project now runs on box:${box.id}: ${shape}`,
        )
      }),
  )

  server.registerTool(
    'box_options',
    {
      description:
        'What your plan lets you ask for: the range and default of each field, GPU types, ' +
        'longest lifetime, and two priced examples.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    (_, { mcpReq }) =>
      told(async () =>
        answer(JSON.stringify(await boxOptions(new Api(process.env), mcpReq.signal))),
      ),
  )

  server.registerTool(
    'list_boxes',
    {
      description: 'List your OpenCloudBox boxes.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    (_, { mcpReq }) =>
      told(async () => {
        const api = new Api(process.env)
        const boxes = await listBoxes(api, mcpReq.signal)
        return answer(
          JSON.stringify({
            boxes: boxes.map(({ id, normalizedState, effectiveSpec }) => ({
              id,
              state: normalizedState,
              ...(effectiveSpec?.cpu === undefined ? {} : { cpu: effectiveSpec.cpu }),
              ...(effectiveSpec?.memoryGib === undefined
                ? {}
                : { memoryGib: effectiveSpec.memoryGib }),
              ...(effectiveSpec?.diskGib === undefined ? {} : { diskGib: effectiveSpec.diskGib }),
              ...(effectiveSpec?.gpuType === undefined ? {} : { gpuType: effectiveSpec.gpuType }),
              ...(effectiveSpec?.gpuCount === undefined
                ? {}
                : { gpuCount: effectiveSpec.gpuCount }),
            })),
          }),
        )
      }),
  )

  server.registerTool(
    'open',
    {
      description:
        "Make a link to a port on this project's OpenCloudBox box and return its address. The " +
        'address opens the app in a browser.',
      inputSchema: z.object({
        port: z.number().int().describe('Port inside the box, for example 3000'),
        on,
      }),
    },
    ({ port, on }, { mcpReq }) =>
      told(async () => {
        const project = currentProject()
        const { name, machine } = await openPlace(project, allowed(project, on))
        try {
          return answer(await linkUrl(name, port, mcpReq.signal))
        } finally {
          await machine.close()
        }
      }),
  )

  for (const [how, description] of [
    ['stop', 'Stop an OpenCloudBox box. Its files are kept and its programs end.'],
    ['pause', 'Pause an OpenCloudBox box. Its files and its running programs are kept.'],
  ] as const)
    server.registerTool(
      `${how}_box`,
      {
        description: `${description} It starts again when it is used.`,
        inputSchema: z.object({
          box: z
            .string()
            .regex(/^(?:box:)?[A-Za-z0-9_-]+$/u)
            .optional()
            .describe('The box this project runs on, if left out'),
        }),
      },
      ({ box }, { mcpReq }) =>
        told(async () => {
          const id = namedBox(box)
          await restBox(new Api(process.env), id, how, mcpReq.signal)
          return answer(how === 'stop' ? `Stopped ${id}` : `Paused ${id}`)
        }),
    )

  server.registerTool(
    'delete_box',
    {
      description: 'Delete an OpenCloudBox box and everything in it. This cannot be undone.',
      inputSchema: z.object({ box: z.string().regex(/^(?:box:)?[A-Za-z0-9_-]+$/u) }),
      annotations: { destructiveHint: true },
    },
    ({ box }, { mcpReq }) =>
      told(async () => {
        const id = box.replace(/^box:/u, '')
        await deleteBox(new Api(process.env), id, mcpReq.signal)
        const { state } = currentProject()
        if (chosenMachine(state) === `box:${id}`) chooseMachine(state, undefined)
        return answer(`Deleted ${id}`)
      }),
  )

  return server
}

function insideProject(folder: string): string {
  const parts = folder.split(/[\\/]+/u).filter((part) => part !== '' && part !== '.')
  if (/^(?:[\\/]|[A-Za-z]:)/u.test(folder) || parts.includes('..'))
    throw new UsageError('Name a folder inside the project')
  return parts.join('/')
}

/** Serves until the agent closes its end. */
export async function mcp(args: readonly string[], signal: AbortSignal): Promise<number> {
  if (parseOptions(args, {}).rest.length > 0) throw new UsageError('ocbox mcp takes no arguments')
  try {
    serveStdio(buildServer)
    await new Promise<void>((resolve) => {
      process.stdin.once('end', resolve)
      process.stdin.once('close', resolve)
      signal.addEventListener('abort', () => resolve(), { once: true })
    })
  } finally {
    closeConnections()
  }
  return 0
}
