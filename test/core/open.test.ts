import { type ChildProcess, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

interface Call {
  readonly line: string
  readonly token: string
  readonly body: Record<string, unknown>
}
type Reply = readonly [status: number, body: unknown]
interface Ran {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

const LINK = 'https://app.opencloudbox.dev/open/lnk_0123456789abcdef0123456789abcdef'
const AT = 'POST /v1/sessions/ses_1/links'
const windows = process.platform === 'win32'
const launcher = process.platform === 'darwin' ? 'open' : 'xdg-open'

const link = (url = LINK) => ({
  id: 'lnk_0123456789abcdef0123456789abcdef',
  sessionId: 'ses_1',
  target: { port: 3000 },
  access: 'private',
  wakesBox: true,
  url,
  createdAt: '2026-12-30T17:00:00.000Z',
})

const refused = (status: number, reasonCode: string, message: string, nextStep: string): Reply => [
  status,
  { error: { code: 'X', reasonCode, message, nextStep } },
]

let base: string
let project: string
let server: Server
let calls: Call[]
let answer: (call: Call) => Reply
let environment: Record<string, string>
let browserLog: string

/** Replaces the platform's launcher with one that records how it was called. */
function stubBrowser(exit: number): void {
  if (windows) return
  mkdirSync(join(base, 'bin'), { recursive: true })
  writeFileSync(
    join(base, 'bin', launcher),
    `#!/bin/sh\nprintf '%s|%s\\n' "$#" "$1" >> '${browserLog}'\nexit ${exit}\n`,
    { mode: 0o755 },
  )
}

/** A launcher that stays up as long as a browser would, and records its own process id. */
function stubStayingBrowser(pidFile: string): void {
  if (windows) return
  mkdirSync(join(base, 'bin'), { recursive: true })
  writeFileSync(
    join(base, 'bin', launcher),
    `#!/bin/sh\nprintf '%s|%s\\n' "$#" "$1" >> '${browserLog}'\necho $$ > '${pidFile}'\nexec sleep 20\n`,
    { mode: 0o755 },
  )
}

const browserSeen = (): string[] =>
  existsSync(browserLog)
    ? readFileSync(browserLog, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
    : []

/** Started asynchronously, so the fake API in this process can answer it. */
const ocbox = (args: readonly string[], extra: Record<string, string> = {}): Promise<Ran> =>
  new Promise((done, fail) => {
    const child = spawn(process.execPath, [resolve('dist/index.js'), ...args], {
      cwd: project,
      env: { ...environment, ...extra },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.once('error', fail)
    child.once('close', (status) => done({ status, stdout, stderr }))
  })

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-open-')))
  project = join(base, 'project')
  mkdirSync(join(project, '.git'), { recursive: true })
  calls = []
  answer = () => [201, link()]
  server = createServer((request, response) => {
    let text = ''
    request.on('data', (chunk) => {
      text += chunk
    })
    request.on('end', () => {
      const call: Call = {
        line: `${request.method} ${request.url}`,
        token: request.headers.authorization ?? '',
        body: JSON.parse(text || '{}'),
      }
      calls.push(call)
      const said = answer(call)
      response.writeHead(said[0], { 'content-type': 'application/json' })
      response.end(JSON.stringify(said[1]))
    })
  })
  await new Promise<void>((resolve) => void server.listen(0, '127.0.0.1', resolve))
  browserLog = join(base, 'browser.log')
  stubBrowser(0)
  environment = {
    HOME: base,
    USERPROFILE: base,
    LOCALAPPDATA: base,
    APPDATA: base,
    XDG_STATE_HOME: base,
    XDG_CONFIG_HOME: base,
    PATH: `${join(base, 'bin')}${delimiter}${process.env['PATH'] ?? ''}`,
    OCBOX_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    OCBOX_TOKEN: 'given',
  }
})
afterEach(() => {
  server.closeAllConnections()
  server.close()
  rmSync(base, { recursive: true, force: true })
})

describe('ocbox open', () => {
  it.skipIf(windows)('makes a link on the box the project runs on and opens it', async () => {
    expect((await ocbox(['use', 'box:ses_1'])).status).toBe(0)
    const result = await ocbox(['open', '3000'])
    expect(result).toMatchObject({ status: 0, stdout: `${LINK}\n`, stderr: '' })
    expect(calls).toEqual([{ line: AT, token: 'Bearer given', body: { target: { port: 3000 } } }])
    expect(browserSeen()).toEqual([`1|${LINK}`])
  })

  it('uses the box named with --on, and --print alone prints the address', async () => {
    expect((await ocbox(['use', 'box:ses_1'])).status).toBe(0)
    answer = () => [201, link('https://app.opencloudbox.dev/open/lnk_other')]
    const result = await ocbox(['open', '--print', '--on', 'box:ses_2', '4000'])
    expect(result).toMatchObject({
      status: 0,
      stdout: 'https://app.opencloudbox.dev/open/lnk_other\n',
      stderr: '',
    })
    expect(calls).toEqual([
      {
        line: 'POST /v1/sessions/ses_2/links',
        token: 'Bearer given',
        body: { target: { port: 4000 } },
      },
    ])
    expect(browserSeen()).toEqual([])
  })

  it.skipIf(windows)(
    'hands the address to the browser as one argument, without a shell',
    async () => {
      const odd = 'https://app.opencloudbox.dev/open/lnk_0;touch pwned'
      answer = () => [201, link(odd)]
      const result = await ocbox(['open', '--on', 'box:ses_1', '3000'])
      expect(result).toMatchObject({ status: 0, stdout: `${odd}\n` })
      expect(browserSeen()).toEqual([`1|${odd}`])
      expect(existsSync(join(project, 'pwned'))).toBe(false)
    },
  )

  it.skipIf(windows)('prints the address and exits 0 when no browser can be opened', async () => {
    stubBrowser(1)
    const result = await ocbox(['open', '--on', 'box:ses_1', '3000'])
    expect(result).toMatchObject({
      status: 0,
      stdout: `${LINK}\n`,
      stderr: 'ocbox: no browser could be opened\n',
    })
    expect(browserSeen()).toEqual([`1|${LINK}`])
  })

  it.skipIf(windows)(
    'takes a launcher that keeps running as opened, and exits before it ends',
    async () => {
      const pidFile = join(base, 'browser.pid')
      stubStayingBrowser(pidFile)
      const started = Date.now()
      const result = await ocbox(['open', '--on', 'box:ses_1', '3000'])
      const took = Date.now() - started
      const pid = Number(readFileSync(pidFile, 'utf8').trim())
      try {
        expect(result).toMatchObject({ status: 0, stdout: `${LINK}\n`, stderr: '' })
        expect(browserSeen()).toEqual([`1|${LINK}`])
        // The launcher stays 20 s, so ocbox said yes within its own wait and ended well before it.
        expect(took).toBeLessThan(10_000)
        expect(() => process.kill(pid, 0)).not.toThrow()
      } finally {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // Already gone.
        }
      }
    },
  )

  it.each(['0', '65536', '2280', '2281', '22220', 'abc', '3.5', '3000x'])(
    'refuses a port that cannot be opened: %s',
    async (port) => {
      const result = await ocbox(['open', '--print', '--on', 'box:ses_1', port])
      expect(result.status).toBe(2)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('A port goes from 1 to 65535, except 2280, 2281 and 22220.')
      expect(calls).toEqual([])
      expect(browserSeen()).toEqual([])
    },
  )

  it('asks for exactly one port', async () => {
    for (const args of [['open'], ['open', '--print', '3000', '4000']]) {
      const result = await ocbox(args)
      expect(result.status).toBe(2)
      expect(result.stderr).toContain('Say one port to open')
    }
    expect(calls).toEqual([])
  })

  it('says what to do when the project has no box', async () => {
    const result = await ocbox(['open', '3000'])
    expect(result.status).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('Say where to run')
    expect(calls).toEqual([])
    expect(browserSeen()).toEqual([])
  })

  it.each(['ssh:me@example.com', 'docker:my-app'])(
    'explains in one sentence that links need a box on %s',
    async (machine) => {
      const result = await ocbox(['open', '--on', machine, '3000'])
      expect(result.status).toBe(125)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe('ocbox: Links need an OpenCloudBox box for now.\n')
      expect(calls).toEqual([])
      expect(browserSeen()).toEqual([])
    },
  )

  it('shows the refusal the service gave, with its next step', async () => {
    answer = () =>
      refused(
        409,
        'link_limit_reached',
        'This box has as many links as it can have.',
        'Delete a link you no longer need and try again.',
      )
    const result = await ocbox(['open', '--print', '--on', 'box:ses_1', '3000'])
    expect(result.status).toBe(125)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe(
      'ocbox: This box has as many links as it can have. Delete a link you no longer need and try again.\n',
    )
    expect(calls).toEqual([{ line: AT, token: 'Bearer given', body: { target: { port: 3000 } } }])
  })
})

describe('the open tool of ocbox mcp', () => {
  let child: ChildProcess
  let next = 0
  const waiting = new Map<number, (message: Record<string, never>) => void>()

  const ask = (method: string, params: object): Promise<Record<string, never>> =>
    new Promise((done) => {
      next += 1
      waiting.set(next, done)
      child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: next, method, params })}\n`)
    })
  const call = async (name: string, args: object = {}): Promise<{ text: string; bad: boolean }> => {
    const result = await ask('tools/call', { name, arguments: args })
    const { content, isError } = result as unknown as {
      content: { text: string }[]
      isError?: boolean
    }
    return { text: content[0]?.text ?? '', bad: isError === true }
  }

  beforeEach(async () => {
    next = 0
    waiting.clear()
    child = spawn(process.execPath, [resolve('dist/index.js'), 'mcp'], {
      cwd: project,
      env: environment,
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    createInterface({ input: child.stdout as NodeJS.ReadableStream }).on('line', (line) => {
      const { id, result } = JSON.parse(line) as { id: number; result: Record<string, never> }
      waiting.get(id)?.(result)
    })
    const { serverInfo } = await ask('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    })
    expect(serverInfo).toMatchObject({ name: 'ocbox' })
    child.stdin?.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
  })
  // Windows keeps the folder until the program that runs in it has ended.
  afterEach(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const ended = new Promise((done) => child.once('exit', done))
    child.kill('SIGKILL')
    await ended
  })

  it('returns the address and never opens a browser', async () => {
    expect((await ocbox(['use', 'box:ses_1'])).status).toBe(0)
    const { tools } = await ask('tools/list', {})
    const names = (tools as unknown as { name: string }[]).map(({ name }) => name)
    expect(names).toContain('open')
    expect(await call('open', { port: 3000 })).toEqual({ text: LINK, bad: false })
    expect(calls).toEqual([{ line: AT, token: 'Bearer given', body: { target: { port: 3000 } } }])
    expect(browserSeen()).toEqual([])
  })

  it('says why a port or a machine cannot be opened', async () => {
    expect(await call('open', { port: 3000 })).toMatchObject({
      text: expect.stringContaining('Say where to run'),
      bad: true,
    })
    expect(await call('open', { port: 0, on: 'box:ses_1' })).toMatchObject({
      text: expect.stringContaining('A port goes from 1 to 65535'),
      bad: true,
    })
    expect(await call('open', { port: 3000, on: 'docker:my-app' })).toEqual({
      text: 'Links need an OpenCloudBox box for now.',
      bad: true,
    })
    expect(calls).toEqual([])
  })

  it('returns a refusal from the service as an error answer, with its next step', async () => {
    answer = () =>
      refused(
        404,
        'not_found',
        'There is no box with that id.',
        'Check the box id with `ocbox ls`.',
      )
    expect(await call('open', { port: 3000, on: 'box:ses_1' })).toEqual({
      text: 'There is no box with that id. Check the box id with `ocbox ls`.',
      bad: true,
    })
  })
})
