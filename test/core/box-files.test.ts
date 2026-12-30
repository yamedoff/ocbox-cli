import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiAddress, saveSignIn } from '../../src/account/sign-in.js'
import { pullFromMachine } from '../../src/project/pull.js'
import { hashOf } from '../../src/project/scan.js'
import { SentFiles } from '../../src/project/sent.js'
import { openBox } from '../../src/targets/box.js'
import type { MachineFile } from '../../src/targets/contract.js'
import { SKIPPED } from '../../src/targets/shell-machine.js'

interface Call {
  readonly line: string
  readonly token: string
  readonly body: Record<string, unknown>
}
type Reply = readonly [status: number, body: unknown] | 'silence'
type Respond = (call: Call) => Reply | Promise<Reply>

interface Served {
  readonly content: Buffer
  readonly executable?: boolean
  readonly size?: number
  readonly hash?: string
}

let server: Server
let calls: Call[]
let answer: Respond
let home: string
let environment: Record<string, string>
let base: string
let sshLog: string

const windows = process.platform === 'win32'
const READ = 'POST /v1/sessions/ses_1/source/read'
const SSH_ACCESS = 'POST /v1/sessions/ses_1/ssh-access'
const META = 'GET /v1/meta'

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-box-files-')))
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
        body: form ? Object.fromEntries(new URLSearchParams(text)) : JSON.parse(text || '{}'),
      }
      calls.push(call)
      void Promise.resolve(answer(call)).then((said) => {
        if (said === 'silence' || response.destroyed) return
        response.writeHead(said[0], { 'content-type': 'application/json', 'retry-after': '0' })
        response.end(JSON.stringify(said[1]))
      })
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
  base = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-box-files-ssh-')))
  sshLog = join(base, 'ssh.log')
  mkdirSync(join(base, 'bin'))
  mkdirSync(join(base, 'remote', 'workspace'), { recursive: true })
  if (!windows) {
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
    const script = `#!/bin/sh\necho x >> ${quote(sshLog)}\nfor last; do :; done\nHOME=${quote(join(base, 'remote'))} exec sh -c "$last"\n`
    writeFileSync(join(base, 'bin', 'ssh'), script, { mode: 0o755 })
    process.env['PATH'] = `${join(base, 'bin')}${delimiter}${process.env['PATH'] ?? ''}`
  }
})

const savedPath = process.env['PATH']
afterEach(() => {
  if (!windows) process.env['PATH'] = savedPath
  server.closeAllConnections()
  server.close()
  rmSync(home, { recursive: true, force: true })
  rmSync(base, { recursive: true, force: true })
})

const served = (content: string | Buffer, more: Omit<Served, 'content'> = {}): Served => ({
  content: Buffer.isBuffer(content) ? content : Buffer.from(content),
  ...more,
})

const listOf = (there: ReadonlyMap<string, Served>): Reply => [
  200,
  {
    kind: 'list',
    files: [...there].map(([path, file]) => ({
      path,
      hash: file.hash ?? hashOf(file.content),
      size: file.size ?? file.content.length,
      executable: file.executable ?? false,
    })),
  },
]

const readOf = (paths: readonly string[], there: ReadonlyMap<string, Served>): Reply => {
  const found: unknown[] = []
  const missing: string[] = []
  for (const path of paths) {
    const file = there.get(path)
    if (file === undefined) missing.push(path)
    else
      found.push({
        path,
        hash: file.hash ?? hashOf(file.content),
        size: file.size ?? file.content.length,
        executable: file.executable ?? false,
        content: file.content.toString('base64'),
      })
  }
  return [200, { kind: 'read', files: found, missing }]
}

const fake =
  (
    there: ReadonlyMap<string, Served>,
    overrides: {
      readonly list?: () => Reply
      readonly read?: (paths: readonly string[]) => Reply | Promise<Reply>
    } = {},
  ): Respond =>
  ({ line, body }) => {
    if (line === META) return [200, { minCliVersion: '0.0.1' }]
    if (line === SSH_ACCESS)
      return [200, { host: '127.0.0.1', port: 22, user: 'user', token: 'token' }]
    if (line === READ && body['kind'] === 'list') return overrides.list?.() ?? listOf(there)
    if (line === READ && body['kind'] === 'read') {
      const paths = body['paths'] as readonly string[]
      return overrides.read?.(paths) ?? readOf(paths, there)
    }
    return [404, { error: { code: 'X', message: 'Unexpected.' } }]
  }

const put = (path: string, content: string | Buffer): void => {
  const target = join(base, 'remote', 'workspace', path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

const sshCalls = (): number =>
  existsSync(sshLog)
    ? readFileSync(sshLog, 'utf8')
        .split('\n')
        .filter((line) => line !== '').length
    : 0

const listCalls = (): Call[] =>
  calls.filter(({ line, body }) => line === READ && body['kind'] === 'list')
const readCalls = (): Call[] =>
  calls.filter(({ line, body }) => line === READ && body['kind'] === 'read')
const noSsh = (): void => {
  expect(calls.some(({ line }) => line === SSH_ACCESS)).toBe(false)
  expect(sshCalls()).toBe(0)
}

const read = async (
  choose: (files: readonly MachineFile[]) => readonly string[],
  signal = new AbortController().signal,
) => {
  const box = await openBox('ses_1', { root: '/project', environment })
  return box.read(choose, signal)
}

describe('reading a box for pull', () => {
  it.skipIf(windows)('asks a service that cannot serve it only once, then uses SSH', async () => {
    put('a.txt', 'over ssh')
    const busy: Reply = [503, { error: { code: 'UNAVAILABLE', message: 'Not now.' } }]
    const there = new Map<string, Served>([['a.txt', served('over ssh')]])
    answer = fake(there, { list: () => busy })
    expect((await read(() => ['a.txt'])).get('a.txt')?.toString()).toBe('over ssh')
    expect(listCalls()).toHaveLength(1)
    answer = fake(there, { read: () => busy })
    expect((await read(() => ['a.txt'])).get('a.txt')?.toString()).toBe('over ssh')
    expect(readCalls()).toHaveLength(1)
    expect(sshCalls()).toBe(2)
  })

  it('reads changed files with one list call and one read call, and no SSH', async () => {
    const there = new Map<string, Served>([
      ['a.txt', served('one')],
      ['b.txt', served('two', { executable: true })],
    ])
    answer = fake(there)
    const seen: string[][] = []
    const result = await read((files) => {
      seen.push(files.map(({ path }) => path))
      expect(files.find(({ path }) => path === 'b.txt')).toEqual({
        path: 'b.txt',
        hash: hashOf(Buffer.from('two')),
        executable: true,
      })
      return ['a.txt']
    })
    expect([...result].map(([path, data]) => [path, data.toString()])).toEqual([['a.txt', 'one']])
    expect(seen).toEqual([['a.txt', 'b.txt']])
    expect(listCalls()).toHaveLength(1)
    expect(listCalls()[0]?.body).toEqual({ kind: 'list', skip: SKIPPED })
    expect(readCalls()).toHaveLength(1)
    expect(readCalls()[0]?.body).toEqual({ kind: 'read', paths: ['a.txt'] })
    noSsh()
  })

  it('asks only for the list when nothing is chosen', async () => {
    answer = fake(new Map([['a.txt', served('one')]]))
    const result = await read(() => [])
    expect(result.size).toBe(0)
    expect(calls.map(({ line }) => line)).toEqual([READ])
    expect(readCalls()).toHaveLength(0)
    noSsh()
  })

  it.skipIf(windows)('falls back to SSH when the service answers 404', async () => {
    put('a.txt', 'from ssh')
    answer = fake(new Map(), {
      list: () => [404, { error: { code: 'NOT_FOUND', message: 'No such route.' } }],
    })
    const seen: string[][] = []
    const result = await read((files) => {
      seen.push(files.map(({ path }) => path))
      return ['a.txt']
    })
    expect(result.get('a.txt')?.toString()).toBe('from ssh')
    expect(listCalls()).toHaveLength(1)
    expect(readCalls()).toHaveLength(0)
    expect(seen).toHaveLength(1)
    expect(sshCalls()).toBe(1)
  })

  it.skipIf(windows)(
    'falls back to SSH with the chosen paths when a read fails, choosing once',
    async () => {
      put('b.txt', 'via ssh')
      answer = fake(
        new Map([
          ['a.txt', served('one')],
          ['b.txt', served('two')],
        ]),
        {
          read: () => [500, { error: { code: 'X', message: 'Boom.' } }],
        },
      )
      const said = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
      try {
        let chosen = 0
        const result = await read((files) => {
          chosen += 1
          expect(files.map(({ path }) => path)).toEqual(['a.txt', 'b.txt'])
          return ['b.txt']
        })
        expect([...result].map(([path, data]) => [path, data.toString()])).toEqual([
          ['b.txt', 'via ssh'],
        ])
        expect(chosen).toBe(1)
        expect(readCalls()).toHaveLength(1)
        expect(sshCalls()).toBe(1)
        expect(said).not.toHaveBeenCalled()
      } finally {
        said.mockRestore()
      }
    },
  )

  it.skipIf(windows)('goes over SSH when one chosen file is too large', async () => {
    put('big.bin', 'via ssh')
    const over = 2.5 * 1024 * 1024 + 1
    answer = fake(new Map([['big.bin', served('tiny', { size: over })]]))
    const result = await read(() => ['big.bin'])
    expect(result.get('big.bin')?.toString()).toBe('via ssh')
    expect(readCalls()).toHaveLength(0)
    expect(sshCalls()).toBe(1)
  })

  it.skipIf(windows)('goes over SSH when all chosen files together are too large', async () => {
    const there = new Map<string, Served>()
    for (let at = 0; at < 6; at += 1) {
      put(`f${at}`, 'x')
      there.set(`f${at}`, served('x', { size: 2_400_000 }))
    }
    answer = fake(there)
    const result = await read(() => [...there.keys()])
    expect(result.size).toBe(6)
    expect(readCalls()).toHaveLength(0)
    expect(sshCalls()).toBe(1)
  })

  it('takes a file of exactly 2.5 MiB over the service', async () => {
    const size = 2.5 * 1024 * 1024
    answer = fake(new Map([['exact.bin', served(Buffer.alloc(size, 1))]]))
    const result = await read(() => ['exact.bin'])
    expect(result.get('exact.bin')?.length).toBe(size)
    expect(readCalls()).toHaveLength(1)
    noSsh()
  })

  it('splits chosen files into groups of at most 2.5 MiB, in the order chosen', async () => {
    const there = new Map<string, Served>()
    for (let at = 0; at < 5; at += 1) there.set(`f${at}`, served(Buffer.alloc(1024 * 1024, at)))
    answer = fake(there)
    const result = await read(() => [...there.keys()])
    expect(result.size).toBe(5)
    expect(readCalls().map(({ body }) => body['paths'])).toEqual([
      ['f0', 'f1'],
      ['f2', 'f3'],
      ['f4'],
    ])
    noSsh()
  })

  it('splits chosen files into groups of at most 500 paths and reads at most 3 at once', async () => {
    const there = new Map<string, Served>()
    for (let at = 0; at < 3001; at += 1) there.set(`f${at}`, served('x'))
    let active = 0
    let most = 0
    let release: (() => void) | undefined
    let fallback: NodeJS.Timeout | undefined
    const gate = new Promise<void>((done) => {
      release = done
    })
    answer = fake(there, {
      read: (paths) => {
        active += 1
        most = Math.max(most, active)
        if (fallback === undefined) fallback = setTimeout(() => release?.(), 5_000)
        if (active === 3) {
          if (fallback !== undefined) clearTimeout(fallback)
          setTimeout(() => release?.(), 50)
        }
        return gate.then(() => {
          active -= 1
          return readOf(paths, there)
        })
      },
    })
    const result = await read(() => [...there.keys()])
    expect(result.size).toBe(3001)
    const groups = readCalls().map(({ body }) => body['paths'] as string[])
    expect(groups.map((group) => group.length)).toEqual([500, 500, 500, 500, 500, 500, 1])
    expect(groups.flat()).toEqual([...there.keys()])
    expect(most).toBe(3)
    noSsh()
  })

  it.skipIf(windows).each(['wrong hash', 'unasked path', 'bad base64'] as const)(
    'falls back to SSH on a %s in an answer',
    async (bad) => {
      put('a.txt', 'via ssh')
      const content = 'one'
      const hash = hashOf(Buffer.from(content))
      const good = {
        path: 'a.txt',
        hash,
        size: 3,
        executable: false,
        content: Buffer.from(content).toString('base64'),
      }
      const files =
        bad === 'wrong hash'
          ? [{ ...good, hash: '0'.repeat(64) }]
          : bad === 'unasked path'
            ? [good, { ...good, path: 'other.txt' }]
            : [{ ...good, content: 'not base64!' }]
      answer = fake(new Map([['a.txt', served(content)]]), {
        read: () => [200, { kind: 'read', files, missing: [] }],
      })
      let chosen = 0
      const result = await read(() => {
        chosen += 1
        return ['a.txt']
      })
      expect(result.get('a.txt')?.toString()).toBe('via ssh')
      expect(chosen).toBe(1)
      expect(readCalls()).toHaveLength(1)
      expect(sshCalls()).toBe(1)
    },
  )

  it('leaves a missing file out of the map', async () => {
    const there = new Map<string, Served>([
      ['a.txt', served('one')],
      ['b.txt', served('two')],
    ])
    answer = fake(there, {
      read: (paths) => [
        200,
        {
          kind: 'read',
          files: [
            {
              path: 'a.txt',
              hash: hashOf(Buffer.from('one')),
              size: 3,
              executable: false,
              content: Buffer.from('one').toString('base64'),
            },
          ],
          missing: paths.filter((path) => path !== 'a.txt'),
        },
      ],
    })
    const result = await read(() => ['a.txt', 'b.txt'])
    expect([...result.keys()]).toEqual(['a.txt'])
    expect(readCalls()[0]?.body).toEqual({ kind: 'read', paths: ['a.txt', 'b.txt'] })
    noSsh()
  })

  it('ends without SSH when the caller stops during the list', async () => {
    const stop = new AbortController()
    answer = ({ line, body }) => {
      if (line === READ && body['kind'] === 'list') {
        stop.abort()
        return 'silence'
      }
      return [404, { error: { code: 'X', message: 'Unexpected.' } }]
    }
    await expect(read(() => ['a.txt'], stop.signal)).rejects.toThrow()
    expect(listCalls()).toHaveLength(1)
    noSsh()
  })

  it('ends without SSH when the caller stops during a read', async () => {
    const there = new Map<string, Served>([['a.txt', served('one')]])
    const stop = new AbortController()
    const baseAnswer = fake(there)
    answer = (call) => {
      if (call.line === READ && call.body['kind'] === 'read') {
        stop.abort()
        return 'silence'
      }
      return baseAnswer(call)
    }
    let chosen = 0
    await expect(
      read(() => {
        chosen += 1
        return ['a.txt']
      }, stop.signal),
    ).rejects.toThrow()
    expect(chosen).toBe(1)
    expect(readCalls()).toHaveLength(1)
    noSsh()
  })

  it.each(['expired', 'missing'] as const)('shows a %s sign-in error', async (kind) => {
    const { OCBOX_TOKEN: _, ...signedIn } = environment
    environment = signedIn
    if (kind === 'expired')
      saveSignIn(environment, {
        api: apiAddress(environment).href,
        accessToken: 'old',
        refreshToken: 'refresh-1',
        expiresAt: Date.now() - 1,
      })
    answer = ({ line }) => {
      if (line === 'POST /v1/auth/oauth2/token') return [400, { error: 'invalid_grant' }]
      if (line === META) return [200, { minCliVersion: '0.0.1' }]
      return [200, { kind: 'list', files: [] }]
    }
    await expect(read(() => [])).rejects.toThrow(
      kind === 'expired' ? 'Your sign-in has ended' : 'You are not signed in',
    )
    expect(listCalls()).toHaveLength(0)
    noSsh()
  })
})

describe('pulling over the new road', () => {
  it('brings back changes, a removal and an executable file without SSH', async () => {
    const root = join(home, 'project')
    const state = join(home, 'state')
    mkdirSync(root)
    writeFileSync(join(root, 'exec.sh'), 'old')
    writeFileSync(join(root, 'gone.txt'), 'one')
    writeFileSync(join(root, 'conflict.txt'), 'mine')
    writeFileSync(join(root, 'same.txt'), 'same')
    const box = await openBox('ses_1', { root, environment })
    const record = new SentFiles(state, root, box.id)
    const sent = (text: string) => {
      const content = Buffer.from(text)
      return { hash: hashOf(content), executable: false, size: content.length, modified: 0 }
    }
    record.save(
      new Map([
        ['exec.sh', sent('old')],
        ['gone.txt', sent('one')],
        ['conflict.txt', sent('one')],
        ['same.txt', sent('same')],
      ]),
      [],
    )
    const there = new Map<string, Served>([
      ['exec.sh', served('new', { executable: true })],
      ['conflict.txt', served('theirs')],
      ['same.txt', served('same')],
    ])
    answer = fake(there)
    const first = await pullFromMachine({
      root,
      machine: box,
      state,
      replace: false,
      signal: new AbortController().signal,
    })
    expect(first).toEqual({ written: [], removed: [], conflicts: ['conflict.txt'], skipped: [] })
    expect(listCalls()).toHaveLength(1)
    expect(readCalls()).toHaveLength(0)
    noSsh()

    calls = []
    const second = await pullFromMachine({
      root,
      machine: box,
      state,
      replace: true,
      signal: new AbortController().signal,
    })
    expect(second).toEqual({
      written: ['exec.sh', 'conflict.txt'],
      removed: ['gone.txt'],
      conflicts: [],
      skipped: [],
    })
    expect(listCalls()).toHaveLength(1)
    expect(readCalls()).toHaveLength(1)
    expect(readCalls()[0]?.body).toEqual({ kind: 'read', paths: ['exec.sh', 'conflict.txt'] })
    noSsh()
    expect(readFileSync(join(root, 'exec.sh'), 'utf8')).toBe('new')
    expect(readFileSync(join(root, 'conflict.txt'), 'utf8')).toBe('theirs')
    expect(readFileSync(join(root, 'same.txt'), 'utf8')).toBe('same')
    expect(existsSync(join(root, 'gone.txt'))).toBe(false)
    expect(new SentFiles(state, root, box.id).files.get('exec.sh')?.executable).toBe(true)
    if (!windows) expect(statSync(join(root, 'exec.sh')).mode & 0o100).not.toBe(0)
  })
})
