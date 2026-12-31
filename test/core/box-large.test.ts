import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeConnections } from '../../src/account/http.js'
import { type RunResult, runOnMachine } from '../../src/project/run.js'
import { hashOf, scanProject } from '../../src/project/scan.js'
import { projectStateFolder, SentFiles } from '../../src/project/sent.js'
import { openBox } from '../../src/targets/box.js'
import type { Changes, FileWrite, WholeProject } from '../../src/targets/contract.js'
import { PATIENCE } from '../../src/targets/large-push.js'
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

const serviceCalls = (): Call[] => calls.filter(({ line }) => !line.startsWith('PUT '))
const putCalls = (): Call[] => calls.filter(({ line }) => line.startsWith('PUT '))
const lines = (): string[] => serviceCalls().map(({ line }) => line)
const largeCalls = (): Call[] => calls.filter(({ line }) => line === LARGE)
const pieceCalls = (): Call[] => calls.filter(({ line }) => line === PIECES)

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

const declaredFiles = (count: number, size: number): FileWrite[] =>
  Array.from({ length: count }, (_, at) => declaredFile(`f${at}.txt`, size))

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
  it('sends 300 files in pieces on a first run, and runs the command after it', async () => {
    const expected = fixture300('first')
    const root = projectOf(expected, { '.env': 'SECRET=1\n' })
    const ran = await runOn(root)
    expect(ran).toEqual({ result: { kind: 'finished', exitCode: 0 }, out: 'ran', err: '' })
    expect(lines()).toEqual([PIECES, LARGE, START])
    expect(service.applied?.size).toBe(300)
    for (const [path, want] of expected) {
      expect(service.applied?.get(path)?.mode, path).toBe(want.mode)
      expect(service.applied?.get(path)?.bytes.equals(want.bytes), path).toBe(true)
    }
  })

  it('sends the whole project byte for byte, as the head and list describe it', async () => {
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
})
