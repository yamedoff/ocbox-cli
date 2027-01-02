import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { versions } from 'node:process'
import { tryLock, unlock } from '../platform/file-lock.js'
import type { Hash } from '../targets/contract.js'
import type { PiecesCutRecall, PiecesHow, PiecesListFile, PiecesPiece } from '../targets/pieces.js'
import { projectStateFolder } from './sent.js'

/** The version of the record this program writes and reads; another one is not used. */
export const RECORD_VERSION = 1
/** A record above this size is not read: the files are read instead. */
export const RECORD_MAX_BYTES = 64 * 1024 * 1024
const LOCK_STALE_MS = 10_000
const PIECES_HEX = /^[a-f0-9]{64}$/u
const INTEGER = /^-?\d+$/u
const UNSIGNED = /^\d+$/u
const MOST_FILES = 1_000_000
const PIECE_RAW_LIMIT = 8 * 1024 * 1024
const PIECES_LIMIT = 4_096
/** The sha256 of no bytes at all. */
export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const SETTLED_NS = 20_000_000n
const COARSE_NS = 2_000_000_000n

/** What one file looked like when it was last read here: its stamps. */
export interface Stamp {
  readonly size: bigint
  readonly mode: number
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly ino: bigint
}
/** One file in the record: its stamps, hash, executable bit and where its bytes were cut. */
export interface FileRecord extends Stamp {
  readonly sha256: Hash
  readonly executable: boolean
  /** [piece index into the record's pieces, offset in the piece, length]. */
  readonly parts: readonly (readonly [number, number, number])[]
}
const sumOf = (text: string): string => createHash('sha256').update(text).digest('hex')

/** What a scan found settled about one file, for the record. */
export interface ScannedRow {
  readonly stamp: Stamp
  readonly sha256: Hash
  readonly executable: boolean
  readonly parts: readonly (readonly [number, number, number])[]
}

type SavedRow = readonly [
  size: number,
  mode: number,
  mtime: string,
  ctime: string,
  ino: string,
  sha256: string,
  executable: 0 | 1,
  parts: readonly (readonly [number, number, number])[],
]
type SavedPiece = readonly [hash: string, stored: number, raw: number, how: PiecesHow]
/** The record as it is saved, after a first line with the sha256 of all that follows it. */
interface Saved {
  readonly version: number
  /** What packed the pieces: another zlib gives other bytes, and so other names, for the same files. */
  readonly zlib: string
  readonly root: string
  readonly pieces: readonly SavedPiece[]
  readonly files: Record<string, SavedRow>
}

/** A file's stamps, from one bigint lstat: every number that says nobody changed it since. */
export function stampOf(stat: {
  readonly size: bigint
  readonly mode: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly ino: bigint
}): Stamp {
  return {
    size: stat.size,
    mode: Number(stat.mode),
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
    ino: stat.ino,
  }
}

/** Whether two looks at a file found every stamp the same. */
export function sameStamp(left: Stamp, right: Stamp): boolean {
  return (
    left.size === right.size &&
    left.mode === right.mode &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    left.ino === right.ino
  )
}

/** The nanosecond wall clock, for the moment an lstat is taken. */
export function nowNs(): bigint {
  return BigInt(Date.now()) * 1_000_000n
}

/**
 * Whether both times look like a coarse clock: the nanosecond part of each is a multiple of
 * one millisecond. A file system that keeps finer time gives times whose nanosecond part is
 * almost never a multiple of a million; FAT (2 s), exFAT (10 ms) and the like always do.
 */
export function isCoarse(stamps: Stamp): boolean {
  return stamps.mtimeNs % 1_000_000n === 0n && stamps.ctimeNs % 1_000_000n === 0n
}

/**
 * Whether a file's times are old enough that an edit in the same clock tick cannot hide behind
 * them: both are at least 20 ms older than the moment of the lstat taken after the read; on a
 * file system whose clock is coarse both must be 2 s older.
 */
export function isSettled(stamps: Stamp, momentNs: bigint): boolean {
  const margin = isCoarse(stamps) ? COARSE_NS : SETTLED_NS
  return stamps.mtimeNs <= momentNs - margin && stamps.ctimeNs <= momentNs - margin
}

/**
 * Whether a record row may be trusted for a file whose lstat gave `stat`.
 *
 * On POSIX every content or metadata change moves ctime, and a replacement gets a new inode,
 * so equal size, mode, mtime, ctime and inode mean the bytes are still those that were read.
 *
 * On Windows (Node 24's fs.Stats with bigint, on libuv 1.52.1) Node takes ctimeNs from libuv's
 * st_ctim and ino from st_ino. libuv's src/win/fs.c fills st_ctim from
 * FILE_BASIC_INFORMATION.ChangeTime and st_ino from FILE_INTERNAL_INFORMATION.IndexNumber (the
 * file id). Microsoft's FILE_BASIC_INFORMATION page says the file system updates ChangeTime
 * after I/O and that a driver or application can ask for it not to be updated (-1) or restored
 * (-2) on a handle; Node and libuv never pass those values, so on NTFS a write moves
 * ChangeTime and a replacement gets a new file id, and an edit that puts mtime back is still
 * noticed. FAT and exFAT have no change time and report coarse times, and some network shares
 * keep neither; a Windows row is therefore trusted only when all stamps are equal, both
 * ctime and ino are non-zero, and the times are not coarse. If a file system under Windows
 * kept ChangeTime and the file id the same across an edit that also restored mtime and size
 * (an old SMB share or a virtual file system that does not update ChangeTime), that edit would
 * be missed: an edit that only restores mtime on NTFS is not.
 */
export function trustRow(row: Stamp, stat: Stamp, windows = process.platform === 'win32'): boolean {
  if (!sameStamp(row, stat)) return false
  if (!windows) return true
  return stat.ctimeNs > 0n && stat.ino > 0n && !isCoarse(stat)
}

/** Waits 5 ms for another process to let go of a file. */
function briefly(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
}

/** On Windows a file that another process has open for a moment can be neither replaced nor read. */
function patiently<Result>(action: () => Result): Result {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return action()
    } catch (error) {
      const { code = '' } = error as NodeJS.ErrnoException
      if (process.platform !== 'win32') throw error
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(code) || attempt === 40) throw error
      briefly()
    }
  }
}

const isInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const isHash = (value: unknown): value is string =>
  typeof value === 'string' && PIECES_HEX.test(value)
const sameParts = (
  left: readonly (readonly [number, number, number])[],
  right: readonly (readonly [number, number, number])[],
): boolean =>
  left.length === right.length &&
  left.every((part, at) => {
    const other = right[at]
    return (
      other !== undefined && part[0] === other[0] && part[1] === other[1] && part[2] === other[2]
    )
  })
const samePiece = (left: PiecesPiece, right: PiecesPiece): boolean =>
  left.hash === right.hash &&
  left.stored === right.stored &&
  left.raw === right.raw &&
  left.how === right.how

/** Whether these parts all name pieces of `pieces` and stay inside them. */
function partsFit(
  parts: readonly (readonly [number, number, number])[],
  pieces: readonly PiecesPiece[],
): boolean {
  return parts.every(([piece, offset, length]) => {
    const summary = pieces[piece]
    return (
      summary !== undefined &&
      offset >= 0 &&
      length >= 0 &&
      offset + length <= summary.raw &&
      offset + length <= PIECE_RAW_LIMIT
    )
  })
}

/**
 * What this computer read of one project: each file's stamps, hash, executable bit and where
 * its bytes went in the last cut, kept in the project's state folder beside the record of sent
 * files as `read-record`. A row is used only when every stamp matches the current lstat;
 * anything else is read as it always was. The first line is a checksum: the rows are taken at
 * their word, so one that changed on the disk must not count. A record that is missing, damaged,
 * too large, of another version or not readable is ignored: the files are read and no error is
 * shown.
 */
export class FileRecords {
  readonly #folder: string
  readonly #path: string
  readonly #root: string
  files: ReadonlyMap<string, FileRecord>
  pieces: readonly PiecesPiece[]

  constructor(folder: string, root: string) {
    this.#folder = folder
    this.#root = root
    this.#path = join(folder, 'read-record')
    ;({ files: this.files, pieces: this.pieces } = this.#read())
  }

  /** The record of a project, in the state folder this computer keeps for it. */
  static forProject(
    root: string,
    environment: Readonly<Record<string, string | undefined>> = process.env,
  ): FileRecords {
    return new FileRecords(projectStateFolder(root, environment), root)
  }

  /** The row for a file when all its stamps are equal; otherwise nothing and it is read. */
  known(path: string, stat: Stamp): FileRecord | undefined {
    const row = this.files.get(path)
    return row !== undefined && trustRow(row, stat) ? row : undefined
  }

  /** The previous cut as the cutter takes it; nothing while the record holds no file. */
  recall(): PiecesCutRecall | undefined {
    if (this.files.size === 0) return undefined
    return { pieces: this.pieces, files: this.files }
  }

  /**
   * Keeps what a finished cut produced: each file's parts in the new content pieces. Rows whose
   * file was not cut with the same hash are left out. The record is replaced whole under a lock
   * and renamed into place; if it cannot be written, nothing changes and the next push reads all.
   */
  rememberCut(
    rows: ReadonlyMap<string, ScannedRow>,
    entries: readonly PiecesListFile[],
    pieces: readonly PiecesPiece[],
  ): void {
    const next = new Map<string, FileRecord>()
    for (const entry of entries) {
      const path = entry.path
      if (!partsFit(entry.parts, pieces)) continue
      const parts: readonly (readonly [number, number, number])[] = entry.parts.map(
        ([piece, offset, length]) => [piece, offset, length],
      )
      const fresh = rows.get(path)
      if (fresh !== undefined) {
        if (fresh.sha256 !== entry.sha256 || entry.size !== Number(fresh.stamp.size)) continue
        if (entry.mode !== (fresh.executable ? 493 : 420)) continue
        const old = this.files.get(path)
        if (
          old !== undefined &&
          sameStamp(old, fresh.stamp) &&
          old.sha256 === fresh.sha256 &&
          old.executable === fresh.executable &&
          sameParts(old.parts, parts)
        ) {
          next.set(path, old)
          continue
        }
        next.set(path, {
          ...fresh.stamp,
          sha256: fresh.sha256,
          executable: fresh.executable,
          parts,
        })
        continue
      }
      // A file taken from the record unchanged: its stamps and hash stay, its parts are new.
      const old = this.files.get(path)
      if (old === undefined) continue
      if (entry.sha256 !== old.sha256 || entry.size !== Number(old.size)) continue
      if (entry.mode !== (old.executable ? 493 : 420)) continue
      if (sameParts(old.parts, parts)) next.set(path, old)
      else next.set(path, { ...old, parts })
    }
    this.#save(next, pieces)
  }

  /**
   * Keeps what a scan found when no cut was made (an ordinary `ocbox run` with a small change):
   * the stamps and hashes, with the parts of the cut before while the content is the same. Files
   * taken from the record keep their rows; paths the project no longer has are dropped.
   */
  rememberScan(rows: ReadonlyMap<string, ScannedRow>, paths: Iterable<string>): void {
    const next = new Map<string, FileRecord>()
    for (const path of paths) {
      const row = rows.get(path)
      if (row === undefined) {
        const old = this.files.get(path)
        if (old !== undefined) next.set(path, old)
        continue
      }
      const old = this.files.get(path)
      // A cut may have saved new parts for the same content meanwhile; those stay.
      if (
        old !== undefined &&
        sameStamp(old, row.stamp) &&
        old.sha256 === row.sha256 &&
        old.executable === row.executable
      ) {
        next.set(path, old)
        continue
      }
      const parts = partsFit(row.parts, this.pieces) ? row.parts : []
      next.set(path, { ...row.stamp, sha256: row.sha256, executable: row.executable, parts })
    }
    this.#save(next, this.pieces)
  }

  /** Drops the record: the next push and scan read the files again. */
  forget(): void {
    try {
      patiently(() => rmSync(this.#path, { force: true }))
    } catch {
      // A record that cannot be removed here is not trusted any more for a file that changed; its
      // rows are still checked against the files when they are read.
    }
    this.files = new Map()
    this.pieces = []
  }

  #unchanged(files: ReadonlyMap<string, FileRecord>, pieces: readonly PiecesPiece[]): boolean {
    if (files.size !== this.files.size || pieces.length !== this.pieces.length) return false
    for (let at = 0; at < pieces.length; at += 1) {
      const left = pieces[at]
      const right = this.pieces[at]
      if (left === undefined || right === undefined || !samePiece(left, right)) return false
    }
    for (const [path, row] of files) {
      const old = this.files.get(path)
      if (old === undefined || old !== row) return false
    }
    return true
  }

  #save(files: ReadonlyMap<string, FileRecord>, pieces: readonly PiecesPiece[]): void {
    if (files.size === 0 && this.files.size === 0) return
    if (this.#unchanged(files, pieces)) return
    const rows: Record<string, SavedRow> = Object.create(null)
    for (const [path, row] of files) {
      rows[path] = [
        Number(row.size),
        row.mode,
        row.mtimeNs.toString(),
        row.ctimeNs.toString(),
        row.ino.toString(),
        row.sha256,
        row.executable ? 1 : 0,
        row.parts.map(([piece, offset, length]) => [piece, offset, length]),
      ]
    }
    const saved: Saved = {
      version: RECORD_VERSION,
      zlib: versions.zlib,
      root: this.#root,
      pieces: pieces.map((piece) => [piece.hash, piece.stored, piece.raw, piece.how]),
      files: rows,
    }
    let temp: string | undefined
    let lock: string | undefined
    try {
      mkdirSync(this.#folder, { recursive: true, mode: 0o700 })
      const lockPath = `${this.#path}.lock`
      // Another run is saving, which takes a moment; on Windows a lock just given back can also
      // linger. If it stays taken, the other run keeps the record and this one leaves it alone.
      for (let attempt = 1; !tryLock(lockPath, LOCK_STALE_MS); attempt += 1) {
        if (attempt === 10) return
        briefly()
      }
      lock = lockPath
      temp = `${this.#path}.${process.pid}`
      const text = JSON.stringify(saved)
      writeFileSync(temp, `${sumOf(text)}\n${text}`, { mode: 0o600 })
      const from = temp
      patiently(() => renameSync(from, this.#path))
      temp = undefined
      this.files = new Map(files)
      this.pieces = pieces
    } catch {
      // Locked, not writable or the like: no error, and the next push reads the files again.
    } finally {
      if (temp !== undefined) {
        try {
          rmSync(temp, { force: true })
        } catch {
          // A temporary file that cannot be removed here is no error.
        }
      }
      if (lock !== undefined) {
        try {
          unlock(lock)
        } catch {
          // The lock may already be gone or its folder not writable; no error.
        }
      }
    }
  }

  #read(): { files: Map<string, FileRecord>; pieces: readonly PiecesPiece[] } {
    const none = { files: new Map<string, FileRecord>(), pieces: [] as readonly PiecesPiece[] }
    let text: string
    try {
      // A record is put in place whole, so one that another run is replacing right now is read
      // as it was before or after: no lock is looked at.
      const stat = lstatSync(this.#path, { throwIfNoEntry: false })
      if (stat === undefined || !stat.isFile() || stat.size > RECORD_MAX_BYTES) return none
      const whole = patiently(() => readFileSync(this.#path, 'utf8'))
      const line = whole.indexOf('\n')
      text = whole.slice(line + 1)
      if (line === -1 || whole.slice(0, line) !== sumOf(text)) return none
    } catch {
      return none
    }
    try {
      const saved = JSON.parse(text) as Saved
      if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return none
      if (saved.version !== RECORD_VERSION || saved.root !== this.#root) return none
      if (saved.zlib !== versions.zlib) return none
      if (!Array.isArray(saved.pieces) || saved.pieces.length > PIECES_LIMIT) return none
      const pieces: PiecesPiece[] = []
      for (const row of saved.pieces) {
        if (!Array.isArray(row) || row.length !== 4) return none
        const [hash, stored, raw, how] = row as unknown[]
        if (
          !isHash(hash) ||
          !isInteger(stored) ||
          !isInteger(raw) ||
          raw > PIECE_RAW_LIMIT ||
          stored > raw ||
          (how !== 'raw' && how !== 'gzip') ||
          (how === 'raw' && stored !== raw)
        )
          return none
        pieces.push({ hash, stored, raw, how })
      }
      if (saved.files === null || typeof saved.files !== 'object' || Array.isArray(saved.files))
        return none
      const paths = Object.keys(saved.files)
      if (paths.length > MOST_FILES) return none
      const files = new Map<string, FileRecord>()
      for (const path of paths) {
        const row = saved.files[path]
        if (!Array.isArray(row) || row.length !== 8) return none
        const [size, mode, mtime, ctime, ino, sha256, executable, parts] = row as unknown[]
        if (
          !isInteger(size) ||
          !isInteger(mode) ||
          mode <= 0 ||
          typeof mtime !== 'string' ||
          !INTEGER.test(mtime) ||
          typeof ctime !== 'string' ||
          !INTEGER.test(ctime) ||
          typeof ino !== 'string' ||
          !UNSIGNED.test(ino) ||
          !isHash(sha256) ||
          (executable !== 0 && executable !== 1) ||
          !Array.isArray(parts) ||
          parts.length > PIECES_LIMIT
        )
          return none
        const refs: [number, number, number][] = []
        for (const part of parts) {
          if (!Array.isArray(part) || part.length !== 3) return none
          const [piece, offset, length] = part as unknown[]
          if (!isInteger(piece) || !isInteger(offset) || !isInteger(length)) return none
          const summary = pieces[piece]
          if (summary === undefined || offset + length > summary.raw) return none
          if (offset + length > PIECE_RAW_LIMIT) return none
          refs.push([piece, offset, length])
        }
        files.set(path, {
          size: BigInt(size),
          mode,
          mtimeNs: BigInt(mtime),
          ctimeNs: BigInt(ctime),
          ino: BigInt(ino),
          sha256,
          executable: executable === 1,
          parts: refs,
        })
      }
      return { files, pieces }
    } catch {
      return none
    }
  }
}
