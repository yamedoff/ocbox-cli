import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeConnections } from '../../src/account/http.js'
import { apiAddress, saveSignIn, signInPath } from '../../src/account/sign-in.js'
import type { WholeProject } from '../../src/targets/contract.js'
import { PIECES_MAX_FILES, PIECES_MAX_TOTAL_BYTES } from '../../src/targets/pieces.js'
import { wholeLimit } from '../../src/targets/whole.js'
import { type Answer, type Call, type LocalService, startLocalService } from './local-service.js'

let server: Server
let service: LocalService
let home: string
let environment: Record<string, string>
let calls: Call[]
let onService: (call: Call) => Answer | undefined
let onPut: (hash: string, bytes: Buffer) => boolean | Promise<boolean>

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-push-')))
  calls = []
  onService = () => undefined
  onPut = () => true
  service = await startLocalService({
    calls,
    answer: (call) => onService(call),
    put: (hash, bytes) => onPut(hash, bytes),
  })
  server = service.server
  environment = {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: home,
    XDG_STATE_HOME: join(home, 'state'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'),
    OCBOX_API_URL: service.base,
  }
})

afterEach(() => {
  server.closeAllConnections()
  server.close()
  closeConnections()
  rmSync(home, { recursive: true, force: true })
})

const serviceCalls = (): Call[] => calls.filter(({ line }) => !line.startsWith('PUT '))
const putCalls = (): Call[] => calls.filter(({ line }) => line.startsWith('PUT '))

const future = (): number => Math.floor(Date.now() / 1000) + 3600

/** A right as the service hands it out: the text with box and end, and a signature. */
function rightFor(box: string, exp = future(), owner = 'owner_1'): string {
  const payload = Buffer.from(JSON.stringify({ v: 1, owner, box, exp })).toString('base64url')
  const signature = Buffer.from('not-a-real-signature').toString('base64url')
  return `ocbpush_${payload}.${signature}`
}

let projects = 0

/** A project folder with the given files, made executable when their mode says so. */
function project(files: Record<string, string | Buffer | { bytes: Buffer; mode: number }>): string {
  projects += 1
  const root = join(home, `project-${projects}`)
  mkdirSync(join(root, '.git'), { recursive: true })
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path)
    mkdirSync(dirname(target), { recursive: true })
    const mode = typeof content === 'object' && !Buffer.isBuffer(content) ? content.mode : 0o644
    const bytes = typeof content === 'object' && !Buffer.isBuffer(content) ? content.bytes : content
    writeFileSync(target, bytes)
    if (mode === 0o755) chmodSync(target, mode)
  }
  return root
}

/** Fixed pseudo-random bytes of a file's own, so its content cannot be guessed from its name. */
function contentOf(label: string, length: number): Buffer {
  const out = Buffer.alloc(length)
  for (let at = 0; at < length; at += 32) {
    createHash('sha256').update(`${label}:${at}`).digest().copy(out, at)
  }
  return out
}

const childEnvironment = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => {
  const { OCBOX_TOKEN: _token, OCBOX_ON: _on, ...clean } = process.env
  return { ...clean, ...environment, ...extra }
}

interface Ran {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

async function cli(
  args: readonly string[],
  cwd: string,
  extra: Record<string, string | undefined> = {},
): Promise<Ran> {
  const child = spawn(process.execPath, [resolve('dist/index.js'), ...args], {
    cwd,
    env: childEnvironment(extra),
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

const largeCalls = () => serviceCalls().filter((call) => call.line.endsWith('/source/large'))

describe('ocbox push', () => {
  it('sends 301 files to the box byte for byte, with the right as bearer on every call', async () => {
    const expected = new Map<string, { readonly bytes: Buffer; readonly mode: number }>()
    const files: Record<string, Buffer | { bytes: Buffer; mode: number }> = {}
    for (let at = 0; at < 299; at += 1) {
      const path = `folder${at % 7}/file-${String(at).padStart(3, '0')}.dat`
      const bytes = contentOf(`file-${at}`, (at * 37) % 257)
      files[path] = bytes
      expected.set(path, { bytes, mode: 420 })
    }
    const script = Buffer.from('#!/bin/sh\necho hi\n')
    files['bin/run.sh'] = { bytes: script, mode: 0o755 }
    expected.set('bin/run.sh', { bytes: script, mode: 493 })
    // Too large for one request: it is uploaded, and the rest goes inside the request.
    const big = contentOf('big', 2_000_000)
    files['big.dat'] = big
    expected.set('big.dat', { bytes: big, mode: 420 })
    files['.env'] = Buffer.from('SECRET=1\n')
    const root = project(files)
    const right = rightFor('ses_1')
    const ran = await cli(['push', right], root, { OCBOX_TOKEN: 'a-regular-token' })
    expect(ran).toEqual({ status: 0, stdout: '', stderr: 'ocbox: sent 301 files to the box\n' })
    expect(service.applied?.size).toBe(301)
    for (const [path, want] of expected) {
      expect(service.applied?.get(path)?.mode, path).toBe(want.mode)
      expect(service.applied?.get(path)?.bytes.equals(want.bytes), path).toBe(true)
    }
    expect(service.applied?.has('.env')).toBe(false)
    expect(serviceCalls().map(({ line }) => line)).toEqual([
      'POST /v1/sessions/ses_1/source/pieces',
      'POST /v1/sessions/ses_1/source/large',
    ])
    for (const call of serviceCalls()) expect(call.token).toBe(`Bearer ${right}`)
    expect(putCalls().length).toBeGreaterThan(0)
    for (const call of putCalls()) {
      expect(call.token).toBe('')
      expect(call.line.startsWith('PUT /store/')).toBe(true)
    }
    const body = largeCalls()[0]?.body ?? {}
    expect(body).not.toHaveProperty('replace')
    expect(body).not.toHaveProperty('keep')
    expect(body['head']).toMatchObject({ version: 1, files: 301 })
  })

  it('does not use or touch a saved sign-in, nor write a record of what was sent', async () => {
    const root = project({ 'a.txt': 'one\n', 'b.txt': 'two\n' })
    saveSignIn(environment, {
      api: apiAddress(environment).href,
      accessToken: 'saved-access',
      refreshToken: 'saved-refresh',
      expiresAt: Date.now() + 3_600_000,
    })
    const saved = readFileSync(signInPath(environment), 'utf8')
    const right = rightFor('ses_1')
    const ran = await cli(['push', right], root)
    expect(ran).toEqual({ status: 0, stdout: '', stderr: 'ocbox: sent 2 files to the box\n' })
    expect(service.applied?.size).toBe(2)
    for (const call of serviceCalls()) expect(call.token).toBe(`Bearer ${right}`)
    expect(serviceCalls().some((call) => call.line.includes('oauth2/token'))).toBe(false)
    expect(readFileSync(signInPath(environment), 'utf8')).toBe(saved)
    // Only the read record (for not hashing unchanged files again) is kept; no sent-file record.
    const projects = join(environment['XDG_STATE_HOME'] as string, 'ocbox', 'projects')
    expect(existsSync(projects)).toBe(true)
    const folders = readdirSync(projects)
    expect(folders).toHaveLength(1)
    expect(readdirSync(join(projects, folders[0] as string))).toEqual(['read-record.json'])
  })

  it('says a malformed right is not a push right, and never shows it', async () => {
    const root = project({ 'a.txt': 'one\n' })
    const good = rightFor('ses_1')
    const payload = good.slice('ocbpush_'.length).split('.')[0] as string
    const signature = good.split('.')[1] as string
    const of = (value: unknown): string =>
      `ocbpush_${Buffer.from(JSON.stringify(value)).toString('base64url')}.${signature}`
    const bad = [
      'not-a-right',
      'ocbpush_',
      payload,
      `ocbpush_${payload}`,
      `ocbpush_${payload}.`,
      `ocbpush_.${signature}`,
      `ocbpush_${payload}.${signature}.more`,
      `ocbpush_${payload}.${signature}+`,
      `ocbpush_${Buffer.from('not json').toString('base64url')}.${signature}`,
      `ocbpush_${Buffer.from('[1,2]').toString('base64url')}.${signature}`,
      of({ v: 2, owner: 'o', box: 'ses_1', exp: future() }),
      of({ v: 1, box: 'ses_1', exp: future() }),
      of({ v: 1, owner: 'o', exp: future() }),
      of({ v: 1, owner: 'o', box: 'ses_1' }),
      of({ v: 1, owner: 'o', box: 'ses_1', exp: 'soon' }),
      of({ v: 1, owner: 'o', box: 'ses_1', exp: future() + 0.5 }),
      of({ v: 1, owner: 'o', box: 'bad box', exp: future() }),
    ]
    for (const right of bad) {
      const ran = await cli(['push', right], root)
      expect(ran.status, right).toBe(2)
      expect(ran.stderr, right).toBe(
        'ocbox: That is not a push right. Copy the whole command you were given.\n',
      )
      expect(`${ran.stdout}${ran.stderr}`, right).not.toContain(right)
    }
    expect(serviceCalls()).toHaveLength(0)
  })

  it('says an expired right has expired, and never shows it', async () => {
    const root = project({ 'a.txt': 'one\n' })
    const right = rightFor('ses_1', Math.floor(Date.now() / 1000) - 60)
    const ran = await cli(['push', right], root)
    expect(ran.status).toBe(125)
    expect(ran.stderr).toBe('ocbox: This push right has expired. Ask for a new one.\n')
    expect(`${ran.stdout}${ran.stderr}`).not.toContain(right)
    expect(serviceCalls()).toHaveLength(0)
  })

  it('says the service refused the right, and never shows it', async () => {
    const root = project({ 'a.txt': 'one\n' })
    const right = rightFor('ses_1')
    onService = (call) => {
      if (!call.line.endsWith('/source/large')) return undefined
      return [401, { error: { code: 'unauthorized', message: 'no' } }]
    }
    const ran = await cli(['push', right], root)
    expect(ran.status).toBe(125)
    expect(ran.stderr).toBe('ocbox: The service refused this push right. Ask for a new one.\n')
    expect(`${ran.stdout}${ran.stderr}`).not.toContain(right)
    expect(serviceCalls()).toHaveLength(1)
    expect(serviceCalls()[0]).toMatchObject({
      line: 'POST /v1/sessions/ses_1/source/large',
      token: `Bearer ${right}`,
    })
  })

  it('names the files that also changed in the box, and replaces them only with --force', async () => {
    const root = project({ 'a.txt': 'one\n', 'b.txt': 'two\n' })
    // Every apply step of a push without --force is refused, as the box edited its file.
    onService = (call) => {
      if (!call.line.endsWith('/source/large')) return undefined
      if (!forced) return boxEdited()
      return undefined
    }
    const boxEdited = (): Answer => [
      409,
      {
        error: {
          code: 'X',
          reasonCode: 'box_edited',
          message: 'no',
          conflictPaths: ['a.txt'],
          conflictVersions: [{ path: 'a.txt', base: 'b'.repeat(64) }],
        },
      },
    ]
    let forced = false

    const plain = await cli(['push', rightFor('ses_1')], root)
    expect(plain.status).toBe(125)
    // No words about commands or a sign-in: whoever holds only a right can do neither.
    expect(plain.stderr).toBe(
      'ocbox: nothing was replaced. These files were changed in the box:\n' +
        '  a.txt\nTo replace them with yours, run the same command with --force after `push`.\n',
    )
    expect(largeCalls()).toHaveLength(1)
    // Without --force nothing may be replaced, so no replace list is sent.
    expect(largeCalls()[0]?.body).not.toHaveProperty('replace')
    expect(service.applied).toBeUndefined()

    // With --force whatever the box holds is replaced: the first apply call may refuse, and the
    // same call goes again with the versions the box named.
    let refusals = 0
    onService = (call) => {
      if (!call.line.endsWith('/source/large')) return undefined
      refusals += 1
      return refusals === 1 ? boxEdited() : undefined
    }
    calls.length = 0
    forced = true
    const withForce = await cli(['push', '--force', rightFor('ses_1')], root)
    expect(withForce).toEqual({ status: 0, stdout: '', stderr: 'ocbox: sent 2 files to the box\n' })
    expect(service.applied?.size).toBe(2)
    expect(largeCalls()).toHaveLength(2)
    expect(largeCalls()[1]?.body['replace']).toEqual([{ path: 'a.txt', base: 'b'.repeat(64) }])
    expect(largeCalls()[1]?.key).toBe(largeCalls()[0]?.key)
  })

  // On Windows one program cannot send another a Ctrl+C: `kill` ends it at once instead.
  const windows = process.platform === 'win32'
  it.skipIf(windows)('stops when the user stops it, and asks nothing more', async () => {
    const root = project({ 'a.txt': 'one\n', 'big.dat': contentOf('big', 2_000_000) })
    let seen: () => void = () => {}
    const uploading = new Promise<void>((resolve) => {
      seen = resolve
    })
    onPut = () => {
      seen()
      // Holds the answer back until the test stops the command, so nothing follows.
      return new Promise<boolean>(() => {})
    }
    const child = spawn(process.execPath, [resolve('dist/index.js'), 'push', rightFor('ses_1')], {
      cwd: root,
      env: childEnvironment(),
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    await uploading
    child.kill('SIGINT')
    const status = await new Promise<number | null>((done) => child.on('close', done))
    expect(status).toBe(130)
    expect(stderr).toBe('')
    expect(putCalls().length).toBeGreaterThan(0)
    expect(largeCalls()).toHaveLength(0)
    expect(service.applied).toBeUndefined()
  })

  it('asks for the right when it is not given', async () => {
    const root = project({ 'a.txt': 'one\n' })
    for (const args of [[], ['--force']]) {
      const ran = await cli(['push', ...args], root)
      expect(ran.status).toBe(2)
      expect(ran.stderr).toBe('ocbox: Say what to push, for example `ocbox push <right>`\n')
    }
    expect(serviceCalls()).toHaveLength(0)
  })

  it.skipIf(process.platform === 'win32')(
    'leaves out what ocbox run leaves out, and says so',
    async () => {
      const root = project({ 'a.txt': 'one\n', '.env': 'SECRET=1\n', 'trail ': 'x' })
      const ran = await cli(['push', rightFor('ses_1')], root)
      expect(ran).toEqual({
        status: 0,
        stdout: '',
        stderr:
          'ocbox: left out trail : its name has a character that cannot be sent\n' +
          'ocbox: sent 1 file to the box\n',
      })
      expect([...(service.applied?.keys() ?? [])]).toEqual(['a.txt'])
      expect(largeCalls()[0]?.body['keep']).toEqual(['trail '])
    },
  )

  describe('the limits of a whole project', () => {
    const wholeOf = (files: readonly { readonly path: string; readonly size: number }[]) =>
      ({
        files: files.map(({ path, size }) => ({
          path,
          size,
          hash: '0'.repeat(64),
          executable: false,
          open: () => Readable.from([]),
        })),
        keep: [],
        sentBefore: () => false,
      }) as WholeProject

    it('names the file count and byte limits', () => {
      const tooMany = Array.from({ length: PIECES_MAX_FILES + 1 }, (_, at) => ({
        path: `f${at}.txt`,
        size: 0,
      }))
      expect(wholeLimit(wholeOf(tooMany))).toBe(`more than ${PIECES_MAX_FILES} files`)
      expect(wholeLimit(wholeOf([{ path: 'big.bin', size: PIECES_MAX_TOTAL_BYTES + 1 }]))).toBe(
        'more than 10.0 GB',
      )
      expect(wholeLimit(wholeOf([{ path: 'a.txt', size: 1 }]))).toBeUndefined()
    })

    it('names the path the cutter refuses', () => {
      for (const path of ['cafe\u0301.txt', '.ocb-cas-owned.json', `n/${'x'.repeat(256)}`]) {
        expect(
          wholeLimit(
            wholeOf([
              { path: 'a.txt', size: 1 },
              { path, size: 1 },
            ]),
          ),
          path,
        ).toBe(`the path ${path} cannot be sent`)
      }
    })

    it('refuses a path the cutter refuses before any request, and names it', async () => {
      const root = project({ 'a.txt': 'one\n', '.ocb-cas-owned.json': '{}\n' })
      const right = rightFor('ses_1')
      const ran = await cli(['push', right], root)
      expect(ran.status).toBe(125)
      expect(ran.stderr).toBe(
        'ocbox: The project cannot be sent: the path .ocb-cas-owned.json cannot be sent.\n',
      )
      expect(`${ran.stdout}${ran.stderr}`).not.toContain(right)
      expect(serviceCalls()).toHaveLength(0)
    })
  })
})
