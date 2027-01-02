import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Api } from '../../src/account/api.js'
import { closeConnections } from '../../src/account/http.js'
import { changesToSend } from '../../src/project/changes.js'
import { FileRecords } from '../../src/project/record.js'
import { scanProject } from '../../src/project/scan.js'
import { sendWhole } from '../../src/targets/whole.js'
import { type Answer, type Call, type LocalService, startLocalService } from './local-service.js'

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

/** Every project file opened by the scan or cut, by path. */
const opened = vi.hoisted(() => [] as string[])
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      opened.push(String(args[0]))
      return actual.readFile(...args)
    },
  }
})
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    createReadStream: (...args: Parameters<typeof actual.createReadStream>) => {
      opened.push(String(args[0]))
      return actual.createReadStream(...args)
    },
  }
})

let service: LocalService
let server: Server
let home: string
let root: string
let state: string
let calls: Call[]
let onService: (call: Call) => Answer | undefined
const environment = (): Record<string, string> => ({
  HOME: home,
  USERPROFILE: home,
  LOCALAPPDATA: home,
  XDG_STATE_HOME: join(home, 'state'),
  XDG_CONFIG_HOME: join(home, 'config'),
  XDG_CACHE_HOME: join(home, 'cache'),
  OCBOX_API_URL: service.base,
})

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-rec-push-')))
  root = join(home, 'project')
  state = join(home, 'state')
  mkdirSync(root)
  calls = []
  onService = () => undefined
  service = await startLocalService({
    calls,
    answer: (call) => onService(call),
  })
  server = service.server
})
afterEach(() => {
  server.closeAllConnections()
  server.close()
  closeConnections()
  rmSync(home, { recursive: true, force: true })
})

function contentOf(label: string, length: number): Buffer {
  const out = Buffer.alloc(length)
  for (let at = 0; at < length; at += 32)
    createHash('sha256').update(`${label}:${at}`).digest().copy(out, at)
  return out
}

/** Writes files and makes them old enough that their rows may be kept in the record. */
function projectOf(files: Record<string, Buffer | string>): void {
  for (const [path, bytes] of Object.entries(files)) {
    const target = join(root, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, bytes)
  }
  const past = new Date(Date.now() - 60_000)
  for (const path of Object.keys(files)) utimesSync(join(root, path), past, past)
  // Setting the times moved ctime to now; let it age past the 20 ms settle margin.
  pause(50)
}

const pause = (ms = 40): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** One whole-project push: scan with the record, cut with it, send to the local service. */
async function push(records: FileRecords, signal = new AbortController().signal): Promise<void> {
  const env = environment()
  const scan = await scanProject(root, new Map(), { records })
  const { whole } = changesToSend(scan, new Map(), false, root)
  if (whole === undefined) throw new Error('no whole project')
  const outcome = await sendWhole({
    api: new Api({ ...env, OCBOX_TOKEN: 't' }),
    box: 'ses_1',
    whole,
    signal,
  })
  expect(outcome).toEqual({ kind: 'applied' })
}

describe('a second push reads only what changed', () => {
  it('opens no file when nothing changed, and only changed bundle files otherwise', async () => {
    const files: Record<string, Buffer> = {}
    for (let at = 0; at < 600; at += 1) {
      files[`folder${at % 3}/f${String(at).padStart(3, '0')}.dat`] = contentOf(`f${at}`, 4_096)
    }
    projectOf(files)
    await push(new FileRecords(state, root))
    const saved = new FileRecords(state, root)
    expect(saved.files.size).toBe(600)
    expect(saved.pieces.length).toBeGreaterThan(0)

    // Nothing changed: the scan and the cut open no file at all.
    opened.length = 0
    await push(new FileRecords(state, root))
    expect(opened).toEqual([])

    // One changed file: only its bundle is read.
    opened.length = 0
    writeFileSync(join(root, 'folder0/f000.dat'), contentOf('changed', 4_096))
    utimesSync(
      join(root, 'folder0/f000.dat'),
      new Date(Date.now() - 60_000),
      new Date(Date.now() - 60_000),
    )
    await push(new FileRecords(state, root))
    expect(opened.length).toBeGreaterThan(0)
    expect(opened.every((path) => path.endsWith('.dat'))).toBe(true)
    // The pushed files unpack to the current project.
    expect(
      service.applied?.get('folder0/f000.dat')?.bytes.equals(contentOf('changed', 4_096)),
    ).toBe(true)
  })

  it('reads exactly the files of an unread piece when the service asks for it', async () => {
    // 12 boundary files, each its own bundle, so a clean piece can be asked for alone.
    const files: Record<string, Buffer> = {}
    const boundary = Array.from({ length: 12 }, (_, at) => {
      const bytes = Buffer.alloc(1_100_000)
      for (let offset = 0; offset < bytes.length; offset += 32)
        createHash('sha256').update(`b${at}:${offset}`).digest().copy(bytes, offset)
      return bytes
    })
    // Make each file's hash divisible by 512 so each closes its bundle.
    for (let at = 0; at < 12; at += 1) {
      const bytes = boundary[at] as Buffer
      let counter = 0
      for (;;) {
        createHash('sha256')
          .update(`c${at}:${counter}`)
          .digest()
          .copy(bytes, bytes.length - 8)
        if (parseInt(sha(bytes).slice(0, 8), 16) % 512 === 0) break
        counter += 1
      }
      files[`b${String(at).padStart(2, '0')}.bin`] = bytes
    }
    projectOf(files)
    await push(new FileRecords(state, root))
    const saved = new FileRecords(state, root)
    expect(saved.files.size).toBe(12)
    expect(saved.pieces.length).toBe(12)
    const asked = saved.pieces[3]?.hash as string

    // Change one file and ask the service for a different, unread piece once.
    writeFileSync(
      join(root, 'b00.bin'),
      Buffer.concat([files['b00.bin'] as Buffer, Buffer.from('!')]),
    )
    utimesSync(join(root, 'b00.bin'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    let askedOnce = false
    onService = (call) => {
      if (askedOnce || !call.line.endsWith('/source/large')) return undefined
      askedOnce = true
      return [202, { state: 'upload', missing: [asked] }]
    }
    opened.length = 0
    await push(new FileRecords(state, root))
    expect(askedOnce).toBe(true)
    // b00 is the changed file (opened by the scan and the cut's dirty bundle at b00/b01),
    // b01 is the bundle mate of b00, and b03 is the unread piece the service asked for again.
    const names = opened.map((path) => basename(path)).toSorted()
    expect([...new Set(names)]).toEqual(['b00.bin', 'b01.bin', 'b03.bin'])
    expect(service.applied?.get('b03.bin')?.bytes.equals(files['b03.bin'] as Buffer)).toBe(true)
    expect(service.applied?.get('b00.bin')?.bytes.length).toBe(1_100_001)
  })

  it('lets two pushes at once both finish, leaving a record that reads no file', async () => {
    const files: Record<string, Buffer> = {}
    for (let at = 0; at < 60; at += 1)
      files[`f${String(at).padStart(2, '0')}.dat`] = contentOf(`d${at}`, 2_000)
    projectOf(files)
    const first = push(new FileRecords(state, root))
    const second = push(new FileRecords(state, root))
    await Promise.all([first, second])
    // Both wrote the record, one after the other; reading it now opens no file.
    opened.length = 0
    const scan = await scanProject(root, new Map(), { records: new FileRecords(state, root) })
    expect(scan.files.size).toBe(60)
    expect(opened).toEqual([])
  })

  it('stops when a file changes between the scan and the cut, and reads everything the next time', async () => {
    const files: Record<string, Buffer> = {}
    for (let at = 0; at < 4; at += 1) files[`f${at}.dat`] = contentOf(`e${at}`, 800_000)
    projectOf(files)
    await push(new FileRecords(state, root))
    // f1 is edited, so the piece of all four is cut again; then f0 is edited after the scan.
    writeFileSync(join(root, 'f1.dat'), contentOf('dirty', 800_000))
    pause(50)
    const records = new FileRecords(state, root)
    const scan = await scanProject(root, new Map(), { records })
    const { whole } = changesToSend(scan, new Map(), false, root)
    if (whole === undefined) throw new Error('no whole project')
    const edited = contentOf('edited', 800_000)
    writeFileSync(join(root, 'f0.dat'), edited)
    pause(50)
    await expect(
      sendWhole({
        api: new Api({ ...environment(), OCBOX_TOKEN: 't' }),
        box: 'ses_1',
        whole,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('file changed while being read: f0.dat. Run it again.')
    expect(new FileRecords(state, root).files.size).toBe(0)
    opened.length = 0
    await push(new FileRecords(state, root))
    expect(opened.length).toBe(4)
    expect(service.applied?.get('f0.dat')?.bytes.equals(edited)).toBe(true)
    opened.length = 0
    await push(new FileRecords(state, root))
    expect(opened).toEqual([])
  })

  it('sends everything again when the service has none of it any more', async () => {
    const files: Record<string, Buffer> = {
      'big.bin': contentOf('big', 20_000_000),
      'small.txt': Buffer.from('small'),
    }
    for (let at = 0; at < 30; at += 1) files[`f${at}.dat`] = contentOf(`h${at}`, 100_000)
    projectOf(files)
    await push(new FileRecords(state, root))
    service.store.clear()
    const before = service.applied
    await push(new FileRecords(state, root))
    expect(service.applied === before).toBe(false)
    for (const [path, bytes] of Object.entries(files))
      expect(service.applied?.get(path)?.bytes.equals(bytes), path).toBe(true)
  })

  it('brings a small project inside the request again for another box', async () => {
    const files: Record<string, Buffer> = {}
    for (let at = 0; at < 20; at += 1) files[`f${at}.dat`] = contentOf(`s${at}`, 1_000)
    projectOf(files)
    await push(new FileRecords(state, root))
    service.store.clear()
    calls.length = 0
    await push(new FileRecords(state, root))
    expect(calls.map(({ line }) => line.slice(line.lastIndexOf('/')))).toEqual(['/large'])
    expect(service.applied?.size).toBe(20)
  })

  it('fails once at most when the record is wrong in a way no check can see', async () => {
    const files: Record<string, Buffer> = {}
    for (let at = 0; at < 20; at += 1) files[`f${at}.dat`] = contentOf(`w${at}`, 100_000)
    projectOf(files)
    await push(new FileRecords(state, root))
    const path = join(state, 'read-record')
    const text = readFileSync(path, 'utf8')
    const saved = JSON.parse(text.slice(text.indexOf('\n') + 1)) as { pieces: unknown[][] }
    ;(saved.pieces[0] as unknown[])[0] = 'a'.repeat(64)
    const wrong = JSON.stringify(saved)
    writeFileSync(path, `${sha(Buffer.from(wrong))}\n${wrong}`)
    await expect(push(new FileRecords(state, root))).rejects.toThrow('Run it again.')
    await push(new FileRecords(state, root))
    for (const [name, bytes] of Object.entries(files))
      expect(service.applied?.get(name)?.bytes.equals(bytes), name).toBe(true)
  })

  it('keeps the record when a second push finds a damaged one: reads all, never an error', async () => {
    const files: Record<string, Buffer> = {}
    for (let at = 0; at < 20; at += 1) files[`f${at}.dat`] = contentOf(`g${at}`, 100_000)
    projectOf(files)
    await push(new FileRecords(state, root))
    writeFileSync(join(state, 'read-record'), '{ broken')
    opened.length = 0
    await push(new FileRecords(state, root))
    expect(opened.length).toBe(20)
    // The push rewrote a good record, so the next one reads nothing.
    opened.length = 0
    await push(new FileRecords(state, root))
    expect(opened).toEqual([])
  })
})
