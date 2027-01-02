import { createHash } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { versions } from 'node:process'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { changesToSend } from '../../src/project/changes.js'
import {
  EMPTY_SHA256,
  FileRecords,
  isCoarse,
  isSettled,
  nowNs,
  RECORD_MAX_BYTES,
  RECORD_VERSION,
  stampOf,
  trustRow,
} from '../../src/project/record.js'
import { scanProject } from '../../src/project/scan.js'
import {
  cutPieces,
  PIECE_RAW_BYTES,
  PIECES_EXEC_MODE,
  type PiecesCutEvent,
  type PiecesCutOptions,
  type PiecesListFile,
  type PiecesPiece,
  type PiecesRecallFile,
  type PiecesSource,
} from '../../src/targets/pieces.js'

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
const stream = (bytes: Buffer): NodeJS.ReadableStream => Readable.from([bytes])

/** Static in-memory sources with an open counter, for the cutter's record tests. */
interface MemFile {
  path: string
  bytes: Buffer
  mode: number
  sha256?: string
}
function sourcesOf(files: readonly MemFile[], opened: string[] = []): PiecesSource[] {
  return files.map((file) => ({
    path: file.path,
    size: file.bytes.length,
    mode: file.mode,
    ...(file.sha256 === undefined ? {} : { sha256: file.sha256 }),
    open: () => {
      opened.push(file.path)
      return stream(file.bytes)
    },
  }))
}

interface CutResult {
  events: PiecesCutEvent[]
  entries: PiecesListFile[]
  pieces: PiecesPiece[]
  head: unknown
}

/** Runs cutPieces and keeps every event, so two cuts can be compared byte for byte. */
async function runCut(sources: PiecesSource[], options: PiecesCutOptions = {}): Promise<CutResult> {
  const result: CutResult = { events: [], entries: [], pieces: [], head: undefined }
  for await (const event of cutPieces(sources, {
    ...options,
    onCut: (entries, pieces) => {
      result.entries = entries.map((entry) => ({
        ...entry,
        parts: entry.parts.map(([a, b, c]) => [a, b, c]),
      }))
      result.pieces = pieces.map((piece) => ({ ...piece }))
    },
  })) {
    if (event.kind === 'head') result.head = event.head
    else if (event.bytes !== undefined) {
      result.events.push({ ...event, bytes: Buffer.from(event.bytes) })
    } else result.events.push(event)
  }
  return result
}

/** Whether the record-cut events carry exactly what the full cut carries, byte for byte. */
function sameCut(recorded: readonly PiecesCutEvent[], full: readonly PiecesCutEvent[]): void {
  expect(recorded.length).toBe(full.length)
  for (let at = 0; at < full.length; at += 1) {
    const left = recorded[at] as PiecesCutEvent
    const right = full[at] as PiecesCutEvent
    if (left.kind === 'head' || right.kind === 'head') {
      expect(left).toEqual(right)
      continue
    }
    expect(
      { hash: left.hash, stored: left.stored, raw: left.raw, how: left.how, role: left.role },
      `event ${at}`,
    ).toEqual({
      hash: right.hash,
      stored: right.stored,
      raw: right.raw,
      how: right.how,
      role: right.role,
    })
    if (left.bytes !== undefined) expect(sha(left.bytes)).toBe(right.hash)
  }
}

/** A recall built from a finished full cut's list entries and content pieces. */
function recallOf(cut: CutResult): {
  pieces: PiecesPiece[]
  files: Map<string, PiecesRecallFile>
} {
  const files = new Map<string, PiecesRecallFile>()
  for (const entry of cut.entries) {
    files.set(entry.path, {
      parts: entry.parts.map(([a, b, c]) => [a, b, c]),
      sha256: entry.sha256,
      executable: entry.mode === PIECES_EXEC_MODE,
    })
  }
  return { pieces: cut.pieces, files }
}

/** Deterministic pseudo-random generator for the fuzz harness. */
function randomOf(seed: number): () => number {
  let state = seed >>> 0 || 1
  return () => {
    state ^= state << 13
    state >>>= 0
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    return state / 0x1_0000_0000
  }
}

function bytesFrom(next: () => number, length: number, tag: string): Buffer {
  // Deterministic content: repeated sha256 blocks seeded by tag and index, so it does not
  // compress well and every file differs.
  const out = Buffer.alloc(length)
  let h = Buffer.from(`${tag}:${length}`)
  for (let at = 0; at < length; at += 32) {
    h = createHash('sha256').update(h).update(String(next())).digest()
    h.copy(out, at, 0, Math.min(32, length - at))
  }
  return out
}

const boundaryCache = new Map<string, Buffer>()
/** A file whose sha256 first four bytes are divisible by 512: it closes a bundle once >= 1 MiB. */
function boundaryBytes(tag: string, length: number): Buffer {
  const cached = boundaryCache.get(`${tag}:${length}`)
  if (cached !== undefined) return Buffer.from(cached)
  const bytes = Buffer.alloc(length)
  const block = createHash('sha256').update(tag).digest()
  for (let at = 0; at < length; at += block.length) block.copy(bytes, at)
  let counter = 0
  for (;;) {
    // Vary the last 8 bytes with the counter so each try hashes fresh content.
    const tail = createHash('sha256').update(String(counter)).digest()
    tail.copy(bytes, length - 8)
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (parseInt(digest.slice(0, 8), 16) % 512 === 0) {
      boundaryCache.set(`${tag}:${length}`, Buffer.from(bytes))
      return bytes
    }
    counter += 1
  }
}

interface RandomEdit {
  kind: 'write' | 'replace' | 'add' | 'remove' | 'rename' | 'chmod' | 'mtime'
  path: string
  to?: string
  newBytes?: Buffer
}

function applyEdits(files: readonly MemFile[], edits: readonly RandomEdit[]): MemFile[] {
  const next = files.map((file) => ({ ...file }))
  for (const edit of edits) {
    const at = next.findIndex((file) => file.path === edit.path)
    switch (edit.kind) {
      case 'write': {
        const file = next[at]
        if (file !== undefined && edit.newBytes !== undefined) file.bytes = edit.newBytes
        break
      }
      case 'replace': {
        const file = next[at]
        if (file !== undefined && edit.newBytes !== undefined)
          next[at] = { ...file, bytes: edit.newBytes }
        break
      }
      case 'add':
        if (at === -1 && edit.newBytes !== undefined)
          next.push({ path: edit.path, bytes: edit.newBytes, mode: 420 })
        break
      case 'remove':
        if (at !== -1) next.splice(at, 1)
        break
      case 'rename':
        if (at !== -1 && edit.to !== undefined) (next[at] as MemFile).path = edit.to
        break
      case 'chmod': {
        const file = next[at]
        if (file !== undefined) file.mode = file.mode === 420 ? 493 : 420
        break
      }
      case 'mtime':
        break
    }
  }
  return next
}

/** A record's text as it is saved: a checksum on the first line, so only its content is wrong. */
const summed = (text: string): string => `${sha(Buffer.from(text))}\n${text}`

const pause = (ms = 40): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function withSha(files: readonly MemFile[]): MemFile[] {
  return files.map((file) => ({ ...file, sha256: sha(file.bytes) }))
}

describe('the record cut gives the same cut as a full cut', () => {
  it('matches for 60 random projects with random edits', async () => {
    const next = randomOf(0x5eed_1234)
    for (let project = 0; project < 60; project += 1) {
      const count = 1 + Math.floor(next() * 12)
      const files: MemFile[] = []
      for (let at = 0; at < count; at += 1) {
        const roll = next()
        const size =
          roll < 0.1
            ? 0
            : roll < 0.18
              ? 1_100_000 + Math.floor(next() * 10_000)
              : Math.floor(next() * 40_000)
        files.push({
          path: `d${at % 3}/f${String(at).padStart(2, '0')}.bin`,
          bytes: bytesFrom(next, size, `p${project}:${at}`),
          mode: next() < 0.2 ? 493 : 420,
        })
      }
      if (project % 10 === 0) {
        // Bundles that end exactly at a boundary, and a change of the first file.
        files.push({
          path: '0-boundary.bin',
          bytes: boundaryBytes(`b${project % 3}`, 1_048_576 + (project % 3) * 100_000),
          mode: 420,
        })
      }
      if (project % 40 === 0) {
        // A file above 8 MiB, cut alone in 8 MiB steps.
        files.push({
          path: 'zz/big.bin',
          bytes: bytesFrom(next, PIECE_RAW_BYTES + 1 + (project % 5_000), `big${project}`),
          mode: 420,
        })
      }
      if (project % 67 === 0) {
        files.push({
          path: 'zz/exact8.bin',
          bytes: bytesFrom(randomOf(project), PIECE_RAW_BYTES, `exact${project}`),
          mode: 420,
        })
      }
      const first = await runCut(sourcesOf(withSha(files)))
      const recall = recallOf(first)
      const editCount = 1 + Math.floor(next() * 3)
      const edits: RandomEdit[] = []
      for (let at = 0; at < editCount; at += 1) {
        const target = files[Math.floor(next() * files.length)]
        if (target === undefined) continue
        const roll = next()
        if (roll < 0.25) {
          edits.push({
            kind: 'write',
            path: target.path,
            newBytes: bytesFrom(next, target.bytes.length, `w${project}:${at}`),
          })
        } else if (roll < 0.35) {
          edits.push({
            kind: 'replace',
            path: target.path,
            newBytes: bytesFrom(next, 1 + Math.floor(next() * 1000), `r${project}:${at}`),
          })
        } else if (roll < 0.47) {
          edits.push({
            kind: 'add',
            path: `new/n${project}-${at}.txt`,
            newBytes: bytesFrom(next, Math.floor(next() * 50_000), `a${project}:${at}`),
          })
        } else if (roll < 0.57) {
          edits.push({ kind: 'remove', path: target.path })
        } else if (roll < 0.66) {
          edits.push({ kind: 'rename', path: target.path, to: `moved/m${at}-${target.path}` })
        } else if (roll < 0.78) {
          edits.push({ kind: 'chmod', path: target.path })
        } else {
          edits.push({ kind: 'mtime', path: target.path })
        }
      }
      if (project % 5 === 0) {
        // Change the first file in byte order, whatever was picked above.
        const firstPath = [...files].sort((a, b) =>
          a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
        )[0]
        if (firstPath !== undefined)
          edits.push({
            kind: 'write',
            path: firstPath.path,
            newBytes: bytesFrom(next, firstPath.bytes.length, `first${project}`),
          })
      }
      const edited = applyEdits(files, edits)
      const editedSha = withSha(edited)
      const full = await runCut(sourcesOf(editedSha))
      const opened: string[] = []
      const recorded = await runCut(sourcesOf(editedSha, opened), { recall })
      sameCut(recorded.events, full.events)
      expect(recorded.head, `project ${project}`).toEqual(full.head)
      expect(recorded.entries, `project ${project}`).toEqual(full.entries)
      expect(recorded.pieces, `project ${project}`).toEqual(full.pieces)
    }
  })

  it('opens only the files of the changed bundle on a recorded cut', async () => {
    const many: MemFile[] = []
    for (let bundle = 0; bundle < 5; bundle += 1) {
      many.push({
        path: `b${bundle}/boundary.bin`,
        bytes: boundaryBytes(`mb${bundle}`, 1_200_000),
        mode: 420,
      })
      for (let at = 0; at < 4; at += 1)
        many.push({
          path: `b${bundle}/f${at}.txt`,
          bytes: Buffer.from(`bundle ${bundle} file ${at}`),
          mode: 420,
        })
    }
    const manyFirst = await runCut(sourcesOf(withSha(many)))
    expect(manyFirst.pieces.length).toBeGreaterThan(3)
    const manyRecall = recallOf(manyFirst)
    const manyEdited = many.map((file) =>
      file.path === 'b0/f1.txt' ? { ...file, bytes: Buffer.from('changed') } : file,
    )
    const manyOpened: string[] = []
    const manyRecorded = await runCut(sourcesOf(withSha(manyEdited), manyOpened), {
      recall: manyRecall,
    })
    const manyFull = await runCut(sourcesOf(withSha(manyEdited)))
    sameCut(manyRecorded.events, manyFull.events)
    // The bundle of b0's small files ends at b1's boundary file, so both are in the dirty one.
    expect(manyOpened.toSorted()).toEqual([
      'b0/f0.txt',
      'b0/f1.txt',
      'b0/f2.txt',
      'b0/f3.txt',
      'b1/boundary.bin',
    ])
  })

  it('reads exact files when the service asks for an unread piece and checks its hash', async () => {
    const files: MemFile[] = []
    for (let bundle = 0; bundle < 4; bundle += 1) {
      files.push({
        path: `b${bundle}/boundary.bin`,
        bytes: boundaryBytes(`ob${bundle}`, 1_100_000),
        mode: 420,
      })
      for (let at = 0; at < 3; at += 1)
        files.push({
          path: `b${bundle}/f${at}.txt`,
          bytes: Buffer.from(`bundle ${bundle} file ${at} ${'z'.repeat(50)}`),
          mode: 420,
        })
    }
    files.push({
      path: 'big.bin',
      bytes: bytesFrom(randomOf(7), PIECE_RAW_BYTES * 2 + 100, 'big'),
      mode: 420,
    })
    const first = await runCut(sourcesOf(withSha(files)))
    const recall = recallOf(first)
    const target = first.pieces[1] as PiecesPiece
    const opened: string[] = []
    const got: PiecesCutEvent[] = []
    for await (const event of cutPieces(sourcesOf(withSha(files), opened), {
      recall,
      only: new Set([target.hash]),
    })) {
      got.push(event)
    }
    expect(got).toHaveLength(1)
    const piece = got[0] as Extract<PiecesCutEvent, { kind: 'piece' }>
    expect(piece.kind).toBe('piece')
    expect(piece.hash).toBe(target.hash)
    expect(sha(piece.bytes as Buffer)).toBe(target.hash)
    expect(opened.length).toBeGreaterThan(0)
    expect(opened).not.toContain('big.bin')
    // Only the bundle holding piece 1: b0's small files and b1's boundary file.
    expect(opened.toSorted()).toEqual(['b0/f0.txt', 'b0/f1.txt', 'b0/f2.txt', 'b1/boundary.bin'])
    // A final partial piece of the big file reads just that range of it.
    const bigPiece = first.pieces.at(-1) as PiecesPiece
    expect(bigPiece.raw).toBeLessThan(PIECE_RAW_BYTES)
    const bigOpened: string[] = []
    const bigGot: PiecesCutEvent[] = []
    for await (const event of cutPieces(sourcesOf(withSha(files), bigOpened), {
      recall,
      only: new Set([bigPiece.hash]),
    })) {
      bigGot.push(event)
    }
    expect(bigOpened).toEqual(['big.bin'])
    expect(bigGot).toHaveLength(1)
    expect((bigGot[0] as Extract<PiecesCutEvent, { kind: 'piece' }>).hash).toBe(bigPiece.hash)
  })

  it('reads only the steps of a big file the service asks for, each run of them in one go', async () => {
    const big = bytesFrom(randomOf(11), PIECE_RAW_BYTES * 3 + 100, 'steps')
    const files = withSha([{ path: 'big.bin', bytes: big, mode: 420 }])
    const first = await runCut(sourcesOf(files))
    expect(first.pieces).toHaveLength(4)
    const recall = recallOf(first)
    const starts: number[] = []
    const sources = sourcesOf(files).map((source) => ({
      ...source,
      openFrom: (start: number) => {
        starts.push(start)
        // In chunks that do not line up with the steps.
        const chunks: Buffer[] = []
        for (let at = start; at < big.length; at += 1_000_003)
          chunks.push(big.subarray(at, at + 1_000_003))
        return Readable.from(chunks)
      },
    }))
    const ask = async (...wanted: number[]): Promise<number[]> => {
      starts.length = 0
      const only = new Set(wanted.map((at) => first.pieces[at]?.hash as string))
      const got: number[] = []
      for await (const event of cutPieces(sources, { recall, only })) {
        if (event.kind !== 'piece') throw new Error('a head came')
        expect(sha(event.bytes as Buffer)).toBe(event.hash)
        got.push(first.pieces.findIndex(({ hash }) => hash === event.hash))
      }
      return got
    }
    expect(await ask(0, 1, 2, 3)).toEqual([0, 1, 2, 3])
    expect(starts).toEqual([0])
    expect(await ask(1, 3)).toEqual([1, 3])
    expect(starts).toEqual([PIECE_RAW_BYTES, PIECE_RAW_BYTES * 3])
    // Without a way to open it in the middle it is read from its start.
    const plain: PiecesCutEvent[] = []
    for await (const event of cutPieces(sourcesOf(files), {
      recall,
      only: new Set([first.pieces[2]?.hash as string]),
    }))
      plain.push(event)
    expect(plain.map((event) => event.kind === 'piece' && event.hash)).toEqual([
      first.pieces[2]?.hash,
    ])
  })

  it('gives a piece of the list when it is asked for, with a record and without one', async () => {
    const files = withSha([{ path: 'a.txt', bytes: Buffer.from('one'), mode: 420 }])
    const first = await runCut(sourcesOf(files))
    const list = (first.head as { list: PiecesPiece[] }).list[0]?.hash as string
    for (const options of [{}, { recall: recallOf(first) }]) {
      const got: PiecesCutEvent[] = []
      for await (const event of cutPieces(sourcesOf(files), { ...options, only: new Set([list]) }))
        got.push(event)
      expect(got.map((event) => event.kind === 'piece' && event.hash)).toEqual([list])
    }
  })

  it('stops, naming the file, when a requested piece is not what the record says', async () => {
    const files: MemFile[] = Array.from({ length: 4 }, (_, at) => ({
      path: `f${at}.txt`,
      bytes: Buffer.from(`file ${at} ${'q'.repeat(40)}`),
      mode: 420,
    }))
    const big = bytesFrom(randomOf(3), PIECE_RAW_BYTES + 100, 'changed')
    files.push({ path: 'g.bin', bytes: big, mode: 420 })
    const first = await runCut(sourcesOf(withSha(files)))
    // Both files hold other bytes of the same length by now, under the hash of the old ones.
    const other = (bytes: Buffer): Buffer => Buffer.from(bytes.map((byte) => byte ^ 1))
    const lying = withSha(files).map((file) =>
      file.path === 'f0.txt' || file.path === 'g.bin'
        ? { ...file, bytes: other(file.bytes) }
        : file,
    )
    const ask = async (at: number): Promise<void> => {
      const only = new Set([first.pieces[at]?.hash as string])
      for await (const event of cutPieces(sourcesOf(lying), { recall: recallOf(first), only }))
        void event
    }
    await expect(ask(0)).rejects.toThrow('file changed while being read: f0.txt')
    await expect(ask(1)).rejects.toThrow('file changed while being read: g.bin')
  })
})

describe('the file record', () => {
  let base: string
  let root: string
  let state: string
  const write = (path: string, bytes: Buffer | string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), bytes)
  }
  const old = (path: string, seconds = 60): void => {
    const past = new Date(Date.now() - seconds * 1000)
    utimesSync(join(root, path), past, past)
  }
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ocbox-record-')))
    root = join(base, 'project')
    state = join(base, 'state')
    mkdirSync(root)
  })
  afterEach(() => rmSync(base, { recursive: true, force: true }))

  it('keeps the record under the project state folder with private mode', () => {
    write('a.txt', 'one')
    old('a.txt')
    const records = new FileRecords(state, root)
    expect(records.files.size).toBe(0)
    records.rememberScan(
      new Map([
        [
          'a.txt',
          {
            stamp: stampOf(lstatSync(join(root, 'a.txt'), { bigint: true })),
            sha256: sha(Buffer.from('one')),
            executable: false,
            parts: [],
          },
        ],
      ]),
      ['a.txt'],
    )
    const path = join(state, 'read-record')
    // Windows has no such bits.
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(statSync(state).mode & 0o777).toBe(0o700)
    }
    const again = new FileRecords(state, root)
    expect(again.files.get('a.txt')?.sha256).toBe(sha(Buffer.from('one')))
  })

  it('trusts a row only when every stamp is equal', () => {
    const stamp = {
      size: 3n,
      mode: 33_188,
      mtimeNs: 1_700_000_000_000_000_123n,
      ctimeNs: 1_700_000_000_000_000_456n,
      ino: 99n,
    }
    expect(trustRow(stamp, { ...stamp })).toBe(true)
    expect(trustRow(stamp, { ...stamp, size: 4n })).toBe(false)
    expect(trustRow(stamp, { ...stamp, mode: 33_252 })).toBe(false)
    expect(trustRow(stamp, { ...stamp, mtimeNs: stamp.mtimeNs + 1n })).toBe(false)
    expect(trustRow(stamp, { ...stamp, ctimeNs: stamp.ctimeNs + 1n })).toBe(false)
    expect(trustRow(stamp, { ...stamp, ino: 100n })).toBe(false)
    // Windows: a coarse clock, a zero change time or a zero file id is not trusted.
    expect(trustRow(stamp, { ...stamp }, true)).toBe(true)
    const coarse = {
      ...stamp,
      mtimeNs: 1_700_000_000_000_000_000n,
      ctimeNs: 1_700_000_000_000_000_000n,
    }
    expect(isCoarse(coarse)).toBe(true)
    expect(trustRow(coarse, { ...coarse }, true)).toBe(false)
    expect(trustRow({ ...stamp, ctimeNs: 0n }, { ...stamp, ctimeNs: 0n }, true)).toBe(false)
    expect(trustRow({ ...stamp, ino: 0n }, { ...stamp, ino: 0n }, true)).toBe(false)
  })

  it('writes a row only when both times are settled (20 ms, or 2 s on a coarse clock)', () => {
    const fine = {
      size: 1n,
      mode: 33_188,
      mtimeNs: 1_700_000_000_000_000_123n,
      ctimeNs: 1_700_000_000_000_000_456n,
      ino: 1n,
    }
    const moment = fine.ctimeNs + 20_000_000n
    expect(isSettled(fine, moment)).toBe(true)
    expect(isSettled(fine, moment - 1n)).toBe(false)
    expect(isSettled({ ...fine, mtimeNs: moment - 1n }, moment)).toBe(false)
    const coarse = {
      ...fine,
      mtimeNs: 1_700_000_000_000_000_000n,
      ctimeNs: 1_700_000_000_000_000_000n,
    }
    expect(isSettled(coarse, coarse.mtimeNs + 2_000_000_000n)).toBe(true)
    expect(isSettled(coarse, coarse.mtimeNs + 1_999_999_999n)).toBe(false)
  })

  it('does not trust an edit that puts mtime back, and hashes the file again', async () => {
    write('a.txt', 'one')
    write('b.txt', 'two')
    pause()
    const records = new FileRecords(state, root)
    const first = await scanProject(root, new Map(), { records })
    const cutEvents: PiecesCutEvent[] = []
    for await (const event of changesToSend(first, new Map(), false, root).whole?.cut?.({}) ?? [])
      cutEvents.push(event)
    expect(cutEvents.some((event) => event.kind === 'head')).toBe(true)
    expect(new FileRecords(state, root).files.size).toBe(2)
    // A fresh scan with the record reads neither file: the hashes come from the record.
    const again = await scanProject(root, new Map(), { records: new FileRecords(state, root) })
    expect(again.files.get('a.txt')?.hash).toBe(sha(Buffer.from('one')))
    expect(again.files.get('b.txt')?.hash).toBe(sha(Buffer.from('two')))
    // Edit a.txt in place and put its mtime back exactly: ctime moves, so it is read again.
    const before = statSync(join(root, 'a.txt'))
    writeFileSync(join(root, 'a.txt'), 'ONE')
    utimesSync(join(root, 'a.txt'), before.atime, before.mtime)
    const after = new FileRecords(state, root)
    const second = await scanProject(root, new Map(), { records: after })
    expect(second.files.get('a.txt')?.hash).toBe(sha(Buffer.from('ONE')))
    expect(second.files.get('b.txt')?.hash).toBe(sha(Buffer.from('two')))
  })

  it('ignores a missing, damaged, empty, old-version or oversized record without an error', async () => {
    write('a.txt', 'one')
    old('a.txt')
    mkdirSync(state, { recursive: true })
    const path = join(state, 'read-record')
    const { zlib } = versions
    const damaged = [
      '',
      '{',
      'null',
      '[]',
      '"text"',
      JSON.stringify({ version: RECORD_VERSION + 1, zlib, root, files: {}, pieces: [] }),
      JSON.stringify({ version: RECORD_VERSION, zlib, root: '/other', files: {}, pieces: [] }),
      JSON.stringify({ version: RECORD_VERSION, zlib, root, pieces: [[1, 2]], files: {} }),
      JSON.stringify({
        version: RECORD_VERSION,
        zlib,
        root,
        pieces: [],
        files: { 'a.txt': [1, 33_188, '0', '0', '0', 'a'.repeat(64), 0, [[0, 0, 0]]] },
      }),
    ]
    for (const text of [...damaged, ...damaged.map(summed)]) {
      writeFileSync(path, text)
      const records = new FileRecords(state, root)
      expect(records.files.size, text.slice(0, 20)).toBe(0)
      const scan = await scanProject(root, new Map(), { records })
      expect(scan.files.get('a.txt')?.hash).toBe(sha(Buffer.from('one')))
    }
    // Oversized: a file above the limit is not read at all.
    writeFileSync(path, Buffer.alloc(RECORD_MAX_BYTES + 1, 0x20))
    expect(new FileRecords(state, root).files.size).toBe(0)
    rmSync(path, { force: true })
    // Not writable: saving fails silently, scanning still works.
    write('b.txt', 'two')
    old('b.txt')
    chmodSync(state, 0o500)
    try {
      const records = new FileRecords(state, root)
      const scan = await scanProject(root, new Map(), { records })
      expect(scan.files.get('b.txt')?.hash).toBe(sha(Buffer.from('two')))
      expect(() => records.rememberScan(scan.rows ?? new Map(), scan.files.keys())).not.toThrow()
    } finally {
      chmodSync(state, 0o700)
    }
  })

  it('uses a record while another run has the lock, and leaves the saving to that run', async () => {
    write('a.txt', 'one')
    pause()
    const save = async (): Promise<void> => {
      const records = new FileRecords(state, root)
      const scan = await scanProject(root, new Map(), { records })
      records.rememberScan(scan.rows ?? new Map(), scan.files.keys())
    }
    await save()
    const lock = join(state, 'read-record.lock')
    writeFileSync(lock, '')
    expect(new FileRecords(state, root).files.size).toBe(1)
    write('b.txt', 'two')
    pause()
    await save()
    expect([...new FileRecords(state, root).files.keys()]).toEqual(['a.txt'])
    rmSync(lock)
    await save()
    expect([...new FileRecords(state, root).files.keys()]).toEqual(['a.txt', 'b.txt'])
  })

  it('does not use a record in which one character changed', async () => {
    write('a.txt', 'one')
    pause()
    const records = new FileRecords(state, root)
    const scan = await scanProject(root, new Map(), { records })
    records.rememberScan(scan.rows ?? new Map(), scan.files.keys())
    const path = join(state, 'read-record')
    const good = readFileSync(path, 'utf8')
    expect(new FileRecords(state, root).files.size).toBe(1)
    // Every digit in turn: of a hash, a time, a size, the executable bit, and the checksum itself.
    for (let at = 0; at < good.length; at += 1) {
      const digit = good[at] as string
      if (!/\d/u.test(digit)) continue
      writeFileSync(path, good.slice(0, at) + (digit === '1' ? '0' : '1') + good.slice(at + 1))
      expect(new FileRecords(state, root).files.size, `character ${at}`).toBe(0)
    }
  })

  it('does not use a record whose pieces another zlib packed', async () => {
    write('a.txt', 'one')
    pause()
    const records = new FileRecords(state, root)
    const scan = await scanProject(root, new Map(), { records })
    records.rememberScan(scan.rows ?? new Map(), scan.files.keys())
    expect(new FileRecords(state, root).files.size).toBe(1)
    const path = join(state, 'read-record')
    const text = readFileSync(path, 'utf8')
    const saved = JSON.parse(text.slice(text.indexOf('\n') + 1)) as Record<string, unknown>
    writeFileSync(path, summed(JSON.stringify(saved)))
    expect(new FileRecords(state, root).files.size).toBe(1)
    writeFileSync(path, summed(JSON.stringify({ ...saved, zlib: 'another' })))
    expect(new FileRecords(state, root).files.size).toBe(0)
  })

  it('streams only the changed file on the second push of a project with a kept record', async () => {
    const count = 12
    for (let at = 0; at < count; at += 1) {
      write(`f${String(at).padStart(2, '0')}.bin`, boundaryBytes(`s${at}`, 1_100_000))
    }
    pause()
    const firstScan = await scanProject(root, new Map(), { records: new FileRecords(state, root) })
    const sources: PiecesSource[] = [...firstScan.files].map(([path, file]) => ({
      path,
      size: file.size,
      mode: file.executable ? 493 : 420,
      sha256: file.hash,
      open: () => Readable.from([readFileSync(join(root, path))]),
    }))
    for await (const event of cutPieces(sources, {
      onCut: (entries, pieces) =>
        new FileRecords(state, root).rememberCut(firstScan.rows ?? new Map(), entries, pieces),
    })) {
      void event
    }
    // Change one file and cut again: the record cut reads only that file.
    writeFileSync(
      join(root, 'f05.bin'),
      Buffer.concat([boundaryBytes('s5', 1_100_000), Buffer.from('!')]),
    )
    pause()
    const records = new FileRecords(state, root)
    const secondScan = await scanProject(root, new Map(), { records })
    expect(secondScan.files.get('f05.bin')?.size).toBe(1_100_001)
    const reads: string[] = []
    const secondSources: PiecesSource[] = [...secondScan.files].map(([path, file]) => ({
      path,
      size: file.size,
      mode: file.executable ? 493 : 420,
      sha256: file.hash,
      open: () => {
        reads.push(path)
        return Readable.from([readFileSync(join(root, path))])
      },
    }))
    let head: unknown
    const recall = records.recall()
    for await (const event of cutPieces(secondSources, recall === undefined ? {} : { recall })) {
      if (event.kind === 'head') head = event.head
    }
    expect(head).toBeDefined()
    // f05 is no longer a boundary file, so its bundle runs on to the next boundary file, f06.
    expect(reads).toEqual(['f05.bin', 'f06.bin'])
    // The full cut of the same project gives the same head.
    let fullHead: unknown
    for await (const event of cutPieces(
      secondSources.map((source) => ({ ...source, open: () => source.open() })),
    )) {
      if (event.kind === 'head') fullHead = event.head
    }
    expect(fullHead).toEqual(head)
  })

  it('has the empty file hash and a positive clock', () => {
    expect(EMPTY_SHA256).toBe(sha(Buffer.alloc(0)))
    expect(nowNs()).toBeGreaterThan(0n)
  })
})
