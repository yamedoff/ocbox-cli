import { createCipheriv, createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Api } from '../../src/account/api.js'
import { closeConnections } from '../../src/account/http.js'
import { changesToSend } from '../../src/project/changes.js'
import { FileRecords } from '../../src/project/record.js'
import { scanProject } from '../../src/project/scan.js'
import { PATIENCE } from '../../src/targets/large-push.js'
import { sendWhole } from '../../src/targets/whole.js'
import { type Answer, type Call, type LocalService, startLocalService } from './local-service.js'

/**
 * Tries to make a push with a read record leave the box with other bytes than the project has:
 * many random rounds of edits, with pieces lost by the store, pushes stopped half way, pushes side
 * by side and records left damaged, old or locked. After each round one ordinary push has to leave
 * exactly the project in the box.
 */

const WINDOWS = process.platform === 'win32'
/** Projects tried in each test, eight rounds each; give more to look harder (12 take 30 s). */
const PROJECTS = Number(process.env['OCBOX_BREAK_PROJECTS'] ?? 3)
const patience = { ...PATIENCE }

let service: LocalService
let home: string
let root: string
let state: string
let onService: (call: Call) => Answer | undefined
let onPut: () => boolean

beforeEach(async () => {
  Object.assign(PATIENCE, { putBackoffMs: [1], retryMs: 1, fetchPauseMs: 1 })
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-rec-break-')))
  onService = () => undefined
  onPut = () => true
  service = await startLocalService({
    calls: [],
    answer: (call) => onService(call),
    put: () => onPut(),
  })
})
afterEach(() => {
  Object.assign(PATIENCE, patience)
  service.server.closeAllConnections()
  service.server.close()
  closeConnections()
  rmSync(home, { recursive: true, force: true })
})

const pause = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** The same numbers for the same seed, so a failing round can be run again. */
class Dice {
  #state: number
  constructor(seed: number) {
    this.#state = (seed * 2_654_435_761) >>> 0 || 1
  }
  /** A whole number from 0 up to, not including, `below`. */
  roll(below: number): number {
    this.#state = (this.#state ^ (this.#state << 13)) >>> 0
    this.#state = (this.#state ^ (this.#state >>> 17)) >>> 0
    this.#state = (this.#state ^ (this.#state << 5)) >>> 0
    return this.#state % below
  }
  pick<Item>(items: readonly Item[]): Item {
    return items[this.roll(items.length)] as Item
  }
  /** Bytes that do not pack (most files), or lines of text that do. */
  bytes(length: number): Buffer {
    const key = createHash('sha256')
      .update(String(this.roll(0xffff_ffff)))
      .digest()
    if (this.roll(4) === 0) return Buffer.alloc(length, `${key.toString('hex').slice(0, 9)}\n`)
    const cipher = createCipheriv('aes-256-ctr', key, Buffer.alloc(16))
    return cipher.update(Buffer.alloc(length))
  }
  size(): number {
    const kind = this.roll(12)
    if (kind === 0) return 0
    if (kind === 1) return 200_000 + this.roll(1_200_000)
    return 1 + this.roll(30_000)
  }
}

/** Every file of the project, by its path with `/`. */
function paths(folder = ''): string[] {
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? paths(`${folder}${entry.name}/`) : [`${folder}${entry.name}`],
  )
}

function put(path: string, bytes: Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), bytes)
}

/** A new project for one seed, always too large to travel inside one request. */
function startProject(dice: Dice, seed: number): void {
  root = join(home, `project${seed}`)
  state = join(home, `state${seed}`)
  mkdirSync(root)
  put('base/large.bin', dice.bytes(2_000_000))
  if (seed % 4 === 0) put('base/huge.bin', dice.bytes(9_000_000))
  const count = 20 + dice.roll(60)
  for (let at = 0; at < count; at += 1) put(`d${at % 5}/f${at}.dat`, dice.bytes(dice.size()))
  pause(50)
}

let added = 0
/** One edit of any kind a person, an editor or a tool makes, the sly ones included. */
function edit(dice: Dice): void {
  const all = paths()
  const path = dice.pick(all)
  const full = join(root, path)
  const before = lstatSync(full)
  switch (dice.roll(10)) {
    case 0:
      added += 1
      put(`d${dice.roll(7)}/new${added}.dat`, dice.bytes(dice.size()))
      break
    case 1:
      if (!path.startsWith('base/')) rmSync(full)
      return
    case 2: {
      added += 1
      renameSync(full, join(root, `moved${added}.dat`))
      break
    }
    case 3: {
      // Two files change names: every size and time is one the record has seen.
      const other = join(root, dice.pick(all))
      if (other === full) return
      renameSync(full, `${full}.swap`)
      renameSync(other, full)
      renameSync(`${full}.swap`, other)
      return
    }
    case 4:
      if (!WINDOWS) chmodSync(full, (before.mode & 0o100) === 0 ? 0o755 : 0o644)
      return
    case 5:
      // Other bytes of the same size, with the old time put back.
      writeFileSync(full, dice.bytes(before.size))
      utimesSync(full, before.atime, before.mtime)
      break
    case 6: {
      // As editors save: a new file put over the old one, its time put back too.
      writeFileSync(`${full}.tmp`, dice.bytes(before.size))
      utimesSync(`${full}.tmp`, before.atime, before.mtime)
      renameSync(`${full}.tmp`, full)
      break
    }
    case 7:
      writeFileSync(full, Buffer.concat([readFileSync(full), Buffer.from('more')]))
      break
    case 8:
      utimesSync(full, new Date(), new Date())
      break
    default:
      writeFileSync(full, dice.bytes(dice.size()))
      break
  }
}

function edits(dice: Dice): void {
  for (let left = dice.roll(5); left > 0; left -= 1) edit(dice)
  // Sometimes the push starts in the same moment as the last edit, sometimes after it.
  if (dice.roll(2) === 0) pause(25)
}

/** One push as `ocbox push` makes it, each time with the record as it is on disk. */
async function push(signal = new AbortController().signal, scanned?: () => void): Promise<void> {
  const records = new FileRecords(state, root)
  const scan = await scanProject(root, new Map(), { records })
  scanned?.()
  const { whole } = changesToSend(scan, new Map(), false, root)
  if (whole === undefined) throw new Error('no whole project')
  const api = new Api({
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: home,
    XDG_STATE_HOME: join(home, 'state'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'),
    OCBOX_API_URL: service.base,
    OCBOX_TOKEN: 't',
  })
  expect(await sendWhole({ api, box: 'ses_1', whole, signal })).toEqual({ kind: 'applied' })
}

/** The box holds exactly the project: the same paths, bytes and executable bits. */
function expectBoxIsProject(round: string): void {
  const applied = service.applied
  if (applied === undefined) throw new Error(`${round}: nothing was applied`)
  const all = paths()
  expect([...applied.keys()].toSorted(), round).toEqual(all.toSorted())
  const wrong = all.filter((path) => {
    const held = applied.get(path)
    const full = join(root, path)
    if (held === undefined || !held.bytes.equals(readFileSync(full))) return true
    return !WINDOWS && held.mode !== ((statSync(full).mode & 0o100) === 0 ? 0o644 : 0o755)
  })
  expect(wrong, round).toEqual([])
}

/** The store loses nothing, one piece, about half of them, or all. */
function lose(dice: Dice): void {
  const hashes = [...service.store.keys()]
  const how = dice.roll(4)
  if (how === 1 && hashes.length > 0) service.store.delete(dice.pick(hashes))
  if (how === 2) for (const hash of hashes) if (dice.roll(2) === 0) service.store.delete(hash)
  if (how === 3) service.store.clear()
}

const hasRecord = (): boolean => new FileRecords(state, root).files.size > 0

describe('a push with a read record leaves exactly the project in the box', () => {
  it('when the store lost pieces before the push or in the middle of it', async () => {
    let withRecord = 0
    let lostInTheMiddle = 0
    for (let seed = 1; seed <= PROJECTS; seed += 1) {
      const dice = new Dice(seed)
      startProject(dice, seed)
      await push()
      expectBoxIsProject(`seed ${seed}, first push`)
      for (let round = 1; round <= 8; round += 1) {
        edits(dice)
        lose(dice)
        // Once in this push, pieces go between the upload and the request that puts them in place.
        let armed = dice.roll(2) === 0
        onService = (call) => {
          if (armed && call.line.endsWith('/source/large')) {
            armed = false
            lostInTheMiddle += 1
            lose(dice)
          }
          return undefined
        }
        if (hasRecord()) withRecord += 1
        service.applied = undefined
        await push()
        expectBoxIsProject(`seed ${seed}, round ${round}`)
      }
      service.store.clear()
      rmSync(root, { recursive: true, force: true })
    }
    // The rounds are worth something only when most of them had a record to go wrong with.
    expect(withRecord).toBeGreaterThan(PROJECTS * 6)
    expect(lostInTheMiddle).toBeGreaterThan(PROJECTS)
  }, 180_000)

  it('after pushes stopped, failed, edited under or run side by side, and records left behind', async () => {
    const ended = { applied: 0, failed: 0 }
    const attempt = async (work: Promise<void>): Promise<void> => {
      await work.then(
        () => {
          ended.applied += 1
        },
        () => {
          ended.failed += 1
        },
      )
    }
    for (let seed = 101; seed <= 100 + PROJECTS; seed += 1) {
      const dice = new Dice(seed)
      startProject(dice, seed)
      await push()
      const record = join(state, 'read-record')
      const older = join(home, `older${seed}.json`)
      for (let round = 1; round <= 8; round += 1) {
        const name = `seed ${seed}, round ${round}`
        if (existsSync(record) && dice.roll(3) === 0) copyFileSync(record, older)
        edits(dice)
        if (dice.roll(2) === 0) lose(dice)

        // The bad push.
        const at = 1 + dice.roll(4)
        let calls = 0
        const stop = new AbortController()
        switch (dice.roll(5)) {
          case 0:
            onService = () => {
              calls += 1
              if (calls === at) stop.abort(new Error('stopped'))
              return undefined
            }
            await attempt(push(stop.signal))
            break
          case 1:
            onPut = () => false
            await attempt(push())
            break
          case 2:
            onService = () => {
              calls += 1
              if (calls === at) edit(dice)
              return calls === at + 1 ? 'drop' : undefined
            }
            await attempt(push())
            break
          case 3:
            await attempt(push(stop.signal, () => edits(dice)))
            break
          default:
            await Promise.all([
              attempt(push()),
              attempt(push(stop.signal, () => edit(dice))),
              attempt(push()),
            ])
        }
        onService = () => undefined
        onPut = () => true

        // What a run that was killed, or an older one that saved last, can leave behind.
        const left = dice.roll(7)
        if (left === 0 && existsSync(record)) {
          const text = readFileSync(record)
          writeFileSync(record, text.subarray(0, dice.roll(text.length)))
        }
        if (left === 4 && existsSync(record)) {
          const bytes = readFileSync(record)
          const at = dice.roll(bytes.length)
          bytes[at] = (bytes[at] as number) ^ (1 + dice.roll(7))
          writeFileSync(record, bytes)
        }
        if (left === 1 && existsSync(older)) copyFileSync(older, record)
        if (left === 2) writeFileSync(`${record}.${process.pid}`, '{ "version"')
        if (left === 3) writeFileSync(`${record}.lock`, '')

        service.applied = undefined
        await push()
        expectBoxIsProject(name)
        rmSync(`${record}.lock`, { recursive: true, force: true })
      }
      service.store.clear()
      rmSync(root, { recursive: true, force: true })
    }
    expect(ended.applied).toBeGreaterThan(PROJECTS)
    expect(ended.failed).toBeGreaterThan(0)
  }, 180_000)
})
