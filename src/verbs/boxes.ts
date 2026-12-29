import { basename } from 'node:path'
import { Api } from '../account/api.js'
import {
  type BoxOptions,
  type BoxRequest,
  type BoxSpec,
  boxOptions,
  checkBox,
  createBox,
  deleteBox,
  hoursLeft,
  listBoxes,
  restBox,
} from '../account/boxes.js'
import { closeConnections } from '../account/http.js'
import { chooseMachine, chosenMachine } from '../project/chosen.js'
import { parseOptions, UsageError } from './options.js'
import { currentProject, note } from './project.js'

export const CREATE_HELP = `Create an OpenCloudBox box and use it for this project

Usage: ocbox create [--cpu <n>] [--memory-gib <n>] [--disk-gib <n>] [--gpu-type <type>] [--gpu-count <n>] [--lifetime-seconds <n>] [--check] [--options]

  --cpu <n>                vCPU; the plan's default when left out
  --memory-gib <n>         memory in GiB; the plan's default when left out
  --disk-gib <n>           disk in GiB; the plan's default when left out
  --gpu-type <type>        a GPU type from --options; no GPU when left out
  --gpu-count <n>          number of GPUs; 1 when a GPU type is given and this is left out
  --lifetime-seconds <n>   the box is deleted after this; the longest your plan allows when left out
  --check                  price this box and create nothing
  --options                show what your plan allows, with two priced examples

A box stops by itself when nothing runs in it, and starts again when you use it.
`

const RESOURCES_USAGE =
  'ocbox create takes resources now: for example --cpu 4 --memory-gib 8. ocbox create --options lists what your plan allows'

/** One flag per box field, in the CLI's spelling of the field name. */
const RESOURCE_FLAGS = [
  { flag: 'cpu', field: 'cpu', wholeNumber: true },
  { flag: 'memory-gib', field: 'memoryGib', wholeNumber: true },
  { flag: 'disk-gib', field: 'diskGib', wholeNumber: true },
  { flag: 'gpu-type', field: 'gpuType', wholeNumber: false },
  { flag: 'gpu-count', field: 'gpuCount', wholeNumber: true },
  { flag: 'lifetime-seconds', field: 'lifetimeSeconds', wholeNumber: true },
] as const

export const LS_HELP = `List your OpenCloudBox boxes

Usage: ocbox ls

The box this project uses is marked with a star. The hours left on your plan follow the list.
`

export const STOP_HELP = `Stop an OpenCloudBox box: its files are kept, its programs end

Usage: ocbox stop [<box>]

The box this project uses, when you name none. It starts again when you use it.
`

export const PAUSE_HELP = `Pause an OpenCloudBox box: its files and its running programs are kept

Usage: ocbox pause [<box>]

The box this project uses, when you name none. Its programs go on when you use it again.
A box with a GPU cannot pause.
`

export const RM_HELP = `Delete an OpenCloudBox box and everything in it

Usage: ocbox rm <box>
`

function connect(): Api {
  const api = new Api(process.env)
  api.prepare()
  return api
}

function table(rows: readonly (readonly string[])[]): string {
  const widths = (rows[0] ?? []).map((_, at) =>
    Math.max(...rows.map((row) => (row[at] ?? '').length)),
  )
  return rows
    .map((row) => `${row.map((cell, at) => cell.padEnd(widths[at] ?? 0)).join('  ')}`.trimEnd())
    .map((line) => `${line}\n`)
    .join('')
}

/** `$0.05`, with as many decimals as the price really has. */
function dollars(usd: number): string {
  const [whole = '0', part = ''] = usd.toFixed(6).replace(/0+$/u, '').split('.')
  return `$${whole}.${part.padEnd(2, '0')}`
}

/** The GPU part of a shape, such as `2 h200`, or nothing for a CPU box. */
function gpuWords(spec: BoxSpec): string | undefined {
  if (spec.gpuType === undefined) return undefined
  return spec.gpuCount === undefined ? spec.gpuType : `${spec.gpuCount} ${spec.gpuType}`
}

/** The shape and price as a create note shows them. Fields left out print nothing. */
export function shapeLine(spec: BoxSpec): string {
  const parts: string[] = []
  if (spec.cpu !== undefined) parts.push(`${spec.cpu} CPU`)
  if (spec.memoryGib !== undefined) parts.push(`${spec.memoryGib} GB`)
  if (spec.diskGib !== undefined) parts.push(`${spec.diskGib} GB disk`)
  const gpu = gpuWords(spec)
  if (gpu !== undefined) parts.push(gpu)
  if (spec.usdPerHour !== undefined) parts.push(`${dollars(spec.usdPerHour)} an hour`)
  return parts.join(', ')
}

/** The short shape `ocbox ls` shows. Fields left out print nothing. */
function listShape(spec: BoxSpec | null | undefined): string {
  if (spec === null || spec === undefined) return ''
  const parts: string[] = []
  if (spec.cpu !== undefined) parts.push(`${spec.cpu} CPU`)
  if (spec.memoryGib !== undefined) parts.push(`${spec.memoryGib} GB`)
  const gpu = gpuWords(spec)
  if (gpu !== undefined) parts.push(gpu)
  return parts.join(', ')
}

function optionsTable(options: BoxOptions): string {
  const { cpuBox } = options
  const rows: string[][] = [['name', 'least', 'most', 'default']]
  for (const [name, range] of [
    ['cpu', cpuBox.cpu],
    ['memoryGib', cpuBox.memoryGib],
    ['diskGib', cpuBox.diskGib],
    ['lifetimeSeconds', cpuBox.lifetimeSeconds],
  ] as const)
    rows.push([name, String(range.min), String(range.max), String(range.default)])
  const lines = [table(rows)]
  if (options.gpuTypes.length === 0) lines.push('GPU types: none\n')
  for (const gpu of options.gpuTypes) {
    const perGpu = `${gpu.perGpu.cpu} CPU, ${gpu.perGpu.memoryGib} GB, ${gpu.perGpu.diskGib} GB disk`
    const lifetime = `${gpu.lifetimeSeconds.min} to ${gpu.lifetimeSeconds.max}, ${gpu.lifetimeSeconds.default} by default`
    lines.push(
      `${gpu.gpuType}: ${gpu.gpuCounts.join(', ')} GPUs; each ${perGpu}; lifetimeSeconds ${lifetime}; ${dollars(gpu.usdPerGpuHour)} per GPU an hour\n`,
    )
  }
  for (const example of cpuBox.examples)
    lines.push(`${shapeLine(example)} (${example.planHoursPerHour} plan hours an hour)\n`)
  return lines.join('')
}

/** Reads the resource flags into one requestedSpec, checking only that a number is a number. */
function requestedSpec(values: Readonly<Record<string, string>>): BoxRequest {
  const spec: Record<string, number | string> = {}
  for (const { flag, field, wholeNumber } of RESOURCE_FLAGS) {
    const value = values[flag]
    if (value === undefined) continue
    if (!wholeNumber) {
      spec[field] = value
      continue
    }
    if (!/^[0-9]+$/u.test(value))
      throw new UsageError(`--${flag} must be a whole number, not \`${value}\``)
    spec[field] = Number(value)
  }
  return spec
}

export async function create(args: readonly string[], signal: AbortSignal): Promise<number> {
  for (const arg of args) {
    if (arg === '--') break
    const name = arg.split('=')[0]
    if (name === '--size' || name === '--sizes') throw new UsageError(RESOURCES_USAGE)
  }
  const { values, switches, rest } = parseOptions(args, {
    values: RESOURCE_FLAGS.map(({ flag }) => flag),
    switches: ['check', 'options'],
  })
  if (rest.length > 0) throw new UsageError(`ocbox create does not take \`${rest[0]}\``)
  const spec = requestedSpec(values)
  const api = connect()
  try {
    if (switches.has('options')) {
      process.stdout.write(optionsTable(await boxOptions(api, signal)))
      return 0
    }
    if (switches.has('check')) {
      const checked = await checkBox(api, spec, signal)
      if (checked.ok) {
        process.stdout.write(`${shapeLine({ ...checked.box, usdPerHour: checked.usdPerHour })}\n`)
        if (checked.capacity === 'unknown')
          process.stdout.write('Free GPU capacity could not be confirmed.\n')
        return 0
      }
      process.stdout.write(`${checked.message}\n${checked.nextStep}\n`)
      if (checked.gpuAlternatives !== undefined && checked.gpuAlternatives.length > 0)
        process.stdout.write(
          `Free now: ${checked.gpuAlternatives.map(({ gpuCount, gpuType }) => `${gpuCount} ${gpuType}`).join(', ')}\n`,
        )
      return 1
    }
    const { root, state } = currentProject()
    const box = await createBox(api, { project: basename(root), spec, signal })
    chooseMachine(state, `box:${box.id}`)
    process.stdout.write(`${box.id}\n`)
    const shape = shapeLine(box.effectiveSpec ?? {})
    note(
      shape === ''
        ? 'the box is ready, and this project now runs on it'
        : `the box is ready, and this project now runs on it: ${shape}`,
    )
    return 0
  } finally {
    closeConnections()
  }
}

export async function ls(args: readonly string[], signal: AbortSignal): Promise<number> {
  parseOptions(args, {})
  const api = connect()
  try {
    // The hours are a courtesy: the list never waits on them failing.
    const [boxes, hours] = await Promise.all([
      listBoxes(api, signal),
      hoursLeft(api, signal).catch(() => undefined),
    ])
    let current: string | undefined
    try {
      current = chosenMachine(currentProject().state)
    } catch {
      // Not in a project: there is no box to mark.
    }
    if (boxes.length === 0) note('you have no boxes')
    process.stdout.write(
      table(
        boxes.map(({ id, normalizedState, effectiveSpec, createdAt }) => [
          current === `box:${id}` ? '*' : ' ',
          id,
          normalizedState,
          listShape(effectiveSpec),
          createdAt.slice(0, 16).replace('T', ' '),
        ]),
      ),
    )
    if (hours !== undefined) note(hours)
    return 0
  } finally {
    closeConnections()
  }
}

function boxId(name: string): string {
  const box = name.replace(/^box:/u, '')
  if (!/^[A-Za-z0-9_-]+$/u.test(box)) throw new UsageError(`\`${name}\` is not a box`)
  return box
}

/** The box that was named, else the one this project runs on. */
export function namedBox(name: string | undefined): string {
  if (name !== undefined) return boxId(name)
  const machine = chosenMachine(currentProject().state)
  if (machine?.startsWith('box:') !== true)
    throw new UsageError('This project does not run on a box. Name one; `ocbox ls` lists them')
  return boxId(machine)
}

export async function rest(
  how: 'stop' | 'pause',
  args: readonly string[],
  signal: AbortSignal,
): Promise<number> {
  const [name, ...more] = parseOptions(args, {}).rest
  if (more.length > 0) throw new UsageError(`ocbox ${how} takes one box`)
  const box = namedBox(name)
  try {
    await restBox(connect(), box, how, signal)
    note(how === 'stop' ? `${box} is stopped` : `${box} is paused, with its programs`)
    return 0
  } finally {
    closeConnections()
  }
}

export async function rm(args: readonly string[], signal: AbortSignal): Promise<number> {
  const [name, ...more] = parseOptions(args, {}).rest
  // Deleting cannot be undone, so the box is always named, never guessed.
  if (name === undefined || more.length > 0) throw new UsageError('Name the box to delete')
  const box = boxId(name)
  try {
    await deleteBox(connect(), box, signal)
  } finally {
    closeConnections()
  }
  try {
    const { state } = currentProject()
    if (chosenMachine(state) === `box:${box}`) chooseMachine(state, undefined)
  } catch {
    // Not in a project: nothing here pointed at the box.
  }
  return 0
}
