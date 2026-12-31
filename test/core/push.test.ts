import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeConnections } from '../../src/account/http.js'
import { apiAddress, saveSignIn, signInPath } from '../../src/account/sign-in.js'
import { hashOf } from '../../src/project/scan.js'
import type { WholeProject } from '../../src/targets/contract.js'
import { PIECES_MAX_FILES, PIECES_MAX_TOTAL_BYTES } from '../../src/targets/pieces.js'
import { wholeLimit } from '../../src/targets/whole.js'

interface ServiceCall {
  readonly line: string
  readonly token: string
  readonly key: string | undefined
  readonly body: Record<string, unknown>
}

interface PutCall {
  readonly url: string
  readonly authorization: string | undefined
  readonly bytes: Buffer
}

interface Piece {
  readonly hash: string
  readonly stored: number
  readonly raw: number
  readonly how: 'raw' | 'gzip'
}

interface Head {
  readonly version: number
  readonly files: number
  readonly bytes: number
  readonly pieces: readonly Piece[]
  readonly list: readonly Piece[]
  readonly fingerprint: string
}

/** `handled`: the test answered; otherwise the service answers on its own. */
type Answer = 'handled' | undefined

let server: Server
let base: string
let home: string
let environment: Record<string, string>
let serviceCalls: ServiceCall[]
let putCalls: PutCall[]
/** What the service's store holds, by piece hash. */
let served: Map<string, Buffer>
/** What the box holds after the apply request of the large push, as last decoded. */
let applied: Map<string, { readonly bytes: Buffer; readonly mode: number }> | undefined
let onService: (call: ServiceCall, response: ServerResponse) => Answer | undefined
let onPut: (call: PutCall, response: ServerResponse) => void
/** One new store address per asked piece and request. */
let issued: number

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-push-')))
  serviceCalls = []
  putCalls = []
  served = new Map()
  applied = undefined
  issued = 0
  onService = () => undefined
  onPut = (call, response) => {
    served.set(hashOf(call.bytes), call.bytes)
    response.writeHead(200)
    response.end()
  }
  server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => void chunks.push(chunk))
    request.on('end', () => {
      const bytes = Buffer.concat(chunks)
      if (request.method === 'PUT') {
        const call: PutCall = {
          url: request.url ?? '',
          authorization: request.headers.authorization,
          bytes,
        }
        putCalls.push(call)
        onPut(call, response)
        return
      }
      const call: ServiceCall = {
        line: `${request.method} ${request.url}`,
        token: request.headers.authorization ?? '',
        key: request.headers['idempotency-key'] as string | undefined,
        body: JSON.parse(bytes.toString('utf8') || '{}') as Record<string, unknown>,
      }
      serviceCalls.push(call)
      if (onService(call, response) === 'handled') return
      answerService(call, response)
    })
  })
  await new Promise<void>((resolve) => void server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  environment = {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: home,
    XDG_STATE_HOME: join(home, 'state'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'),
    OCBOX_API_URL: base,
  }
})

afterEach(() => {
  server.closeAllConnections()
  server.close()
  closeConnections()
  rmSync(home, { recursive: true, force: true })
})

const json = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

/** The raw bytes of a piece: stored either as they are or gzip. */
function pieceBytes(piece: Piece): Buffer {
  const bytes = served.get(piece.hash)
  if (bytes === undefined) throw new Error(`the store has no piece ${piece.hash}`)
  return piece.how === 'gzip' ? gunzipSync(bytes) : bytes
}

/** Decodes what a head describes from the store's pieces: the files as the box gets them. */
function filesFrom(head: Head): Map<string, { readonly bytes: Buffer; readonly mode: number }> {
  const contents = head.pieces.map(pieceBytes)
  const list = Buffer.concat(head.list.map(pieceBytes)).toString('utf8')
  const files = new Map<string, { readonly bytes: Buffer; readonly mode: number }>()
  for (const line of list.split('\n').filter(Boolean)) {
    const entry = JSON.parse(line) as {
      path: string
      size: number
      mode: number
      sha256: string
      parts: readonly (readonly [number, number, number])[]
    }
    const bytes = Buffer.concat(
      entry.parts.map(([at, offset, length]) =>
        (contents[at] as Buffer).subarray(offset, offset + length),
      ),
    )
    if (bytes.length !== entry.size || hashOf(bytes) !== entry.sha256)
      throw new Error(`the store holds other bytes for ${entry.path}`)
    files.set(entry.path, { bytes, mode: entry.mode })
  }
  return files
}

/** The service's own answers: pieces and the apply step of a large push. */
function answerService(call: ServiceCall, response: ServerResponse): void {
  if (call.line.endsWith('/source/pieces')) {
    const asked = (call.body['pieces'] ?? []) as readonly { hash: string; size: number }[]
    const pieces = asked.map(({ hash, size }) => {
      if (served.has(hash)) return { hash, size, url: null, expiresAt: Date.now() + 60_000 }
      issued += 1
      return { hash, size, url: `${base}/store/${hash}/${issued}`, expiresAt: Date.now() + 60_000 }
    })
    json(response, 200, { pieces })
    return
  }
  if (call.line.endsWith('/source/large')) {
    applied = filesFrom(call.body['head'] as Head)
    json(response, 200, { state: 'succeeded' })
    return
  }
  json(response, 404, { error: { code: 'not_found', message: 'no' } })
}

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

const largeCalls = () => serviceCalls.filter((call) => call.line.endsWith('/source/large'))

describe('ocbox push', () => {
  it('sends 300 files to the box byte for byte, with the right as bearer on every call', async () => {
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
    files['.env'] = Buffer.from('SECRET=1\n')
    const root = project(files)
    const right = rightFor('ses_1')
    const ran = await cli(['push', right], root, { OCBOX_TOKEN: 'a-regular-token' })
    expect(ran).toEqual({ status: 0, stdout: '', stderr: 'ocbox: sent 300 files to the box\n' })
    expect(applied?.size).toBe(300)
    for (const [path, want] of expected) {
      expect(applied?.get(path)?.mode, path).toBe(want.mode)
      expect(applied?.get(path)?.bytes.equals(want.bytes), path).toBe(true)
    }
    expect(applied?.has('.env')).toBe(false)
    expect(serviceCalls.map(({ line }) => line)).toEqual([
      'POST /v1/sessions/ses_1/source/pieces',
      'POST /v1/sessions/ses_1/source/large',
    ])
    for (const call of serviceCalls) expect(call.token).toBe(`Bearer ${right}`)
    expect(putCalls.length).toBeGreaterThan(0)
    for (const call of putCalls) {
      expect(call.authorization).toBeUndefined()
      expect(call.url.startsWith('/store/')).toBe(true)
    }
    const body = largeCalls()[0]?.body ?? {}
    expect(body).not.toHaveProperty('replace')
    expect(body).not.toHaveProperty('keep')
    expect(body['head']).toMatchObject({ version: 1, files: 300 })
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
    expect(applied?.size).toBe(2)
    for (const call of serviceCalls) expect(call.token).toBe(`Bearer ${right}`)
    expect(serviceCalls.some((call) => call.line.includes('oauth2/token'))).toBe(false)
    expect(readFileSync(signInPath(environment), 'utf8')).toBe(saved)
    expect(existsSync(join(environment['XDG_STATE_HOME'] as string, 'ocbox', 'projects'))).toBe(
      false,
    )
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
    expect(serviceCalls).toHaveLength(0)
  })

  it('says an expired right has expired, and never shows it', async () => {
    const root = project({ 'a.txt': 'one\n' })
    const right = rightFor('ses_1', Math.floor(Date.now() / 1000) - 60)
    const ran = await cli(['push', right], root)
    expect(ran.status).toBe(125)
    expect(ran.stderr).toBe('ocbox: This push right has expired. Ask for a new one.\n')
    expect(`${ran.stdout}${ran.stderr}`).not.toContain(right)
    expect(serviceCalls).toHaveLength(0)
  })

  it('says the service refused the right, and never shows it', async () => {
    const root = project({ 'a.txt': 'one\n' })
    const right = rightFor('ses_1')
    onService = (call, response) => {
      if (!call.line.endsWith('/source/pieces')) return undefined
      json(response, 401, { error: { code: 'unauthorized', message: 'no' } })
      return 'handled'
    }
    const ran = await cli(['push', right], root)
    expect(ran.status).toBe(125)
    expect(ran.stderr).toBe('ocbox: The service refused this push right. Ask for a new one.\n')
    expect(`${ran.stdout}${ran.stderr}`).not.toContain(right)
    expect(serviceCalls).toHaveLength(1)
    expect(serviceCalls[0]).toMatchObject({
      line: 'POST /v1/sessions/ses_1/source/pieces',
      token: `Bearer ${right}`,
    })
  })

  it('names the files that also changed in the box, and replaces them only with --force', async () => {
    const root = project({ 'a.txt': 'one\n', 'b.txt': 'two\n' })
    // Every apply step of a push without --force is refused, as the box edited its file.
    onService = (call, response) => {
      if (!call.line.endsWith('/source/large')) return undefined
      if (!forced) {
        json(response, 409, {
          error: {
            code: 'X',
            reasonCode: 'box_edited',
            message: 'no',
            conflictPaths: ['a.txt'],
            conflictVersions: [{ path: 'a.txt', base: 'b'.repeat(64) }],
          },
        })
        return 'handled'
      }
      applied = filesFrom(call.body['head'] as Head)
      json(response, 200, { state: 'succeeded' })
      return 'handled'
    }
    let forced = false

    const plain = await cli(['push', rightFor('ses_1')], root)
    expect(plain.status).toBe(125)
    expect(plain.stderr).toContain('the command did not run')
    expect(plain.stderr).toContain('  a.txt\n')
    expect(largeCalls()).toHaveLength(1)
    // Without --force nothing may be replaced, so no replace list is sent.
    expect(largeCalls()[0]?.body).not.toHaveProperty('replace')
    expect(applied).toBeUndefined()

    // With --force whatever the box holds is replaced: the first apply call may refuse, and the
    // same call goes again with the versions the box named.
    let refusals = 0
    onService = (call, response) => {
      if (!call.line.endsWith('/source/large')) return undefined
      refusals += 1
      if (refusals === 1) {
        json(response, 409, {
          error: {
            code: 'X',
            reasonCode: 'box_edited',
            message: 'no',
            conflictPaths: ['a.txt'],
            conflictVersions: [{ path: 'a.txt', base: 'b'.repeat(64) }],
          },
        })
        return 'handled'
      }
      applied = filesFrom(call.body['head'] as Head)
      json(response, 200, { state: 'succeeded' })
      return 'handled'
    }
    serviceCalls = []
    putCalls = []
    forced = true
    const withForce = await cli(['push', '--force', rightFor('ses_1')], root)
    expect(withForce).toEqual({ status: 0, stdout: '', stderr: 'ocbox: sent 2 files to the box\n' })
    expect(applied?.size).toBe(2)
    expect(largeCalls()).toHaveLength(2)
    expect(largeCalls()[1]?.body['replace']).toEqual([{ path: 'a.txt', base: 'b'.repeat(64) }])
    expect(largeCalls()[1]?.key).toBe(largeCalls()[0]?.key)
  })

  it('stops when the user stops it, and asks nothing more of the service', async () => {
    const root = project({ 'a.txt': 'one\n', 'b.txt': 'two\n' })
    let seen: () => void = () => {}
    const uploading = new Promise<void>((resolve) => {
      seen = resolve
    })
    onPut = () => {
      seen()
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
    expect(putCalls.length).toBeGreaterThan(0)
    expect(largeCalls()).toHaveLength(0)
    expect(applied).toBeUndefined()
  })

  it('asks for the right when it is not given', async () => {
    const root = project({ 'a.txt': 'one\n' })
    for (const args of [[], ['--force']]) {
      const ran = await cli(['push', ...args], root)
      expect(ran.status).toBe(2)
      expect(ran.stderr).toBe('ocbox: Say what to push, for example `ocbox push <right>`\n')
    }
    expect(serviceCalls).toHaveLength(0)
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
      expect([...(applied?.keys() ?? [])]).toEqual(['a.txt'])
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
        `more than ${PIECES_MAX_TOTAL_BYTES} bytes`,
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
      expect(serviceCalls).toHaveLength(0)
    })
  })
})
