import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, realpathSync, type Stats } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, parse, relative, resolve, sep } from 'node:path'
import type { Hash } from '../targets/contract.js'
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
  /** Present when the bytes had to be read. */
  readonly content?: Buffer
}

export interface Scan {
  readonly files: ReadonlyMap<string, LocalFile>
  /** Paths left out for a reason the user may not expect. */
  readonly skipped: readonly { readonly path: string; readonly reason: string }[]
}

export const MAX_FILE_BYTES = 256 * 1024 * 1024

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
  const changed: { path: string; modified: number; executable: boolean | undefined }[] = []

  const file = (path: string, stats: Stats): void => {
    if (stats.size > MAX_FILE_BYTES) {
      skipped.push({ path, reason: 'larger than 256 MB' })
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
    changed.push({ path, modified: stats.mtimeMs, executable })
  }
  const read = async ({
    path,
    modified,
    executable,
  }: (typeof changed)[number]): Promise<[string, LocalFile] | undefined> => {
    const content = await readFile(join(root, path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    // Deleted since it was listed, as an editor's temporary files are.
    if (content === undefined) return undefined
    const file = {
      hash: hashOf(content),
      executable: executable ?? (content[0] === 0x23 && content[1] === 0x21),
      size: content.length,
      // An edit right after this read can leave both size and time as they are.
      modified: modified < started - 2_000 ? modified : 0,
      content,
    }
    return [path, file]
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
  for (let at = 0; at < changed.length; at += READ_TOGETHER)
    for (const found of await Promise.all(changed.slice(at, at + READ_TOGETHER).map(read)))
      if (found !== undefined) files.set(...found)
  return { files, skipped }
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
