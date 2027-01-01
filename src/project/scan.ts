import { createHash } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  type Stats,
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, parse, relative, resolve, sep } from 'node:path'
import { type Hash, TargetError } from '../targets/contract.js'
import { ProjectRules } from './ignore.js'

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
  readonly modified: number
  readonly executable: boolean | undefined
  readonly size: number
}

/**
 * Reads the project folder. A file whose size and time match what was last sent is taken as
 * unchanged without opening it, so an ordinary edit costs one read.
 */
export async function scanProject(
  root: string,
  sent: ReadonlyMap<string, SentFile>,
): Promise<Scan> {
  const started = Date.now()
  const rules = new ProjectRules(root)
  const files = new Map<string, LocalFile>()
  const skipped: { path: string; reason: string }[] = []
  const changed: Changed[] = []

  const file = (path: string, stats: Stats): void => {
    if (stats.size > MAX_FILE_BYTES) {
      skipped.push({ path, reason: 'larger than 10 GB' })
      return
    }
    const before = sent.get(path)
    // Windows has no such bit; a script says so in its first two bytes.
    const executable = process.platform === 'win32' ? undefined : (stats.mode & 0o100) !== 0
    if (
      before?.modified === stats.mtimeMs &&
      before.size === stats.size &&
      before.executable === (executable ?? before.executable)
    ) {
      files.set(path, before)
      return
    }
    changed.push({ path, modified: stats.mtimeMs, executable, size: stats.size })
  }

  const wholeRead = async (
    entry: Changed,
    keepBytes: boolean,
  ): Promise<[string, LocalFile] | undefined> => {
    const content = await readFile(join(root, entry.path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    // Deleted since it was listed, as an editor's temporary files are.
    if (content === undefined) return undefined
    const file = {
      hash: hashOf(content),
      executable: entry.executable ?? shebang(content),
      size: content.length,
      // An edit right after this read can leave both size and time as they are.
      modified: entry.modified < started - 2_000 ? entry.modified : 0,
    }
    return [entry.path, keepBytes ? { ...file, content } : file]
  }

  const streamed = async (entry: Changed): Promise<[string, LocalFile] | undefined> => {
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
    return [
      entry.path,
      {
        hash: digest.digest('hex'),
        executable: entry.executable ?? shebang(head),
        size,
        modified: entry.modified < started - 2_000 ? entry.modified : 0,
      },
    ]
  }

  const found = new Map<string, LocalFile>()
  const readAll = async <T>(
    entries: readonly T[],
    together: number,
    readOne: (entry: T) => Promise<[string, LocalFile] | undefined>,
  ): Promise<void> => {
    for (let at = 0; at < entries.length; at += together)
      for (const one of await Promise.all(entries.slice(at, at + together).map(readOne)))
        if (one !== undefined) found.set(...one)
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
        const stats = lstatSync(join(root, path), { throwIfNoEntry: false })
        if (stats !== undefined) file(path, stats)
      } else if (entry.isSymbolicLink()) {
        const stats = linkedFile(root, path, rules)
        if (stats === undefined)
          skipped.push({ path, reason: 'a link to a folder or outside the project' })
        else file(path, stats)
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
  return { files, skipped, read }
}

function shebang(bytes: Uint8Array): boolean {
  return bytes[0] === 0x23 && bytes[1] === 0x21
}

/** A link to a file of the same project is sent as that file. */
function linkedFile(root: string, path: string, rules: ProjectRules): Stats | undefined {
  let target: string
  try {
    target = realpathSync(join(root, path))
  } catch {
    return undefined
  }
  const inside = relative(root, target).split(sep).join('/')
  if (inside === '' || inside.startsWith('../') || resolve(root, inside) !== target)
    return undefined
  const stats = lstatSync(target)
  return stats.isFile() && !rules.excludesAnywhere(inside) ? stats : undefined
}
