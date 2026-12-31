import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Api } from '../../src/account/api.js'
import { createBox, hoursLeft, restBox, startBox } from '../../src/account/boxes.js'
import { signInWithBrowser, signOut } from '../../src/account/browser-sign-in.js'
import { neverConnected } from '../../src/account/http.js'
import {
  accessToken,
  apiAddress,
  NotReached,
  readSignIn,
  requestTokens,
  saveSignIn,
  signInPath,
} from '../../src/account/sign-in.js'
import { INSTALL_LINE, olderThan } from '../../src/account/version.js'
import { runOnMachine } from '../../src/project/run.js'
import { hashOf } from '../../src/project/scan.js'
import { openBox, PATIENCE, sshConfig } from '../../src/targets/box.js'
import { type Changes, type RunOutcome, TargetError } from '../../src/targets/contract.js'

interface Call {
  readonly line: string
  readonly token: string
  readonly key: string | undefined
  readonly accept: string | undefined
  /** The position a live answer goes on from. */
  readonly after: string | undefined
  readonly body: Record<string, unknown>
}
type Answer =
  | readonly [status: number, body: unknown]
  | 'silence'
  | ((live: ServerResponse) => void)

let server: Server
let calls: Call[]
let answer: (call: Call) => Answer
let home: string
let environment: Record<string, string>

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-box-')))
  calls = []
  server = createServer((request, response) => {
    let text = ''
    request.on('data', (chunk) => {
      text += chunk
    })
    request.on('end', () => {
      const form = request.headers['content-type'] === 'application/x-www-form-urlencoded'
      const call: Call = {
        line: `${request.method} ${request.url}`,
        token: request.headers.authorization ?? '',
        key: request.headers['idempotency-key'] as string | undefined,
        accept: request.headers.accept,
        after: request.headers['last-event-id'] as string | undefined,
        body: form ? Object.fromEntries(new URLSearchParams(text)) : JSON.parse(text || '{}'),
      }
      calls.push(call)
      const said = answer(call)
      if (said === 'silence') return
      if (typeof said === 'function') {
        response.writeHead(202, { 'content-type': 'text/event-stream; charset=utf-8' })
        said(response)
        return
      }
      response.writeHead(said[0], { 'content-type': 'application/json', 'retry-after': '0' })
      response.end(JSON.stringify(said[1]))
    })
  })
  await new Promise<void>((resolve) => void server.listen(0, '127.0.0.1', resolve))
  environment = {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: home,
    XDG_STATE_HOME: home,
    OCBOX_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    OCBOX_TOKEN: 'given',
  }
})
const patience = { ...PATIENCE }
afterEach(() => {
  Object.assign(PATIENCE, patience)
  server.closeAllConnections()
  server.close()
  rmSync(home, { recursive: true, force: true })
})

const ended = (exitCode: number, stdout: string, stderr = ''): Answer => [
  202,
  { id: 'exe_1', result: { kind: 'command', exitCode, stdout, stderr, truncated: false } },
]

async function run(
  changes: Partial<Changes> = {},
  options: { folder?: string; signal?: AbortSignal; onOutput?: (out: string) => void } = {},
): Promise<{ outcome: RunOutcome; out: string; err: string; applied: number }> {
  const box = await openBox('ses_1', { root: '/project', environment })
  const seen = { out: '', err: '', applied: 0 }
  const outcome = await box.run({
    changes: { write: [], remove: [], ...changes },
    command: 'npm test',
    folder: options.folder ?? '',
    known: true,
    signal: options.signal ?? new AbortController().signal,
    applied: () => {
      seen.applied += 1
    },
    stdout: (chunk) => {
      seen.out += Buffer.from(chunk)
      options.onOutput?.(seen.out)
    },
    stderr: (chunk) => {
      seen.err += Buffer.from(chunk)
    },
  })
  return { outcome, ...seen }
}
/** Runs the built `ocbox` against the local test service, without blocking its answers. */
async function cli(
  args: readonly string[],
  cwd: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [resolve('dist/index.js'), ...args], {
    cwd,
    env: { ...process.env, ...environment },
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const status = await new Promise<number | null>((done) => child.on('close', done))
  return { status, stdout, stderr }
}

/** A project folder for `ocbox` to run in. */
function project(): string {
  const root = join(home, 'project')
  mkdirSync(join(root, '.git'), { recursive: true })
  return root
}

/** A FileWrite for a test: the bytes are in memory and read every time they are asked for. */
const written = (path: string, content: string | Buffer, base: string | null = null) => {
  const bytes = Buffer.from(content)
  return {
    path,
    size: bytes.length,
    read: () => Promise.resolve(bytes),
    hash: hashOf(bytes),
    executable: path.endsWith('.sh'),
    base,
  }
}
const file = (path: string, base: string | null) => written(path, path, base)

describe('a hosted box', () => {
  it('sends small edits and the command in one request', async () => {
    answer = () => ended(3, 'out', 'err')
    const base = 'b'.repeat(64)
    const result = await run(
      { write: [file('a.txt', base), file('b.sh', null), file('c.txt', 'any')] },
      { folder: 'my app' },
    )
    expect(result).toEqual({
      outcome: { kind: 'finished', exitCode: 3 },
      out: 'out',
      err: 'err',
      applied: 1,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      line: 'POST /v1/sessions/ses_1/executions',
      token: 'Bearer given',
      body: {
        command: "cd 'my app' || exit\nnpm test",
        wait: true,
        files: [
          { path: 'a.txt', content: Buffer.from('a.txt').toString('base64'), mode: 420, base },
          { path: 'b.sh', mode: 493, base: null },
          { path: 'c.txt', mode: 420 },
        ],
      },
    })
    const files = calls[0]?.body['files'] as readonly object[] | undefined
    expect(files?.[2]).toBeDefined()
    expect(files?.[2]).not.toHaveProperty('base')
  })

  it('names the files that also changed in the box', async () => {
    answer = () => ended(97, '', 'ocb: the command did not run: box_edited: ["a.txt"]\n')
    const result = await run({ write: [file('a.txt', null)] })
    expect(result).toMatchObject({ outcome: { kind: 'refused', paths: ['a.txt'] }, applied: 0 })
  })

  describe('with more changes than fit beside a command', () => {
    const many = Array.from({ length: 60 }, (_, at) =>
      file(`f${at}.txt`, at === 0 ? null : 'b'.repeat(64)),
    )
    const PUSH = 'POST /v1/sessions/ses_1/source/files'
    const RUN = 'POST /v1/sessions/ses_1/executions'
    const SSH = 'POST /v1/sessions/ses_1/ssh-access'
    const lines = () => calls.map(({ line }) => line)
    const refuse = (status: number, reasonCode: string, more: object = {}): Answer => [
      status,
      { error: { code: 'X', reasonCode, message: 'no', ...more } },
    ]
    const service = (push: () => Answer) => {
      answer = ({ line }) => {
        if (line === PUSH) return push()
        // No box answers SSH here; that it was asked for is what a test looks at.
        return line === SSH ? refuse(500, 'no_ssh') : ended(0, 'ran')
      }
    }
    const taken = (): Answer => [200, { version: 2, state: 'succeeded' }]

    it('sends them again under the same key when no answer came', async () => {
      let lost = 1
      service(() => (lost-- > 0 ? [502, 'not the service'] : taken()))
      const result = await run({ write: many })
      expect(result).toMatchObject({ outcome: { kind: 'finished' }, applied: 1 })
      expect(lines()).toEqual([PUSH, PUSH, RUN])
      expect(calls[1]).toEqual(calls[0])
    })

    it('says so in plain words when no answer comes at all', async () => {
      server.removeAllListeners('request')
      let asked = 0
      server.on('request', (request) => {
        asked += 1
        request.socket.destroy()
      })
      await expect(run({ write: many })).rejects.toThrow(
        new TargetError(
          'The box did not confirm that it took the files, so the command did not run. Run it again: ocbox then finds out what arrived.',
        ),
      )
      expect(asked).toBe(3)
    })

    it('sends only what changed, then runs the command', async () => {
      service(taken)
      const gone = 'c'.repeat(64)
      const result = await run({
        write: many,
        remove: [
          { path: 'old.txt', base: gone },
          { path: 'any.txt', base: 'any' },
        ],
      })
      expect(result).toMatchObject({
        outcome: { kind: 'finished', exitCode: 0 },
        out: 'ran',
        applied: 1,
      })
      expect(lines()).toEqual([PUSH, RUN])
      const [push, start] = calls
      expect(push?.body['files']).toHaveLength(60)
      expect((push?.body['files'] as unknown[] | undefined)?.slice(0, 2)).toEqual([
        {
          path: 'f0.txt',
          content: Buffer.from('f0.txt').toString('base64'),
          mode: 420,
          base: null,
        },
        {
          path: 'f1.txt',
          content: Buffer.from('f1.txt').toString('base64'),
          mode: 420,
          base: 'b'.repeat(64),
        },
      ])
      expect(push?.body['remove']).toEqual([{ path: 'old.txt', base: gone }, { path: 'any.txt' }])
      expect(start?.body).toEqual({ command: 'npm test', wait: true })
      expect(start?.key).not.toBe(push?.key)
    })

    it('sends a removal this way too, and an executable file with its mode', async () => {
      service(taken)
      await run({ write: [file('b.sh', 'any')], remove: [{ path: 'a', base: 'c'.repeat(64) }] })
      expect(lines()).toEqual([PUSH, RUN])
      expect(calls[0]?.body['files']).toEqual([
        { path: 'b.sh', content: Buffer.from('b.sh').toString('base64'), mode: 493 },
      ])
    })

    it('names the files that also changed in the box, and runs nothing', async () => {
      service(() => refuse(409, 'box_edited', { conflictPaths: ['f1.txt', 'f2.txt'] }))
      expect(await run({ write: many })).toMatchObject({
        outcome: { kind: 'refused', paths: ['f1.txt', 'f2.txt'] },
        applied: 0,
      })
      expect(lines()).toEqual([PUSH])
    })

    it('uses SSH when the box does not take changes, or the service does not know them', async () => {
      for (const said of [
        refuse(409, 'api_source_changes_unavailable'),
        refuse(422, 'api_request_field_invalid'),
        refuse(400, 'api_request_invalid'),
        refuse(422, 'api_source_files_invalid'),
        [413, 'too large'] as const,
      ]) {
        calls = []
        service(() => said)
        await expect(run({ write: many })).rejects.toThrow()
        // Between the two it asks whether this version is still supported.
        expect(lines().filter((line) => line !== 'GET /v1/meta')).toEqual([PUSH, SSH])
      }
    })

    it('uses SSH at once for what is too large for a request', async () => {
      service(taken)
      const large = written('large', Buffer.alloc(2 * 1024 * 1024 + 1))
      const lots = Array.from({ length: 201 }, (_, at) => file(`f${at}`, null))
      for (const write of [[large], lots]) {
        calls = []
        await expect(run({ write })).rejects.toThrow()
        expect(lines()).toEqual([SSH])
      }
    })

    it('repeats a push that had no clear answer under the same key', async () => {
      let asked = 0
      service(() => (++asked === 1 ? refuse(503, 'provider_timeout') : taken()))
      expect(await run({ write: many })).toMatchObject({ applied: 1, out: 'ran' })
      expect(lines()).toEqual([PUSH, PUSH, RUN])
      expect(calls[1]?.key).toBe(calls[0]?.key)
    })

    it('says that the box could not take the files', async () => {
      service(() => [200, { version: 2, state: 'failed', reason: 'disk_full' }])
      await expect(run({ write: many })).rejects.toThrow('did not take the files: disk full')
      expect(lines()).toEqual([PUSH])
    })

    it('remembers what arrived when the caller stops meanwhile, and runs nothing', async () => {
      const stop = new AbortController()
      service(() => {
        stop.abort()
        return taken()
      })
      const box = await openBox('ses_1', { root: '/project', environment })
      let applied = 0
      const ran = box.run({
        changes: { write: many, remove: [] },
        command: 'npm test',
        folder: '',
        known: true,
        signal: stop.signal,
        applied: () => {
          applied += 1
        },
        stdout: () => {},
        stderr: () => {},
      })
      await expect(ran).rejects.toThrow()
      expect(applied).toBe(1)
      expect(lines()).toEqual([PUSH])
    })
  })

  it('starts a stopped box and runs then', async () => {
    let running = false
    answer = ({ line }) => {
      if (line === 'POST /v1/sessions/ses_1/start') {
        running = true
        return [202, {}]
      }
      if (line === 'GET /v1/sessions/ses_1')
        return [200, { normalizedState: running ? 'running' : 'stopped' }]
      if (running) return ended(0, 'ran')
      return [409, { error: { code: 'X', reasonCode: 'box_stopped', message: 'stopped' } }]
    }
    expect(await run()).toMatchObject({ outcome: { kind: 'finished', exitCode: 0 }, out: 'ran' })
  })

  it('passes on an exit code of 97 that is the command’s own', async () => {
    answer = () => ended(97, '', 'mine')
    expect((await run()).outcome).toEqual({ kind: 'finished', exitCode: 97 })
  })

  it('shows the output of a longer command while it runs', async () => {
    let pages = 0
    answer = ({ line }) => {
      if (line.startsWith('POST')) return [202, { id: 'exe_1' }]
      if (line.endsWith('/result'))
        return [200, { kind: 'command', exitCode: 0, stdout: 'all', stderr: '', truncated: false }]
      if (!line.includes('/events')) return [200, { id: 'exe_1' }]
      pages += 1
      const all = [
        { sequence: 1, kind: 'started', message: '' },
        { sequence: 2, kind: 'stdout', message: 'one\n' },
        { sequence: 3, kind: 'stdout', message: 'two\n' },
        { sequence: 4, kind: 'completed', message: '' },
      ]
      return [200, { data: all.slice(0, pages * 2), nextCursor: null }]
    }
    expect(await run()).toEqual({
      outcome: { kind: 'finished', exitCode: 0 },
      out: 'one\ntwo\n',
      err: '',
      applied: 1,
    })
  })

  it('stops the command in the box when the caller stops', async () => {
    const stop = new AbortController()
    answer = ({ line }) => {
      if (line === 'POST /v1/sessions/ses_1/executions') return [202, { id: 'exe_1' }]
      if (line.includes('/events'))
        return [200, { data: [{ sequence: 1, kind: 'stdout', message: 'on' }], nextCursor: null }]
      return [200, {}]
    }
    await expect(run({}, { signal: stop.signal, onOutput: () => stop.abort() })).rejects.toThrow()
    expect(calls.at(-1)?.line).toBe('POST /v1/executions/exe_1/cancel')
  })

  it('stops a command whose start was not answered yet', async () => {
    const stop = new AbortController()
    answer = ({ line, body }) => {
      if (line.endsWith('/cancel')) return [200, {}]
      if (body['wait'] !== true) return [202, { id: 'exe_1' }]
      stop.abort()
      return 'silence'
    }
    await expect(run({}, { signal: stop.signal })).rejects.toThrow()
    expect(calls.map(({ line }) => line)).toEqual([
      'POST /v1/sessions/ses_1/executions',
      'POST /v1/sessions/ses_1/executions',
      'POST /v1/executions/exe_1/cancel',
    ])
    expect(calls[1]?.key).toBe(calls[0]?.key)
  })

  describe('with live output', () => {
    const event = (name: string, data: unknown, position?: string): string =>
      `${position === undefined ? '' : `id: ${position}\n`}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
    const begun = event('execution', { execution: { id: 'exe_1', state: 'running' } })
    const out = (text: string, position: string, stream = 'stdout'): string =>
      event('output', { stream, text }, position)
    const end = (over: object = {}): string =>
      event('end', {
        execution: { id: 'exe_1', state: 'completed', exitCode: 0, failureKind: null, ...over },
      })
    const interrupted = (reason: string, resumable: boolean): string =>
      event('interrupted', { reason, resumable, message: `Because of ${reason}.` })
    const START = 'POST /v1/sessions/ses_1/executions'
    const WATCH = 'GET /v1/executions/exe_1/stream'

    it('shows each piece as it is printed, to the byte', async () => {
      let live: ServerResponse | undefined
      answer = () => (response) => {
        live = response
        response.write(`:\n\n${begun}${out('one\n', '1.1')}`)
      }
      const result = await run(
        {},
        {
          onOutput: (seen) => {
            // The command prints more only once the first piece was shown.
            if (seen !== 'one\n') return
            const rest = Buffer.from(
              `:\n\n${event('output', { stream: 'stdout', base64: '/wBB' }, '1.2')}${out('é', '1.3', 'stderr')}${end({ state: 'failed', exitCode: 3, failureKind: 'command' })}`,
            )
            // Cut anywhere, also inside a character.
            for (const byte of rest) live?.write(Buffer.of(byte))
          },
        },
      )
      expect(result).toMatchObject({
        outcome: { kind: 'finished', exitCode: 3 },
        err: 'é',
        applied: 1,
      })
      expect(result.out).toBe(`one\n${Buffer.from('/wBB', 'base64')}`)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ line: START, body: { wait: true } })
      expect(calls[0]?.accept).toMatch(/^text\/event-stream,/u)
    })

    it('goes on after a broken connection without a gap or a repeat', async () => {
      const live = [
        (response: ServerResponse) =>
          void response.write(begun + out('one\n', '1.1') + out('two\n', '1.2'), () =>
            response.destroy(),
          ),
        // Closed in order, but with no word about the end.
        (response: ServerResponse) => void response.end(begun),
        (response: ServerResponse) =>
          void response.end(begun + out('three\n', '1.3') + interrupted('time_limit', true)),
        (response: ServerResponse) => void response.end(begun + out('four\n', '1.4') + end()),
      ]
      answer = () => live.shift() ?? 'silence'
      expect(await run()).toEqual({
        outcome: { kind: 'finished', exitCode: 0 },
        out: 'one\ntwo\nthree\nfour\n',
        err: '',
        applied: 1,
      })
      expect(calls.map(({ line, after }) => [line, after])).toEqual([
        [START, undefined],
        [WATCH, '1.2'],
        [WATCH, '1.2'],
        [WATCH, '1.3'],
      ])
    })

    it.each(['before', 'after'])(
      'sends the start again with its key when the connection broke %s the answer began',
      async (when) => {
        answer = () => (response) => {
          if (calls.length > 1) response.end(begun + out('a', '1.1') + end())
          else if (when === 'before') response.destroy()
          else response.write(':\n\n', () => response.destroy())
        }
        expect(await run({ write: [file('a.txt', null)] })).toMatchObject({ out: 'a', applied: 1 })
        expect(calls.map(({ line }) => line)).toEqual([START, START])
        expect(calls[1]?.key).toBe(calls[0]?.key)
        expect(calls[1]?.body).toEqual(calls[0]?.body)
      },
    )

    it('notices a connection that went silent', async () => {
      answer = () => (response) => void response.write(begun)
      const watched = await new Api(environment).live('GET', 'x', { timeoutMs: 100 })
      const names: string[] = []
      if ('events' in watched) for await (const said of watched.events) names.push(said.event)
      expect(names).toEqual(['execution'])
    })

    it('names the files that also changed in the box, and shows other words at once', async () => {
      const refused = 'ocb: the command did not run: box_edited: ["a.txt"]\n'
      const said = (text: string, exitCode: number) => () => (response: ServerResponse) => {
        const pieces = [text.slice(0, 7), text.slice(7, 40), text.slice(40)]
        const words = pieces.map((piece, at) => out(piece, `1.${at + 1}`, 'stderr'))
        response.end(begun + words.join('') + end({ state: 'failed', exitCode }))
      }
      answer = said(refused, 97)
      const changes = { write: [file('a.txt', null)] }
      expect(await run(changes)).toEqual({
        outcome: { kind: 'refused', paths: ['a.txt'] },
        out: '',
        err: '',
        applied: 0,
      })
      const own = 'ocb: the command did not exist, says somebody else\n'
      answer = said(own, 97)
      expect(await run(changes)).toEqual({
        outcome: { kind: 'finished', exitCode: 97 },
        out: '',
        err: own,
        applied: 1,
      })
    })

    it.each([404, 409, 429])('asks again and again where watching answers %d', async (status) => {
      // The first piece was shown live; the service then stops offering that.
      answer = ({ line }) => {
        if (line === START)
          return (response) =>
            void response.write(begun + out('one\ntw', '1.1'), () => response.destroy())
        if (line === WATCH) return [status, { error: { code: 'X', message: 'no' } }]
        if (line.endsWith('/result'))
          return [200, { kind: 'command', exitCode: 4, stdout: '', stderr: '', truncated: false }]
        const page = [
          { sequence: 1, kind: 'started', message: '' },
          { sequence: 2, kind: 'stdout', message: 'one\n' },
          { sequence: 3, kind: 'stdout', message: 'two\n' },
          { sequence: 4, kind: 'stderr', message: 'oh\n' },
          { sequence: 5, kind: 'failed', message: '' },
        ]
        return [200, { data: page, nextCursor: null }]
      }
      expect(await run()).toEqual({
        outcome: { kind: 'finished', exitCode: 4 },
        out: 'one\ntwo\n',
        err: 'oh\n',
        applied: 1,
      })
    })

    it('runs the command all the same when too many are watched', async () => {
      answer = ({ accept }) =>
        accept === 'application/json' ? ended(0, 'ran') : [429, { error: {} }]
      expect(await run()).toMatchObject({ out: 'ran', applied: 1 })
      expect(calls).toHaveLength(2)
      expect(calls[1]?.key).toBe(calls[0]?.key)
    })

    it('watches a command whose start takes long, and leaves no second answer open', async () => {
      let closed = false
      answer = ({ line, body }) => {
        if (line === WATCH) return (response) => void response.end(begun + out('a', '1.1') + end())
        if (body['wait'] !== true) return [202, { id: 'exe_1' }]
        return (response) => {
          response.on('close', () => {
            closed = true
          })
        }
      }
      expect(await run()).toMatchObject({ out: 'a' })
      expect(calls.map(({ line }) => line)).toEqual([START, START, WATCH])
      await expect.poll(() => closed).toBe(true)
    })

    it.each([
      ['box_stopped', true, 'The box stopped or was paused while the command ran.'],
      ['gone', false, 'Because of gone.'],
    ])('says why the output ended: %s', async (reason, resumable, message) => {
      answer = ({ line }) =>
        line === START
          ? (response) => void response.end(begun + interrupted(reason, resumable))
          : [503, { error: { code: 'X', message: 'not now' } }]
      await expect(run()).rejects.toThrow(message)
    })

    it('says how a command ended that has no exit code of its own', async () => {
      const result = { kind: 'infrastructure', error: { message: 'The box broke.' } }
      answer = ({ line }) =>
        line === START
          ? (response) =>
              void response.end(
                begun + end({ state: 'failed', exitCode: null, failureKind: 'infrastructure' }),
              )
          : [200, result]
      await expect(run()).rejects.toThrow('The box broke.')
      answer = () => (response) =>
        void response.end(begun + end({ state: 'cancelled', exitCode: 137 }))
      await expect(run()).rejects.toThrow('The command was cancelled.')
    })

    it('says where output is missing', async () => {
      answer = () => (response) =>
        void response.end(
          begun +
            out('a', '1.1') +
            event('gap', { message: 'x' }, '1.9') +
            out('z', '1.10') +
            end(),
        )
      const result = await run()
      expect(result.out).toBe('az')
      expect(result.err).toMatch(/^ocbox: .*missing here\n$/u)
    })

    const LOST =
      /^The connection was lost\. The command may still be running .*ocbox ssh --on box:ses_1/su

    it.each([
      ['cannot be connected to', 'closed'],
      ['breaks every connection', 'broken'],
      ['only answers 502', 502],
      ['only answers 500', 500],
    ] as const)('gives up in plain words when the service %s', async (_, how) => {
      PATIENCE.lostMs = 700
      answer = ({ line }) => {
        if (line !== START)
          return typeof how === 'number' ? [how, 'bad gateway'] : (it) => it.destroy()
        return (response) =>
          void response.write(begun + out('one\n', '1.1'), () => {
            if (how === 'closed') server.close()
            server.closeAllConnections()
          })
      }
      const failed = await run().catch((error: unknown) => error)
      expect(failed).toBeInstanceOf(TargetError)
      expect((failed as Error).message).toMatch(LOST)
    })

    it('goes on after a short trouble of the service, live and where it asks again', async () => {
      let trouble = 3
      answer = ({ line }) => {
        if (line === START) return (response) => void response.end(begun + out('one\n', '1.1'))
        trouble -= 1
        if (trouble >= 0) return [502, 'bad gateway']
        return (response) => void response.end(begun + out('two\n', '1.2') + end())
      }
      expect(await run()).toMatchObject({ out: 'one\ntwo\n', applied: 1 })
      expect(calls.at(-1)?.after).toBe('1.1')
      // Every request fails the first time.
      let asked = 0
      answer = ({ line }) => {
        if (line === START) return [202, { id: 'exe_1' }]
        if (line === WATCH) return [409, { error: { code: 'X', message: 'no' } }]
        asked += 1
        if (asked % 2 === 1) return [502, 'bad gateway']
        if (line.endsWith('/result'))
          return [200, { kind: 'command', exitCode: 2, stdout: '', stderr: '', truncated: false }]
        const page = [
          { sequence: 1, kind: 'stdout', message: 'one\n' },
          { sequence: 2, kind: 'completed', message: '' },
        ]
        return [200, { data: page, nextCursor: null }]
      }
      expect(await run()).toMatchObject({ outcome: { exitCode: 2 }, out: 'one\n' })
    })

    it('goes on when only renewing the sign-in failed for a moment', async () => {
      const { OCBOX_TOKEN: _, ...signedIn } = environment
      environment = signedIn
      saveSignIn(environment, {
        api: apiAddress(environment).href,
        accessToken: 'old',
        refreshToken: 'refresh-1',
        expiresAt: Date.now() + 3_600_000,
      })
      const renewals = [502, 0, 503, 200]
      answer = ({ line, token }) => {
        if (line === START) return (response) => void response.end(begun + out('one\n', '1.1'))
        if (line === 'POST /v1/auth/oauth2/token' && renewals[0] === 0)
          return (response) => {
            renewals.shift()
            response.destroy()
          }
        if (line === 'POST /v1/auth/oauth2/token')
          return [renewals.shift() ?? 200, { access_token: 'new', expires_in: 3600 }]
        if (line !== WATCH || token !== 'Bearer new') return [401, {}]
        return (response) => void response.end(begun + out('two\n', '1.2') + end())
      }
      expect(await run()).toMatchObject({ out: 'one\ntwo\n' })
      expect(renewals).toEqual([])
    })

    it('goes on once it can connect again', async () => {
      const { port } = server.address() as AddressInfo
      answer = ({ line }) => {
        if (line === WATCH) return (response) => void response.end(begun + out('b', '1.2') + end())
        return (response) =>
          void response.write(begun + out('a', '1.1'), () => {
            server.close()
            server.closeAllConnections()
            setTimeout(() => server.listen(port, '127.0.0.1'), 1_000)
          })
      }
      expect(await run()).toMatchObject({ out: 'ab', applied: 1 })
    })

    it('says that nothing ran when it could not connect at all', async () => {
      server.close()
      const failed = await run({ write: [file('a.txt', null)] }).catch((error: unknown) => error)
      expect(failed).toBeInstanceOf(NotReached)
      expect((failed as Error).message).toMatch(/^Could not connect to 127/u)
    })

    describe('when the answer to a command with edits is lost', () => {
      let there: Map<string, string>
      let ran: number
      let root: string
      /** What becomes of each start: it takes effect or not, and is answered or not. */
      let fate: 'answered' | 'arrived' | 'lost' | 'quiet'
      beforeEach(() => {
        PATIENCE.startMs = 300
        PATIENCE.lostMs = 300
        there = new Map()
        ran = 0
        fate = 'answered'
        root = join(home, 'project')
        mkdirSync(root)
        const done = new Map<string | undefined, string>()
        const hash = (path: string) => {
          const text = there.get(path)
          return text === undefined ? null : hashOf(Buffer.from(text))
        }
        const execute = ({ body }: Call): string => {
          const files = (body['files'] ?? []) as { path: string; content: string; base?: string }[]
          const text = files.map(({ content }) => Buffer.from(content, 'base64').toString())
          const edited = files.filter(({ path, base }, at) => {
            const held = hash(path)
            return base !== undefined && held !== base && there.get(path) !== text[at]
          })
          if (edited.length > 0) {
            const paths = JSON.stringify(edited.map(({ path }) => path))
            const words = `ocb: the command did not run: box_edited: ${paths}\n`
            return out(words, '1.1', 'stderr') + end({ state: 'failed', exitCode: 97 })
          }
          for (const [at, { path }] of files.entries()) there.set(path, text[at] as string)
          ran += 1
          return out('ran', '1.1') + end()
        }
        answer = (call) => (response) => {
          if (call.line !== START || fate === 'lost') return void response.destroy()
          // The same key is the same command.
          const said = done.get(call.key) ?? execute(call)
          done.set(call.key, said)
          if (fate === 'arrived') response.destroy()
          else if (fate === 'quiet') response.write(begun)
          else response.end(begun + said)
        }
      })
      const go = async (signal = new AbortController().signal) => {
        const machine = await openBox('ses_1', { root, environment })
        return runOnMachine({
          root,
          machine,
          state: join(home, 'state'),
          command: 'x',
          folder: '',
          replace: false,
          signal,
          stdout: () => {},
          stderr: () => {},
        })
      }

      it('sends an undo after the caller stopped a command that had said nothing', async () => {
        writeFileSync(join(root, 'a.txt'), 'one')
        await go()
        writeFileSync(join(root, 'a.txt'), 'two')
        fate = 'quiet'
        const stop = new AbortController()
        const stopped = go(stop.signal)
        await vi.waitFor(() => expect(there.get('a.txt')).toBe('two'))
        stop.abort()
        await expect(stopped).rejects.toThrow()
        fate = 'answered'
        writeFileSync(join(root, 'a.txt'), 'one')
        expect(await go()).toEqual({ kind: 'finished', exitCode: 0 })
        expect(there.get('a.txt')).toBe('one')
      })

      it.each(['arrived', 'lost'] as const)(
        'says so, sends it under one key only, and later finds out: %s',
        async (how) => {
          writeFileSync(join(root, 'a.txt'), 'one')
          await go()
          writeFileSync(join(root, 'a.txt'), 'two')
          writeFileSync(join(root, 'new.txt'), 'two')
          calls = []
          fate = how
          const failed = await go().catch((error: unknown) => error)
          expect(failed).toBeInstanceOf(TargetError)
          expect((failed as Error).message).toMatch(LOST)
          expect(calls.length).toBeGreaterThan(1)
          expect(new Set(calls.map(({ key }) => key)).size).toBe(1)
          expect(ran).toBe(how === 'arrived' ? 2 : 1)

          fate = 'answered'
          writeFileSync(join(root, 'a.txt'), 'three')
          const before = ran
          expect(await go()).toEqual({ kind: 'finished', exitCode: 0 })
          expect(ran).toBe(before + 1)
          expect(Object.fromEntries(there)).toEqual({ 'a.txt': 'three', 'new.txt': 'two' })
        },
      )

      it('still names what somebody edited in the box', async () => {
        writeFileSync(join(root, 'a.txt'), 'one')
        await go()
        writeFileSync(join(root, 'a.txt'), 'two')
        fate = 'arrived'
        await expect(go()).rejects.toThrow(TargetError)
        fate = 'answered'
        there.set('a.txt', 'mine')
        writeFileSync(join(root, 'a.txt'), 'three')
        expect(await go()).toEqual({ kind: 'refused', paths: ['a.txt'] })
        expect(there.get('a.txt')).toBe('mine')
      })
    })

    it('stops the command also when it had said nothing', async () => {
      const stop = new AbortController()
      answer = ({ line }) =>
        line === START
          ? (response) => void response.write(begun, () => setTimeout(() => stop.abort(), 50))
          : [200, {}]
      const changes = { write: [file('a.txt', null)] }
      await expect(run(changes, { signal: stop.signal })).rejects.toThrow()
      expect(calls.at(-1)?.line).toBe('POST /v1/executions/exe_1/cancel')
    })

    it('ends at once when the service says no', async () => {
      answer = ({ line }) =>
        line === START
          ? (response) => void response.end(begun)
          : [403, { error: { code: 'FORBIDDEN', message: 'Not yours.' } }]
      await expect(run()).rejects.toThrow('Not yours.')
      expect(calls).toHaveLength(2)
    })

    it('says that the command may be running when no start was answered', async () => {
      PATIENCE.startMs = 300
      answer = () => (response) => void response.destroy()
      const failed = await run().catch((error: unknown) => error)
      expect(failed).toBeInstanceOf(TargetError)
      expect((failed as Error).message).toMatch(LOST)
      expect(calls.length).toBeGreaterThan(2)
      expect(new Set(calls.map(({ key }) => key)).size).toBe(1)
    })

    describe('when the service cannot say whether the command started', () => {
      const unsure: Answer = [
        503,
        { error: { code: 'X', reasonCode: 'api_execution_acceptance_unconfirmed', message: 'no' } },
      ]
      const busy: Answer = [503, { error: { code: 'X', message: 'Busy.' } }]
      const keys = () => new Set(calls.map(({ key }) => key)).size

      it.each([
        ['ever', () => unsure],
        ['and is busy from then on', () => (calls.length === 1 ? unsure : busy)],
        ['after it was busy', () => (calls.length < 3 ? busy : unsure)],
        [
          'and nothing may be watched',
          ({ accept }: Call) =>
            accept === 'application/json' ? unsure : ([429, { error: {} }] satisfies Answer),
        ],
      ] as const)('asks under one key, then says it may be running: %s', async (_, said) => {
        PATIENCE.startMs = 300
        answer = said
        const failed = await run().catch((error: unknown) => error)
        expect(failed).toBeInstanceOf(TargetError)
        expect((failed as Error).message).toMatch(LOST)
        expect(calls.length).toBeGreaterThan(3)
        expect(keys()).toBe(1)
      })

      it('shows the command once it can', async () => {
        answer = () =>
          calls.length < 4
            ? unsure
            : (response) => void response.end(begun + out('a', '1.1') + end())
        expect(await run()).toMatchObject({ outcome: { exitCode: 0 }, out: 'a' })
        expect(keys()).toBe(1)
      })

      it('says only that it is busy when that is all it ever was', async () => {
        answer = () => busy
        await expect(run()).rejects.toThrow(/^Busy\.$/u)
      })
    })

    describe('when the service says no', () => {
      const no = (status: number): Answer => [status, { error: { code: 'X', message: 'Not now.' } }]
      const MAY_RUN =
        /^Not now\.\nThe command may still be running in the box\..*\n +ocbox ssh --on box:ses_1/u

      it.each([402, 403])('does not hide a start that had no answer: %d', async (status) => {
        answer = () => (calls.length === 1 ? (response) => void response.destroy() : no(status))
        await expect(run()).rejects.toThrow(MAY_RUN)
        expect(calls).toHaveLength(2)
      })

      it.each([401, 402, 403, 422])('does not hide a command it showed: %d', async (status) => {
        answer = ({ line }) =>
          line === START ? (response) => void response.end(begun) : no(status)
        await expect(run()).rejects.toThrow(/\nThe command may still be running/u)
        expect(calls.filter(({ line }) => line === START)).toHaveLength(1)
      })

      it.each([404, 409])('does not hide one it was asked about: %d', async (status) => {
        answer = ({ line }) =>
          line === START ? (response) => void response.end(begun) : no(status)
        await expect(run()).rejects.toThrow(MAY_RUN)
        expect(calls.some(({ line }) => line.includes('/events?'))).toBe(true)
      })

      it.each([401, 402, 403, 422])(
        'says nothing of a command that never started: %d',
        async (status) => {
          answer = () => no(status)
          const failed = await run().catch((error: unknown) => error)
          expect((failed as Error).message).not.toMatch(/may still be running/u)
        },
      )
    })

    it('repeats and loses nothing of binary output when it has to ask again and again', async () => {
      const bytes = Buffer.from([
        ...Buffer.from('aé€😀\n'),
        ...[
          0xff, 0xfe, 0x0a, 0xe2, 0x82, 0x41, 0xc3, 0x0a, 0xf0, 0x9f, 0x98, 0x0a, 0xe0, 0x80, 0x0a,
        ],
        ...Buffer.from('é end\n'),
        ...[0xe2, 0x82],
      ])
      const text = bytes.toString()
      for (let cut = 1; cut <= bytes.length; cut += 1) {
        const live = Array.from(bytes.subarray(0, cut), (byte, at) =>
          event(
            'output',
            { stream: 'stdout', base64: Buffer.of(byte).toString('base64') },
            `1.${at + 1}`,
          ),
        )
        answer = ({ line }) => {
          if (line === START) return (response) => void response.end(begun + live.join(''))
          if (line === WATCH) return [409, { error: { code: 'X', message: 'no' } }]
          if (line.endsWith('/result'))
            return [200, { kind: 'command', exitCode: 0, stdout: '', stderr: '', truncated: false }]
          const page = [...text].map((message, sequence) => ({ sequence, kind: 'stdout', message }))
          const over = { sequence: page.length, kind: 'completed', message: '' }
          return [200, { data: [...page, over], nextCursor: null }]
        }
        const shown: Buffer[] = []
        const box = await openBox('ses_1', { root: '/project', environment })
        await box.run({
          changes: { write: [], remove: [] },
          command: 'x',
          folder: '',
          known: true,
          signal: new AbortController().signal,
          applied: () => {},
          stdout: (chunk) => void shown.push(Buffer.from(chunk)),
          stderr: () => {},
        })
        // The bytes themselves up to the cut, and what the service kept after it.
        expect(Buffer.concat(shown).toString(), `cut at ${cut}`).toBe(text)
      }
    })

    it.skipIf(process.platform === 'win32')(
      'ends quietly when nobody reads the output any more, and stops the command',
      async () => {
        const root = join(home, 'project')
        mkdirSync(join(root, '.git'), { recursive: true })
        let printing: NodeJS.Timeout | undefined
        answer = ({ line }) => {
          if (line !== START) return [200, {}]
          return (response) => {
            let at = 0
            response.write(begun)
            printing = setInterval(() => response.write(out(`line ${++at}\n`, `1.${at}`)), 5)
            response.on('close', () => clearInterval(printing))
          }
        }
        const program = `"${process.execPath}" "${resolve('dist/index.js')}" run --on box:ses_1 x`
        const shell = spawn('bash', ['-c', `${program} | head -1; echo "exit \${PIPESTATUS[0]}"`], {
          cwd: root,
          env: { ...environment, PATH: process.env['PATH'] },
        })
        const said = { out: '', err: '' }
        shell.stdout.on('data', (data) => {
          said.out += data
        })
        shell.stderr.on('data', (data) => {
          said.err += data
        })
        await new Promise((done) => shell.on('close', done))
        expect(said.out).toBe('line 1\nexit 141\n')
        expect(said.err.replace(/^ocbox: sent .*\n/u, '')).toBe('')
        expect(calls.at(-1)?.line).toBe('POST /v1/executions/exe_1/cancel')
      },
    )

    it('stops the command in the box when the caller stops', async () => {
      const stop = new AbortController()
      answer = ({ line }) =>
        line === START ? (response) => void response.write(begun + out('on', '1.1')) : [200, {}]
      await expect(run({}, { signal: stop.signal, onOutput: () => stop.abort() })).rejects.toThrow()
      expect(calls.map(({ line }) => line)).toEqual([START, 'POST /v1/executions/exe_1/cancel'])
    })
  })

  it('keeps the SSH token out of the arguments and refuses one that could add settings', () => {
    const access = { host: 'h', port: 22, user: 'u', token: 't' }
    expect(sshConfig(access)).toContain('User u#t\n')
    expect(() => sshConfig({ ...access, token: 't\nProxyCommand x' })).toThrow()
  })
})

describe('boxes', () => {
  it('creates one in the project of that name, and waits until it runs', async () => {
    let asked = 0
    answer = ({ line, body }) => {
      if (line.startsWith('GET /v1/projects'))
        return line.includes('cursor=next')
          ? [200, { data: [{ id: 'prj_2', name: 'app' }], nextCursor: null }]
          : [200, { data: [{ id: 'prj_1', name: 'other' }], nextCursor: 'next' }]
      if (line === 'POST /v1/projects/prj_2/sessions') {
        expect(body).toEqual({ requestedSpec: { cpu: 4, memoryGib: 8 } })
        return [202, { session: { id: 'ses_9' } }]
      }
      asked += 1
      return [
        200,
        {
          id: 'ses_9',
          normalizedState: asked === 1 ? 'provisioning' : 'running',
          effectiveSpec: { cpu: 4, memoryGib: 8, diskGib: 10, usdPerHour: 0.05 },
        },
      ]
    }
    const made = await createBox(new Api(environment), {
      project: 'app',
      spec: { cpu: 4, memoryGib: 8 },
    })
    expect(made).toMatchObject({
      id: 'ses_9',
      effectiveSpec: { cpu: 4, memoryGib: 8, diskGib: 10, usdPerHour: 0.05 },
    })
  })

  it.each([
    ['stop', 'stopping', 'stopped'],
    ['pause', 'pausing', 'paused'],
  ] as const)('waits until a %s is done', async (how, going, done) => {
    const states = ['running', going, going, done]
    answer = ({ line }) =>
      line.startsWith('POST') ? [202, {}] : [200, { normalizedState: states.shift() }]
    await restBox(new Api(environment), 'ses_1', how)
    expect(calls[0]?.line).toBe(`POST /v1/sessions/ses_1/${how}`)
    expect(states).toEqual([])
  })

  it.each([
    [
      { hoursLeft: 180.5, hoursUntil: '2027-01-15T09:00:00.000Z' },
      '180.5 hours left until 15 January',
    ],
    [{ hoursLeft: 1, hoursUntil: null }, '1 hour left'],
    [{ hoursLeft: null, hoursUntil: null }, undefined],
    [{}, undefined],
  ])('tells the hours left on the plan: %o', async (billing, said) => {
    answer = () => [200, billing]
    expect(await hoursLeft(new Api(environment))).toBe(said)
    expect(calls[0]?.line).toBe('GET /v1/billing')
  })

  it('says so when a pause did not work and the box runs on', async () => {
    const states = ['pausing', 'running']
    answer = ({ line }) =>
      line.startsWith('POST') ? [202, {}] : [200, { normalizedState: states.shift() }]
    await expect(restBox(new Api(environment), 'ses_1', 'pause')).rejects.toThrow(
      'The box did not pause; it is running now.',
    )
  })

  it('repeats why a box cannot pause', async () => {
    answer = () => [
      409,
      { error: { code: 'X', reasonCode: 'api_box_cannot_pause', message: 'It cannot pause.' } },
    ]
    await expect(restBox(new Api(environment), 'ses_1', 'pause')).rejects.toThrow(
      'It cannot pause.',
    )
  })

  it.each(['stopping', 'stopped', 'pausing', 'paused'])(
    'starts a box that is %s',
    async (state) => {
      const states = [state, 'running']
      answer = ({ line }) =>
        line.startsWith('POST') ? [202, {}] : [200, { normalizedState: states.shift() }]
      await startBox(new Api(environment), 'ses_1')
      expect(calls.map(({ line }) => line)).toContain('POST /v1/sessions/ses_1/start')
    },
  )

  const created = (box: Record<string, unknown>) => {
    const seen: { posted?: Record<string, unknown> } = {}
    answer = ({ line, body }) => {
      if (line === 'GET /v1/projects?limit=100')
        return [200, { data: [{ id: 'prj_1', name: 'project' }], nextCursor: null }]
      if (line === 'POST /v1/projects/prj_1/sessions') {
        seen.posted = body
        return [202, { session: { id: 'ses_9' } }]
      }
      if (line === 'GET /v1/sessions/ses_9')
        return [
          200,
          {
            id: 'ses_9',
            normalizedState: 'running',
            effectiveSpec: box,
            createdAt: '2026-12-29T10:00:00.000Z',
          },
        ]
      return [500, { error: { code: 'X', message: 'Unexpected call.' } }]
    }
    return seen
  }

  it.each([
    ['--cpu', 'cpu', 4],
    ['--memory-gib', 'memoryGib', 8],
    ['--disk-gib', 'diskGib', 20],
    ['--gpu-count', 'gpuCount', 2],
    ['--lifetime-seconds', 'lifetimeSeconds', 3600],
  ] as const)('sends %s as the number field %s', async (flag, field, value) => {
    const seen = created({ cpu: 4, memoryGib: 8 })
    const result = await cli(['create', flag, String(value)], project())
    expect(result.status).toBe(0)
    expect(seen.posted).toEqual({ requestedSpec: { [field]: value } })
    const spec = (seen.posted as { requestedSpec: Record<string, unknown> }).requestedSpec
    expect(typeof spec[field]).toBe('number')
  })

  it('sends --gpu-type as text', async () => {
    const seen = created({ cpu: 16, memoryGib: 192, diskGib: 512, gpuType: 'h200', gpuCount: 1 })
    const result = await cli(['create', '--gpu-type', 'h200'], project())
    expect(result.status).toBe(0)
    expect(seen.posted).toEqual({ requestedSpec: { gpuType: 'h200' } })
  })

  it('sends {} when no resource flag is given', async () => {
    const seen = created({ cpu: 1, memoryGib: 2, diskGib: 10, usdPerHour: 0.0125 })
    const result = await cli(['create'], project())
    expect(result.status).toBe(0)
    expect(seen.posted).toEqual({ requestedSpec: {} })
  })

  it.each([
    ['--cpu', '2.5'],
    ['--memory-gib', '8.0'],
    ['--cpu', 'abc'],
    ['--gpu-count', '-1'],
    ['--disk-gib', '1e3'],
  ] as const)('refuses %s %s as not a whole number', async (flag, value) => {
    const result = await cli(['create', flag, value], project())
    expect(result.status).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain(`--${flag.slice(2)} must be a whole number`)
    expect(calls).toHaveLength(0)
  })

  it.each([['--size', 'small'], ['--sizes']] as const)(
    'refuses %s with the resource usage error',
    async (...args) => {
      const result = await cli(['create', ...args], project())
      expect(result).toEqual({
        status: 2,
        stdout: '',
        stderr:
          'ocbox: ocbox create takes resources now: for example --cpu 4 --memory-gib 8. ocbox create --options lists what your plan allows\n',
      })
      expect(calls).toHaveLength(0)
    },
  )

  it('prints what the plan allows with --options, and creates nothing', async () => {
    answer = ({ line }) =>
      line === 'GET /v1/box-options'
        ? [
            200,
            {
              cpuBox: {
                cpu: { min: 1, max: 16, default: 1 },
                memoryGib: { min: 1, max: 32, default: 2 },
                diskGib: { min: 10, max: 10, default: 10 },
                lifetimeSeconds: { min: 300, max: 43200, default: 43200 },
                examples: [
                  {
                    cpu: 1,
                    memoryGib: 2,
                    diskGib: 10,
                    usdPerHour: 0.0125,
                    planHoursPerHour: 0.25,
                  },
                  {
                    cpu: 16,
                    memoryGib: 32,
                    diskGib: 10,
                    usdPerHour: 0.28,
                    planHoursPerHour: 5.6,
                  },
                ],
              },
              gpuTypes: [
                {
                  gpuType: 'h200',
                  gpuCounts: [1, 2, 4, 8],
                  perGpu: { cpu: 16, memoryGib: 192, diskGib: 512 },
                  adjustable: false,
                  lifetimeSeconds: { min: 300, max: 86400, default: 86400 },
                  usdPerGpuHour: 2.5,
                },
              ],
            },
          ]
        : [500, {}]
    const result = await cli(['create', '--options'], project())
    expect(result.status).toBe(0)
    expect(result.stdout).toMatch(/^cpu\s+1\s+16\s+1$/mu)
    expect(result.stdout).toMatch(/^memoryGib\s+1\s+32\s+2$/mu)
    expect(result.stdout).toMatch(/^diskGib\s+10\s+10\s+10$/mu)
    expect(result.stdout).toMatch(/^lifetimeSeconds\s+300\s+43200\s+43200$/mu)
    expect(result.stdout).toContain('h200')
    expect(result.stdout).toContain('1, 2, 4, 8')
    expect(result.stdout).toContain('$2.50')
    expect(result.stdout).toMatch(
      /1 CPU, 2 GB, 10 GB disk, \$0\.0125 an hour.*0\.25 plan hours an hour/u,
    )
    expect(result.stdout).toMatch(
      /16 CPU, 32 GB, 10 GB disk, \$0\.28 an hour.*5\.6 plan hours an hour/u,
    )
    expect(calls.map(({ line }) => line)).toEqual(['GET /v1/box-options'])
  })

  it('checks a box with --check and prints its shape and price, creating nothing', async () => {
    answer = ({ line }) =>
      line === 'POST /v1/box-check'
        ? [
            200,
            {
              ok: true,
              box: { cpu: 3, memoryGib: 6, diskGib: 10, lifetimeSeconds: 43200 },
              usdPerHour: 0.0375,
              planHoursPerHour: 0.75,
              message: 'Your plan allows this box.',
            },
          ]
        : [500, {}]
    const result = await cli(['create', '--check', '--cpu', '3', '--memory-gib', '6'], project())
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('3 CPU, 6 GB, 10 GB disk, $0.0375 an hour\n')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      line: 'POST /v1/box-check',
      body: { requestedSpec: { cpu: 3, memoryGib: 6 } },
    })
  })

  it('prints a refused --check and exits 1', async () => {
    answer = ({ line }) =>
      line === 'POST /v1/box-check'
        ? [
            200,
            {
              ok: false,
              reasonCode: 'box_request_refused',
              message: 'No box was created. cpu 32 is above 16, the most your plan allows.',
              nextStep:
                'Change the fields listed in problems and send the request again. box_options lists what your plan allows.',
              problems: [
                {
                  field: 'cpu',
                  reason: 'out_of_range',
                  requested: 32,
                  min: 1,
                  max: 16,
                  limitedBy: 'plan',
                  message: 'cpu 32 is above 16, the most your plan allows.',
                },
              ],
            },
          ]
        : [500, {}]
    const result = await cli(['create', '--check', '--cpu', '32'], project())
    expect(result.status).toBe(1)
    expect(result.stdout).toBe(
      'No box was created. cpu 32 is above 16, the most your plan allows.\n' +
        'Change the fields listed in problems and send the request again. box_options lists what your plan allows.\n',
    )
    expect(calls.map(({ line }) => line)).toEqual(['POST /v1/box-check'])
  })

  it('prints a capacity warning after an accepted --check that could not confirm it', async () => {
    answer = ({ line }) =>
      line === 'POST /v1/box-check'
        ? [
            200,
            {
              ok: true,
              box: {
                cpu: 16,
                memoryGib: 192,
                diskGib: 512,
                gpuType: 'h200',
                gpuCount: 1,
                lifetimeSeconds: 86400,
              },
              usdPerHour: 2.5,
              capacity: 'unknown',
              message: 'Your plan allows this box.',
            },
          ]
        : [500, {}]
    const result = await cli(['create', '--check', '--gpu-type', 'h200'], project())
    expect(result.status).toBe(0)
    expect(result.stdout).toBe(
      '16 CPU, 192 GB, 512 GB disk, 1 h200, $2.50 an hour\n' +
        'Free GPU capacity could not be confirmed.\n',
    )
  })

  it('prints nothing extra after an accepted --check whose capacity is free', async () => {
    answer = ({ line }) =>
      line === 'POST /v1/box-check'
        ? [
            200,
            {
              ok: true,
              box: {
                cpu: 16,
                memoryGib: 192,
                diskGib: 512,
                gpuType: 'h200',
                gpuCount: 1,
                lifetimeSeconds: 86400,
              },
              usdPerHour: 2.5,
              capacity: 'free',
              message: 'Your plan allows this box.',
            },
          ]
        : [500, {}]
    const result = await cli(['create', '--check', '--gpu-type', 'h200'], project())
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('16 CPU, 192 GB, 512 GB disk, 1 h200, $2.50 an hour\n')
  })

  it('names free GPU alternatives after a refused --check', async () => {
    answer = ({ line }) =>
      line === 'POST /v1/box-check'
        ? [
            200,
            {
              ok: false,
              reasonCode: 'gpu_unavailable',
              message: 'No box was created. No h200 box is free right now.',
              nextStep: 'Pick one of the free GPU boxes and check it again.',
              problems: [],
              gpuAlternatives: [
                { gpuType: 'h200', gpuCount: 1 },
                { gpuType: 'h200', gpuCount: 2 },
              ],
            },
          ]
        : [500, {}]
    const result = await cli(
      ['create', '--check', '--gpu-type', 'h200', '--gpu-count', '4'],
      project(),
    )
    expect(result.status).toBe(1)
    expect(result.stdout).toBe(
      'No box was created. No h200 box is free right now.\n' +
        'Pick one of the free GPU boxes and check it again.\n' +
        'Free now: 1 h200, 2 h200\n',
    )
  })

  it('names no alternatives when a refused --check has none', async () => {
    answer = ({ line }) =>
      line === 'POST /v1/box-check'
        ? [
            200,
            {
              ok: false,
              reasonCode: 'gpu_unavailable',
              message: 'No box was created. No GPU box is free right now.',
              nextStep: 'Try again later.',
              problems: [],
              gpuAlternatives: [],
            },
          ]
        : [500, {}]
    const result = await cli(['create', '--check', '--gpu-type', 'h200'], project())
    expect(result.status).toBe(1)
    expect(result.stdout).toBe(
      'No box was created. No GPU box is free right now.\nTry again later.\n',
    )
  })

  it('prints a create refusal: the message, then the next step', async () => {
    answer = ({ line }) => {
      if (line === 'GET /v1/projects?limit=100')
        return [200, { data: [{ id: 'prj_1', name: 'project' }], nextCursor: null }]
      if (line === 'POST /v1/projects/prj_1/sessions')
        return [
          422,
          {
            error: {
              code: 'VALIDATION_ERROR',
              reasonCode: 'box_request_refused',
              message: 'No box was created. cpu 32 is above 16, the most your plan allows.',
              nextStep:
                'Change the fields listed in problems and send the request again. box_options lists what your plan allows.',
            },
          },
        ]
      return [500, {}]
    }
    const result = await cli(['create', '--cpu', '32'], project())
    expect(result.status).not.toBe(0)
    const message = 'No box was created. cpu 32 is above 16, the most your plan allows.'
    const nextStep =
      'Change the fields listed in problems and send the request again. box_options lists what your plan allows.'
    expect(result.stderr).toContain(message)
    expect(result.stderr).toContain(nextStep)
    expect(result.stderr.indexOf(message)).toBeLessThan(result.stderr.indexOf(nextStep))
  })

  it('prints the box shape from the session on the note line after creating', async () => {
    const seen = created({ cpu: 4, memoryGib: 8, diskGib: 10, usdPerHour: 0.05 })
    const result = await cli(['create', '--cpu', '4', '--memory-gib', '8'], project())
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('ses_9\n')
    expect(result.stderr).toContain('4 CPU, 8 GB, 10 GB disk, $0.05 an hour')
    expect(seen.posted).toEqual({ requestedSpec: { cpu: 4, memoryGib: 8 } })
  })

  it('prints nothing for fields missing from the session shape', async () => {
    created({ cpu: 4, memoryGib: 8 })
    const result = await cli(['create'], project())
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('4 CPU, 8 GB')
    expect(result.stderr).not.toContain('undefined')
    expect(result.stderr).not.toContain('GB disk')
  })

  it('lists boxes by their shape instead of a size name', async () => {
    answer = ({ line }) => {
      if (line === 'GET /v1/sessions?limit=100')
        return [
          200,
          {
            data: [
              {
                id: 'ses_1',
                normalizedState: 'running',
                effectiveSpec: { cpu: 4, memoryGib: 8, diskGib: 10, usdPerHour: 0.05 },
                createdAt: '2026-12-29T10:00:00.000Z',
              },
              {
                id: 'ses_2',
                normalizedState: 'running',
                effectiveSpec: { cpu: 16, memoryGib: 192, gpuType: 'h200', gpuCount: 2 },
                createdAt: '2026-12-29T11:00:00.000Z',
              },
              {
                id: 'ses_3',
                normalizedState: 'stopped',
                effectiveSpec: { cpu: 4, memoryGib: 8 },
                createdAt: '2026-12-29T12:00:00.000Z',
              },
            ],
            nextCursor: null,
          },
        ]
      if (line === 'GET /v1/billing') return [200, { hoursLeft: 10, hoursUntil: null }]
      return [500, {}]
    }
    const result = await cli(['ls'], project())
    expect(result.status).toBe(0)
    expect(result.stdout).toMatch(/ses_1\s+running\s+4 CPU, 8 GB\s+2026-12-29 10:00/u)
    expect(result.stdout).toMatch(/ses_2\s+running\s+16 CPU, 192 GB, 2 h200\s+/u)
    expect(result.stdout).toMatch(/ses_3\s+stopped\s+4 CPU, 8 GB\s+/u)
    expect(result.stdout).not.toContain('undefined')
    expect(result.stderr).toContain('10 hours left')
  })

  it('says why one could not be made', async () => {
    answer = ({ line }) => {
      if (line.startsWith('GET /v1/projects')) return [200, { data: [], nextCursor: null }]
      if (line === 'POST /v1/projects') return [201, { id: 'prj_1' }]
      if (line.startsWith('POST')) return [202, { session: { id: 'ses_9' } }]
      return [200, { normalizedState: 'failed', failure: { message: 'No room left.' } }]
    }
    await expect(createBox(new Api(environment), { project: 'app', spec: {} })).rejects.toThrow(
      'No room left.',
    )
  })
})

describe('signing in with the browser', () => {
  const options = { signal: new AbortController().signal, open: false }
  beforeEach(() => {
    environment['OCBOX_TOKEN'] = ''
    answer = ({ line }) =>
      line === 'POST /v1/auth/oauth2/token'
        ? [200, { access_token: 'token', refresh_token: 'refresh', expires_in: 900 }]
        : [200, {}]
  })

  it('exchanges the code that comes back, with the secret only it knows', async () => {
    let shown = new URL('http://none')
    let status = 0
    let page: Promise<string> | undefined
    await signInWithBrowser(environment, {
      ...options,
      show: (url) => {
        shown = new URL(url)
        const back = shown.searchParams.get('redirect_uri')
        const state = shown.searchParams.get('state')
        // A page that guesses the address but not the state changes nothing.
        page = fetch(`${back}?code=evil&state=wrong`)
          .then(async (response) => {
            status = response.status
            expect(await response.text()).toContain('Not this one')
            return fetch(`${back}?code=good&state=${state}`)
          })
          .then((response) => {
            // The page may load nothing: this program stops as soon as it is shown.
            expect(response.headers.get('content-security-policy')).toContain("default-src 'none'")
            return response.text()
          })
      },
    })
    expect(status).toBe(400)
    expect(await page).toContain('You’re in')
    expect(calls[0]?.body).toMatchObject({ grant_type: 'authorization_code', code: 'good' })
    const secret = calls[0]?.body['code_verifier'] as string
    expect(createHash('sha256').update(secret).digest('base64url')).toBe(
      shown.searchParams.get('code_challenge'),
    )
    expect(await accessToken(environment)).toBe('token')

    expect(await signOut(environment)).toBe(true)
    expect(calls.at(-1)).toMatchObject({
      line: 'POST /v1/auth/oauth2/revoke',
      body: { token: 'refresh' },
    })
    await expect(accessToken(environment)).rejects.toThrow('not signed in')
    expect(await signOut(environment)).toBe(false)
  })

  it('stops when the browser says no', async () => {
    let page: Promise<string> | undefined
    const refused = signInWithBrowser(environment, {
      ...options,
      show: (url) => {
        const asked = new URL(url).searchParams
        page = fetch(
          `${asked.get('redirect_uri')}?error=access_denied&state=${asked.get('state')}`,
        ).then((response) => response.text())
      },
    })
    await expect(refused).rejects.toThrow('refused in the browser')
    expect(await page).toContain('Not signed in')
    expect(readSignIn(environment)).toBeUndefined()
  })
})

describe('the account', () => {
  it('tries again when the service is busy, with the same key', async () => {
    answer = () => (calls.length < 3 ? [503, {}] : [200, { ok: true }])
    expect(await new Api(environment).call('POST', 'x')).toEqual({ ok: true })
    expect(new Set(calls.map(({ key }) => key)).size).toBe(1)
  })

  it('repeats what the service says about a refusal', async () => {
    answer = () => [
      409,
      { error: { code: 'CONFLICT', message: 'The box is stopped.', nextStep: 'Start it.' } },
    ]
    await expect(new Api(environment).call('GET', 'x')).rejects.toThrow(
      'The box is stopped. Start it.',
    )
  })

  it('says how to update when this version is too old, for a call and for a sign-in', async () => {
    let minimum = '99.0.0'
    answer = ({ line }) =>
      line === 'GET /v1/meta'
        ? [200, { minCliVersion: minimum }]
        : [400, { error: { code: 'INVALID', message: 'Unknown field.' } }]
    const call = () => new Api(environment).call('POST', 'x')
    const old = `needs 99.0.0 or newer. Update it with:\n  ${INSTALL_LINE}`
    await expect(call()).rejects.toThrow(old)
    await expect(requestTokens(apiAddress(environment), {})).rejects.toThrow(old)
    minimum = '0.0.1'
    await expect(call()).rejects.toThrow('Unknown field.')
    expect(await requestTokens(apiAddress(environment), {})).toBeUndefined()
    expect(readFileSync('README.md', 'utf8')).toContain(`\n${INSTALL_LINE}\n`)
  })

  it('compares versions by number', () => {
    expect(olderThan('0.9.9', '0.10.0')).toBe(true)
    expect(olderThan('1.0.0', '0.10.0')).toBe(false)
    expect(olderThan('0.1.2', '0.1.2')).toBe(false)
    expect(olderThan('0.1.2', 'soon')).toBe(false)
  })

  describe('with a saved sign-in', () => {
    const save = (expiresAt: number): void =>
      saveSignIn(environment, {
        api: apiAddress(environment).href,
        accessToken: 'old',
        refreshToken: 'refresh-1',
        expiresAt,
      })
    beforeEach(() => {
      environment['OCBOX_TOKEN'] = ''
      answer = ({ line, token }) => {
        if (line === 'POST /v1/auth/oauth2/token')
          return [200, { access_token: 'new', refresh_token: 'refresh-2', expires_in: 3600 }]
        return token === 'Bearer new' ? [200, {}] : [401, {}]
      }
    })

    it('renews it once when several commands need it', async () => {
      save(Date.now() - 1)
      const tokens = await Promise.all([1, 2, 3].map(() => accessToken(environment)))
      expect(tokens).toEqual(['new', 'new', 'new'])
      expect(calls.map(({ body }) => body)).toEqual([
        { client_id: 'ocb_cli', grant_type: 'refresh_token', refresh_token: 'refresh-1' },
      ])
      expect(readSignIn(environment)?.refreshToken).toBe('refresh-2')
      if (process.platform !== 'win32')
        expect(statSync(signInPath(environment)).mode & 0o777).toBe(0o600)
    })

    it('renews it when the service refuses it early', async () => {
      save(Date.now() + 3_600_000)
      await new Api(environment).call('GET', 'x')
      expect(calls.map(({ token }) => token)).toEqual(['Bearer old', '', 'Bearer new'])
    })

    it('never sends it to another service', async () => {
      save(Date.now() + 3_600_000)
      await expect(
        accessToken({ ...environment, OCBOX_API_URL: 'https://other.example' }),
      ).rejects.toThrow('ocbox login')
    })

    it('asks for a new one when it has ended or is damaged', async () => {
      save(Date.now() - 1)
      answer = () => [400, { error: 'invalid_grant' }]
      await expect(accessToken(environment)).rejects.toThrow('Your sign-in has ended')
      writeFileSync(signInPath(environment), '{')
      await expect(accessToken(environment)).rejects.toThrow('not signed in')
      expect(readFileSync(signInPath(environment), 'utf8')).toBe('{')
    })
  })

  it.each(['127.0.0.1', 'localhost'])('tries once more when %s did not connect', async (host) => {
    const { port } = server.address() as AddressInfo
    const api = new Api({ ...environment, OCBOX_API_URL: `http://${host}:${port}` })
    answer = () => [200, { ok: true }]
    await new Promise((resolve) => server.close(resolve))
    await expect(api.call('GET', 'x')).rejects.toThrow(
      `Could not connect to ${host}:${port}. Check your network and try again.`,
    )
    const late = setTimeout(() => server.listen(port, '127.0.0.1'), 100)
    await expect(api.call('GET', 'x')).resolves.toEqual({ ok: true })
    clearTimeout(late)
    expect(calls).toHaveLength(1)
  })

  it('tells a connection that failed at every address from one that broke later', () => {
    const failed = (syscall: string) => Object.assign(new Error('ETIMEDOUT'), { syscall })
    expect(neverConnected(new AggregateError([failed('connect'), failed('connect')]))).toBe(true)
    expect(neverConnected(failed('getaddrinfo'))).toBe(true)
    expect(neverConnected(failed('read'))).toBe(false)
  })

  it('sends a token only over https', () => {
    expect(() => apiAddress({ OCBOX_API_URL: 'http://example.com' })).toThrow('https')
    expect(apiAddress({ OCBOX_API_URL: 'https://example.com/sub/v1/' }).href).toBe(
      'https://example.com/sub/v1/',
    )
  })
})
