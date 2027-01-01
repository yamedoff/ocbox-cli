import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeConnections } from '../../src/account/http.js'
import { type RunResult, runOnMachine } from '../../src/project/run.js'
import { hashOf, type SentFile } from '../../src/project/scan.js'
import { projectStateFolder, SentFiles } from '../../src/project/sent.js'
import { openBox } from '../../src/targets/box.js'
import {
  type Changes,
  type FileRemoval,
  type FileWrite,
  TargetError,
  type WholeProject,
} from '../../src/targets/contract.js'
import { INSIDE, PATIENCE } from '../../src/targets/large-push.js'
import { PIECES_MAX_FILES, PIECES_MAX_TOTAL_BYTES } from '../../src/targets/pieces.js'
import {
  type Answer,
  type Call,
  type Head,
  type LocalService,
  startLocalService,
} from './local-service.js'

const SSH = 'POST /v1/sessions/ses_1/ssh-access'
const START = 'POST /v1/sessions/ses_1/executions'
const FILES = 'POST /v1/sessions/ses_1/source/files'
const PIECES = 'POST /v1/sessions/ses_1/source/pieces'
const LARGE = 'POST /v1/sessions/ses_1/source/large'

let server: Server
let service: LocalService
let home: string
let environment: Record<string, string>
let calls: Call[]
let onService: (call: Call) => Answer | undefined
let onPut: (hash: string, bytes: Buffer) => boolean | Promise<boolean>

const patience = { ...PATIENCE }
const inside = { ...INSIDE }

/** Uploads every piece, as a project too large for one request does. */
const uploadAll = (): void => void Object.assign(INSIDE, { wholeBytes: 0, tailBytes: 0 })

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-box-large-')))
  calls = []
  onService = () => undefined
  onPut = () => true
  service = await startLocalService({
    calls,
    answer: (call) => {
      const said = onService(call)
      if (said !== undefined) return said
      if (call.line === FILES) return [200, { version: 2, state: 'succeeded' }]
      // No box answers SSH here; that it was asked for is what a test looks at.
      if (call.line === SSH) return refuse(500, 'no_ssh')
      if (call.line === START) return ended(0, 'ran')
      return undefined
    },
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
    OCBOX_TOKEN: 'given',
  }
})

afterEach(() => {
  Object.assign(PATIENCE, patience)
  Object.assign(INSIDE, inside)
  server.closeAllConnections()
  server.close()
  closeConnections()
  rmSync(home, { recursive: true, force: true })
})

const ended = (exitCode: number, stdout: string, stderr = ''): Answer => [
  202,
  { id: 'exe_1', result: { kind: 'command', exitCode, stdout, stderr, truncated: false } },
]

const refuse = (status: number, reasonCode: string, more: object = {}): Answer => [
  status,
  { error: { code: 'X', reasonCode, message: 'no', ...more } },
]

const putCalls = (): Call[] => calls.filter(({ line }) => line.startsWith('PUT '))
const serviceCalls = (): Call[] => calls.filter(({ line }) => !line.startsWith('PUT '))
const lines = (): string[] => serviceCalls().map(({ line }) => line)
const largeCalls = (): Call[] => calls.filter(({ line }) => line === LARGE)

interface Want {
  readonly bytes: Buffer
  readonly mode: number
}

/** Fixed pseudo-random bytes of a file's own, so its content cannot be guessed from its name. */
function contentOf(label: string, length: number): Buffer {
  const out = Buffer.alloc(length)
  for (let at = 0; at < length; at += 32) {
    createHash('sha256').update(`${label}:${at}`).digest().copy(out, at)
  }
  return out
}

let projects = 0

/** Writes one file under the project, made executable when its mode says so. */
function write(
  root: string,
  path: string,
  content: string | Buffer | { readonly bytes: Buffer; readonly mode: number },
): void {
  const target = join(root, path)
  mkdirSync(dirname(target), { recursive: true })
  const mode = typeof content === 'object' && !Buffer.isBuffer(content) ? content.mode : 0o644
  const bytes = typeof content === 'object' && !Buffer.isBuffer(content) ? content.bytes : content
  writeFileSync(target, bytes)
  if (mode === 0o755) chmodSync(target, mode)
}

/** A project folder with the given files. */
function project(files: Record<string, string | Buffer | Want>): string {
  projects += 1
  const root = join(home, `project-${projects}`)
  mkdirSync(join(root, '.git'), { recursive: true })
  for (const [path, content] of Object.entries(files)) write(root, path, content)
  return root
}

/** 300 files in folders, with one executable script. */
function fixture300(prefix: string): Map<string, Want> {
  const out = new Map<string, Want>()
  for (let at = 0; at < 299; at += 1) {
    const path = `folder${at % 7}/file-${String(at).padStart(3, '0')}.dat`
    out.set(path, { bytes: contentOf(`${prefix}-${at}`, (at * 37) % 257 || 1), mode: 420 })
  }
  const script = Buffer.from(`#!/bin/sh\necho ${prefix}\n`)
  out.set('bin/run.sh', { bytes: script, mode: 493 })
  return out
}

/** A project folder with those 300 files and anything else the test needs. */
function projectOf(
  expected: ReadonlyMap<string, Want>,
  extra: Record<string, string> = {},
): string {
  const files: Record<string, string | Want> = { ...extra }
  for (const [path, want] of expected) files[path] = want
  return project(files)
}

async function recordFor(root: string): Promise<SentFiles> {
  const box = await openBox('ses_1', { root, environment })
  return new SentFiles(projectStateFolder(root, environment), root, box.id)
}

/** Runs the joined push from a real project folder, with the record of what was sent. */
async function runOn(
  root: string,
  options: { signal?: AbortSignal } = {},
): Promise<{ result: RunResult; out: string; err: string }> {
  const machine = await openBox('ses_1', { root, environment })
  const seen = { out: '', err: '' }
  const result = await runOnMachine({
    root,
    machine,
    state: projectStateFolder(root, environment),
    command: 'echo hi',
    folder: '',
    replace: false,
    signal: options.signal ?? new AbortController().signal,
    stdout: (chunk) => {
      seen.out += Buffer.from(chunk)
    },
    stderr: (chunk) => {
      seen.err += Buffer.from(chunk)
    },
  })
  return { result, ...seen }
}

/** Runs the box on changes that are named, not read, e.g. a project of declared sizes. */
async function runChanges(changes: Changes, signal = new AbortController().signal) {
  const machine = await openBox('ses_1', { root: '/project', environment })
  return machine.run({
    changes,
    command: 'echo hi',
    folder: '',
    known: true,
    signal,
    applied: () => {},
    stdout: () => {},
    stderr: () => {},
  })
}

/** A change with a declared size, which nothing should try to read. */
function declaredFile(path: string, size: number): FileWrite {
  return {
    path,
    size,
    read: () => {
      throw new Error('nothing should read a declared file')
    },
    hash: '0'.repeat(64),
    executable: false,
    base: null,
  }
}

/** A whole project of declared sizes, which nothing should try to open. */
function wholeOf(files: readonly { readonly path: string; readonly size: number }[]): WholeProject {
  return {
    files: files.map(({ path, size }) => ({
      path,
      size,
      hash: '0'.repeat(64),
      executable: false,
      open: () => {
        throw new Error('nothing should open a declared file')
      },
    })),
    keep: [],
    sentBefore: () => false,
  }
}

const childEnvironment = (): NodeJS.ProcessEnv => {
  const { OCBOX_TOKEN: _token, OCBOX_ON: _on, ...clean } = process.env
  return { ...clean, ...environment }
}

interface Ran {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

async function cli(args: readonly string[], cwd: string): Promise<Ran> {
  const child = spawn(process.execPath, [resolve('dist/index.js'), ...args], {
    cwd,
    env: childEnvironment(),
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

describe('a large push from a box', () => {
  it('sends 300 files in one request on a first run, and runs the command after it', async () => {
    const expected = fixture300('first')
    const root = projectOf(expected, { '.env': 'SECRET=1\n' })
    const ran = await runOn(root)
    expect(ran).toEqual({ result: { kind: 'finished', exitCode: 0 }, out: 'ran', err: '' })
    expect(lines()).toEqual([LARGE, START])
    expect(putCalls()).toHaveLength(0)
    expect(service.applied?.size).toBe(300)
    for (const [path, want] of expected) {
      expect(service.applied?.get(path)?.mode, path).toBe(want.mode)
      expect(service.applied?.get(path)?.bytes.equals(want.bytes), path).toBe(true)
    }
  })

  it('uploads the whole project byte for byte, as the head and list describe it', async () => {
    uploadAll()
    const expected = fixture300('whole')
    const root = projectOf(expected, { '.env': 'SECRET=1\n' })
    await runOn(root)
    const head = largeCalls()[0]?.body['head'] as Head
    const got = service.filesFrom(head)
    expect(head.files).toBe(300)
    expect(head.bytes).toBe(
      [...expected.values()].reduce((sum, file) => sum + file.bytes.length, 0),
    )
    expect(got.size).toBe(300)
    for (const [path, want] of expected) {
      expect(got.get(path)?.mode, path).toBe(want.mode)
      expect(got.get(path)?.bytes.equals(want.bytes), path).toBe(true)
    }
    expect(got.has('.env')).toBe(false)
    expect(putCalls().length).toBeGreaterThan(0)
  })

  it('sends one edit again as a small push after the first large one', async () => {
    const expected = fixture300('first')
    const root = projectOf(expected)
    expect((await runOn(root)).result).toEqual({ kind: 'finished', exitCode: 0 })
    calls.length = 0
    const path = 'folder0/file-000.dat'
    const bytes = Buffer.from('an edit\n')
    write(root, path, bytes)
    const ran = await runOn(root)
    expect(ran).toEqual({ result: { kind: 'finished', exitCode: 0 }, out: 'ran', err: '' })
    // One small edit goes beside the command, in one request, and no pieces are cut.
    expect(lines()).toEqual([START])
    expect(calls[0]?.body['files']).toEqual([
      {
        path,
        content: bytes.toString('base64'),
        mode: 420,
        base: hashOf(expected.get(path)?.bytes ?? Buffer.alloc(0)),
        encoding: 'base64',
      },
    ])
  })

  it('replaces versions ocbox sent over SSH before, and shows nothing of it to the user', async () => {
    const expected = fixture300('ssh')
    const root = projectOf(expected)
    // As a run that sent the same 300 files over SSH would have left the record.
    const sent = new Map<string, SentFile>()
    for (const [path, want] of expected)
      sent.set(path, {
        hash: hashOf(want.bytes),
        executable: want.mode === 493,
        size: want.bytes.length,
        modified: 0,
      })
    const box = await openBox('ses_1', { root, environment })
    const record = new SentFiles(projectStateFolder(root, environment), root, box.id)
    record.save(sent, [])
    // The record says nothing changed since, though the box holds other versions of them all.
    let large = 0
    onService = (call) => {
      if (call.line !== LARGE) return undefined
      large += 1
      if (large === 1)
        return refuse(409, 'box_edited', {
          conflictPaths: [...expected.keys()],
          conflictVersions: [...expected].map(([path, want]) => ({
            path,
            base: hashOf(want.bytes),
          })),
        })
      return undefined
    }
    // Every file differs in this computer's record too, so all 300 go again.
    for (const [path, want] of expected)
      write(root, path, { bytes: Buffer.concat([want.bytes, Buffer.from('x')]), mode: want.mode })
    const ran = await runOn(root)
    expect(ran).toEqual({ result: { kind: 'finished', exitCode: 0 }, out: 'ran', err: '' })
    expect(lines()).toEqual([LARGE, LARGE, START])
    expect(largeCalls()[0]?.body).not.toHaveProperty('replace')
    expect(largeCalls()[1]?.body['replace']).toHaveLength(300)
    expect(largeCalls()[1]?.key).toBe(largeCalls()[0]?.key)
    expect(service.applied?.size).toBe(300)
  })

  it('refuses an edit somebody made in the box, naming its path', async () => {
    const expected = fixture300('mine')
    const root = projectOf(expected)
    const path = 'folder0/file-007.dat'
    const before = expected.get(path)?.bytes as Buffer
    // The box holds a version of this file that ocbox did not send.
    onService = (call) => {
      if (call.line !== LARGE) return undefined
      return refuse(409, 'box_edited', {
        conflictPaths: [path],
        conflictVersions: [{ path, base: hashOf(Buffer.from('edited in the box')) }],
      })
    }
    const ran = await runOn(root)
    expect(ran).toMatchObject({ result: { kind: 'refused', paths: [path] }, out: '', err: '' })
    expect(lines()).toEqual([LARGE])
    expect(service.applied).toBeUndefined()
    // A refused first push changed nothing, so nothing is recorded as sent and nothing is in doubt.
    const record = await recordFor(root)
    expect(record.files.size).toBe(0)
    expect(record.unclear).toEqual([])
    expect(before.length).toBeGreaterThan(0)
  })

  it('sends removals first, with their bases, before the pieces', async () => {
    const expected = fixture300('remove')
    const root = projectOf(expected)
    expect((await runOn(root)).result).toEqual({ kind: 'finished', exitCode: 0 })
    calls.length = 0
    // 201 files leave the project: one push holds 200, so they go in two pushes first.
    const gone = [...expected.keys()].slice(0, 201)
    for (const path of gone) rmSync(join(root, path))
    const ran = await runOn(root)
    expect(ran.result).toEqual({ kind: 'finished', exitCode: 0 })
    expect(lines()).toEqual([FILES, FILES, LARGE, START])
    const pushes = calls.filter(({ line }) => line === FILES)
    expect(pushes[0]?.body['files']).toEqual([])
    expect(pushes[1]?.body['files']).toEqual([])
    const sentBases = pushes.flatMap((call) => call.body['remove'] as readonly FileRemoval[])
    expect(sentBases).toHaveLength(201)
    const byPath = new Map(sentBases.map(({ path, base }) => [path, base]))
    for (const path of gone)
      expect(byPath.get(path), path).toBe(hashOf(expected.get(path)?.bytes ?? Buffer.alloc(0)))
    expect(service.applied?.size).toBe(99)
  })

  it.each([
    ['the pieces are not offered', PIECES, 409, 'api_source_large_unavailable'],
    ['a large push is not offered', LARGE, 409, 'api_source_large_unavailable'],
    ['the service does not know a large push', LARGE, 404, 'not_found'],
  ] as const)('goes over SSH when %s', async (_, route, status, reason) => {
    const expected = fixture300('elsewhere')
    const root = projectOf(expected)
    if (route === PIECES) uploadAll()
    onService = (call) => {
      if (call.line !== route) return undefined
      return refuse(status, reason)
    }
    await expect(runOn(root)).rejects.toThrow()
    // A 404 makes ocbox check whether this version is still supported; that is not the box's road.
    // Two groups are asked for side by side, so a second refused request may come in between.
    const asked = new Set(lines().filter((line) => line !== 'GET /v1/meta'))
    expect([...asked]).toEqual(route === PIECES ? [PIECES, SSH] : [LARGE, SSH])
  })

  it.each([
    ['a large project with few changes', 1],
    ['a project above the file limit', 2],
    ['a project above the byte limit', 3],
    ['a path the cutter refuses', 4],
  ] as const)('goes over SSH for %s', async (_, kind) => {
    const large = 2 * 1024 * 1024 + 1
    let changes: Changes
    if (kind === 1) {
      // More than 256 MiB, with changes under a tenth of it.
      changes = {
        write: [declaredFile('a.txt', large)],
        remove: [],
        whole: wholeOf([{ path: 'big.bin', size: PIECES_MAX_TOTAL_BYTES - 1 }]),
      }
    } else if (kind === 2) {
      changes = {
        write: [declaredFile('a.txt', large)],
        remove: [],
        whole: wholeOf(
          Array.from({ length: PIECES_MAX_FILES + 1 }, (_, at) => ({
            path: `f${at}.txt`,
            size: 1,
          })),
        ),
      }
    } else if (kind === 3) {
      // Changes above a tenth of it, so the byte limit is what refuses it.
      changes = {
        write: [declaredFile('a.txt', 2 * 1024 * 1024 * 1024)],
        remove: [],
        whole: wholeOf([{ path: 'big.bin', size: PIECES_MAX_TOTAL_BYTES + 1 }]),
      }
    } else {
      changes = {
        write: [declaredFile('a.txt', large)],
        remove: [],
        whole: wholeOf([
          { path: 'a.txt', size: 10 },
          { path: 'bad/../path', size: 10 },
        ]),
      }
    }
    await expect(runChanges(changes)).rejects.toThrow()
    expect(lines()).toEqual([SSH])
  })

  it('stops when the user stops it in the middle: no command runs', async () => {
    const expected = fixture300('stop')
    const root = projectOf(expected)
    uploadAll()
    const stop = new AbortController()
    onPut = () => {
      stop.abort()
      // Holds the upload back, as a slow store does; the stop ends it.
      return new Promise<boolean>(() => {})
    }
    await expect(runOn(root, { signal: stop.signal })).rejects.toThrow()
    expect(putCalls().length).toBeGreaterThan(0)
    expect(lines()).not.toContain(START)
    expect(largeCalls()).toHaveLength(0)
    expect(service.applied).toBeUndefined()
  })

  it('keeps the doubt of a push that got no answer for the next run', async () => {
    const expected = fixture300('doubt')
    const root = projectOf(expected)
    Object.assign(PATIENCE, { retryMs: 5, lostMs: 120 })
    // The first large push never says what became of it; the box may hold all of it.
    onService = (call) => (call.line === LARGE ? 'drop' : undefined)
    const failed = await runOn(root).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(TargetError)
    const afterFailed = await recordFor(root)
    expect(afterFailed.unclear).toHaveLength(1)
    const left = afterFailed.unclear[0]?.left ?? new Map()
    expect(left.size).toBe(300)
    for (const [path, want] of expected) expect(left.get(path), path).toBe(hashOf(want.bytes))

    // The box does hold those versions, so the next run is refused once and replaces them.
    let refused = 0
    onService = (call) => {
      if (call.line !== LARGE) return undefined
      if (call.body['replace'] !== undefined) return undefined
      refused += 1
      return refuse(409, 'box_edited', {
        conflictPaths: [...expected.keys()],
        conflictVersions: [...expected].map(([path, want]) => ({
          path,
          base: hashOf(want.bytes),
        })),
      })
    }
    calls.length = 0
    const ran = await runOn(root)
    expect(ran.result).toEqual({ kind: 'finished', exitCode: 0 })
    expect(refused).toBe(1)
    expect(lines()).toEqual([LARGE, LARGE, START])
    const replaced = largeCalls()[1]?.body['replace'] as readonly { path: string; base: string }[]
    expect(replaced).toHaveLength(300)
    for (const { path, base } of replaced)
      expect(base, path).toBe(hashOf(expected.get(path)?.bytes ?? Buffer.alloc(0)))
    expect((await recordFor(root)).unclear).toEqual([])
  })

  it('writes nothing on stderr when stderr is not a terminal', async () => {
    // Too large for one request, so that there is an upload to wait for.
    const expected = fixture300('quiet')
    expected.set('big.dat', { bytes: contentOf('big', 2_000_000), mode: 420 })
    const root = projectOf(expected)
    // Slow enough that the progress line would be due after two seconds.
    let held = false
    onPut = () => {
      if (held) return true
      held = true
      return new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 2_300))
    }
    const ran = await cli(['run', '--on', 'box:ses_1', 'echo', 'hi'], root)
    expect(ran.status).toBe(0)
    expect(ran.stdout).toBe('ran')
    // Only the note of what was sent, no progress line and no escape codes.
    expect(ran.stderr).toBe('ocbox: sent 301 files to box:ses_1\n')
  })
})
