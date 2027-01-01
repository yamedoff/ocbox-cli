import { createHash } from 'node:crypto'
import {
  type BigIntStats,
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, parse, relative, resolve, sep } from 'node:path'
import { type Hash, TargetError } from '../targets/contract.js'
import { ProjectRules } from './ignore.js'
import {
  type FileRecords,
  isSettled,
  nowNs,
  type ScannedRow,
  type Stamp,
  sameStamp,
  stampOf,
  trustRow,
} from './record.js'

/** What was last sent, and what the file looked like here at that moment. */
export interface SentFile {
  readonly hash: Hash
  readonly executable: boolean
  readonly size: number
  /** 0 when the time cannot be trusted to show the next edit. */
  readonly modified: number
}

export interface LocalFile extends SentFile {
  /** Present when the scan read the bytes and kept them. */
  readonly content?: Buffer
  /** True when the hash came from the read record, not from reading the file. */
  readonly fromRecord?: boolean
}

export interface Scan {
  readonly files: ReadonlyMap<string, LocalFile>
  /** Paths left out for a reason the user may not expect. */
  readonly skipped: readonly { readonly path: string; readonly reason: string }[]
  /**
   * The file's bytes: the kept ones, or the file read again and its hash checked. Fails when it
   * changed since the scan.
   */
  read(path: string): Promise<Buffer>
  /**
   * Rows of the files read by this scan whose stamps are settled, for the read record. Files
   * taken from the record are not here: their row stays as it was.
   */
  readonly rows?: ReadonlyMap<string, ScannedRow>
  /** The project's read record, when the scan was given one. */
  readonly records?: FileRecords
}

export interface ScanOptions {
  /** The project's read record; a row is used only when every stamp of its file is equal. */
  readonly records?: FileRecords
}

export const MAX_FILE_BYTES = 10 * 1024 * 1024 * 1024

export class ProjectError extends Error {
  override readonly name = 'ProjectError'
}

export function hashOf(content: Uint8Array): Hash {
  return createHash('sha256').update(content).digest('hex')
}

/** The git checkout around a folder, else the folder itself. */
export function projectRoot(from: string): string {
  const start = realpathSync(from)
  for (let folder = start; ; folder = dirname(folder)) {
    if (existsSync(join(folder, '.git'))) return refuseWide(folder)
    if (folder === dirname(folder)) return refuseWide(start)
  }
}

function refuseWide(folder: string): string {
  if (folder === parse(folder).root || folder === resolve(homedir()))
    throw new ProjectError(
      `${folder} is not a project folder: everything in it would be sent. Go to your project first.`,
    )
  return folder
}

/** Paths travel as lines of text, and Windows separators would become part of a name. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: a path with one is what this refuses.
const UNSENDABLE = /[\\\u0000-\u001f\u007f]|\s$/u

/** Files read side by side. Opening one is the slow part, above all on Windows. */
const READ_TOGETHER = 64
/** Larger files are streamed a few at a time, so not much of them is held at once. */
const STREAMS_TOGETHER = 8
/** Changed files up to this size are read whole. */
const WHOLE_UP_TO = 1024 * 1024
/** All kept bytes of a scan together stay within this. */
const KEEP_BYTES = 8 * 1024 * 1024

interface Changed {
  readonly path: string
  /** Where to lstat the file again: the file itself, or a link's target. */
  readonly statPath: string
  readonly modified: number
  readonly executable: boolean | undefined
  readonly size: number
  /** Its stamps before the read. */
  readonly stamp: Stamp
  /** Parts of the record before, kept when the content turns out the same. */
  readonly parts: readonly (readonly [number, number, number])[]
}

/** Milliseconds from epoch nanoseconds, computed as Node computes `mtimeMs`. */
function mtimeMsOf(ns: bigint): number {
  let seconds = ns / 1_000_000_000n
  let nanos = ns % 1_000_000_000n
  if (nanos < 0n) {
    seconds -= 1n
    nanos += 1_000_000_000n
  }
  return Number(seconds) * 1000 + Number(nanos) / 1e6
}

/**
 * Reads the project folder. A file whose stamps are all equal to a row of the read record is
 * taken with its recorded hash without opening it; without such a row, a file whose size, time
 * and mode match what was last sent is taken as unchanged; otherwise it is read.
 */
export async function scanProject(
  root: string,
  sent: ReadonlyMap<string, SentFile>,
  options: ScanOptions = {},
): Promise<Scan> {
  const started = Date.now()
  const records = options.records
  const rules = new ProjectRules(root)
  const files = new Map<string, LocalFile>()
  const rows = new Map<string, ScannedRow>()
  const skipped: { path: string; reason: string }[] = []
  const changed: Changed[] = []

  const file = (path: string, stats: BigIntStats, statPath: string): void => {
    if (stats.size > BigInt(MAX_FILE_BYTES)) {
      skipped.push({ path, reason: 'larger than 10 GB' })
      return
    }
    // Windows has no such bit; a script says so in its first two bytes.
    const executable = process.platform === 'win32' ? undefined : (stats.mode & 0o100n) !== 0n
    const stamp = stampOf(stats)
    const modified = mtimeMsOf(stats.mtimeNs)
    const size = Number(stats.size)
    const held = records?.files.get(path)
    if (records !== undefined && held !== undefined) {
      if (trustRow(held, stamp)) {
        files.set(path, {
          hash: held.sha256,
          executable: held.executable,
          size,
          modified: modified < started - 2_000 ? modified : 0,
          fromRecord: true,
        })
        // The row stays as it is in the record: nothing about it changed.
        return
      }
      // The record knows this file and its stamps differ: it was edited, even if its time was put
      // back, so it is read again. The sent map's time check must not skip it.
      changed.push({ path, statPath, modified, executable, size, stamp, parts: held.parts })
      return
    }
    const before = sent.get(path)
    if (
      before?.modified === modified &&
      before.size === size &&
      before.executable === (executable ?? before.executable)
    ) {
      files.set(path, before)
      return
    }
    changed.push({ path, statPath, modified, executable, size, stamp, parts: [] })
  }

  /** The row of a file read just now, if its stamps before and after the read are equal and old enough. */
  const settledRow = async (
    entry: Changed,
    hash: Hash,
    executable: boolean,
    size: number,
  ): Promise<ScannedRow | undefined> => {
    // The moment of the lstat taken after the read: both times must be at least 20 ms (or 2 s
    // on a coarse clock) older than this, so an edit in the same tick cannot hide behind them.
    // The moment is taken just before the lstat, the stricter reading of "the moment of it".
    const moment = nowNs()
    const after = lstatSync(entry.statPath, { bigint: true, throwIfNoEntry: false })
    if (after === undefined || Number(after.size) !== size) return undefined
    const stamp = stampOf(after)
    if (!sameStamp(stamp, entry.stamp) || !isSettled(stamp, moment)) return undefined
    const old = records?.files.get(entry.path)
    const keep =
      old !== undefined &&
      old.sha256 === hash &&
      old.executable === executable &&
      old.parts.every(([piece, offset, length]) => {
        const summary = records?.pieces[piece]
        return summary !== undefined && offset + length <= summary.raw
      })
    return { stamp, sha256: hash, executable, parts: keep ? (old?.parts ?? []) : [] }
  }

  const wholeRead = async (
    entry: Changed,
    keepBytes: boolean,
  ): Promise<{ path: string; file: LocalFile; row?: ScannedRow } | undefined> => {
    const content = await readFile(join(root, entry.path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    // Deleted since it was listed, as an editor's temporary files are.
    if (content === undefined) return undefined
    const hash = hashOf(content)
    const executable = entry.executable ?? shebang(content)
    const file: LocalFile = {
      hash,
      executable,
      size: content.length,
      // An edit right after this read can leave both size and time as they are.
      modified: entry.modified < started - 2_000 ? entry.modified : 0,
    }
    const row = await settledRow(entry, hash, executable, content.length)
    return {
      path: entry.path,
      file: keepBytes ? { ...file, content } : file,
      ...(row === undefined ? {} : { row }),
    }
  }

  const streamed = async (
    entry: Changed,
  ): Promise<{ path: string; file: LocalFile; row?: ScannedRow } | undefined> => {
    const digest = createHash('sha256')
    let size = 0
    let head = Buffer.alloc(0)
    try {
      for await (const chunk of createReadStream(join(root, entry.path)) as AsyncIterable<Buffer>) {
        digest.update(chunk)
        if (head.length < 2) head = Buffer.concat([head, chunk.subarray(0, 2 - head.length)])
        size += chunk.length
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return undefined
    }
    const hash = digest.digest('hex')
    const executable = entry.executable ?? shebang(head)
    const file: LocalFile = {
      hash,
      executable,
      size,
      modified: entry.modified < started - 2_000 ? entry.modified : 0,
    }
    const row = await settledRow(entry, hash, executable, size)
    return { path: entry.path, file, ...(row === undefined ? {} : { row }) }
  }

  const found = new Map<string, LocalFile>()
  const foundRows = new Map<string, ScannedRow>()
  const readAll = async <T>(
    entries: readonly T[],
    together: number,
    readOne: (entry: T) => Promise<{ path: string; file: LocalFile; row?: ScannedRow } | undefined>,
  ): Promise<void> => {
    for (let at = 0; at < entries.length; at += together)
      for (const one of await Promise.all(entries.slice(at, at + together).map(readOne))) {
        if (one === undefined) continue
        found.set(one.path, one.file)
        if (one.row !== undefined) foundRows.set(one.path, one.row)
      }
  }

  const folder = (prefix: string): void => {
    for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
      const path = prefix + entry.name
      if (rules.excludes(path, entry.isDirectory())) continue
      if (UNSENDABLE.test(entry.name)) {
        skipped.push({ path, reason: 'its name has a character that cannot be sent' })
      } else if (entry.isDirectory()) {
        folder(`${path}/`)
      } else if (entry.isFile()) {
        const full = join(root, path)
        const stats = lstatSync(full, { bigint: true, throwIfNoEntry: false })
        if (stats !== undefined) file(path, stats, full)
      } else if (entry.isSymbolicLink()) {
        const linked = linkedFile(root, path, rules)
        if (linked === undefined)
          skipped.push({ path, reason: 'a link to a folder or outside the project' })
        else file(path, linked.stats, linked.target)
      }
    }
  }
  folder('')

  // Files up to 1 MiB are always read whole, 64 at a time, even when their bytes are not kept:
  // opening one is the slow part, not holding it. Only larger files are streamed.
  let keep = 0
  const whole: { entry: Changed; keepBytes: boolean }[] = []
  const stream: Changed[] = []
  for (const entry of changed) {
    if (entry.size > WHOLE_UP_TO) {
      stream.push(entry)
      continue
    }
    const keepBytes = keep + entry.size <= KEEP_BYTES
    if (keepBytes) keep += entry.size
    whole.push({ entry, keepBytes })
  }

  await readAll(whole, READ_TOGETHER, ({ entry, keepBytes }) => wholeRead(entry, keepBytes))
  await readAll(stream, STREAMS_TOGETHER, streamed)
  for (const entry of changed) {
    const one = found.get(entry.path)
    if (one !== undefined) files.set(entry.path, one)
    const row = foundRows.get(entry.path)
    if (row !== undefined) rows.set(entry.path, row)
  }

  const read = async (path: string): Promise<Buffer> => {
    const fail = () => new TargetError(`${path} changed while it was being sent. Run it again.`)
    const file = files.get(path)
    if (file === undefined) throw fail()
    if (file.content !== undefined) return file.content
    const content = await readFile(join(root, path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'EISDIR') return undefined
      throw error
    })
    if (content === undefined || hashOf(content) !== file.hash) throw fail()
    return content
  }
  return { files, skipped, read, rows, ...(records === undefined ? {} : { records }) }
}

function shebang(bytes: Uint8Array): boolean {
  return bytes[0] === 0x23 && bytes[1] === 0x21
}

/** A link to a file of the same project is sent as that file. */
function linkedFile(
  root: string,
  path: string,
  rules: ProjectRules,
): { readonly stats: BigIntStats; readonly target: string } | undefined {
  let target: string
  try {
    target = realpathSync(join(root, path))
  } catch {
    return undefined
  }
  const inside = relative(root, target).split(sep).join('/')
  if (inside === '' || inside.startsWith('../') || resolve(root, inside) !== target)
    return undefined
  const stats = lstatSync(target, { bigint: true })
  return stats.isFile() && !rules.excludesAnywhere(inside) ? { stats, target } : undefined
}
