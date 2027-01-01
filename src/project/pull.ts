import {
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import type { Machine, MachineFile } from '../targets/contract.js'
import { ProjectRules } from './ignore.js'
import { hashOf, type LocalFile, type SentFile, scanProject } from './scan.js'
import { FileRecords } from './record.js'
import { SentFiles, versionsSent } from './sent.js'

export interface PullOptions {
  readonly root: string
  readonly machine: Machine
  readonly state: string
  /** Take the machine's version of files that changed on both sides. */
  readonly replace: boolean
  readonly signal: AbortSignal
}

export interface PullResult {
  readonly written: readonly string[]
  readonly removed: readonly string[]
  /** Changed on both sides. When there are any, nothing was touched. */
  readonly conflicts: readonly string[]
  /** Names this computer cannot hold. */
  readonly skipped: readonly string[]
}

const WINDOWS_NAME = /[<>:"|?*]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/iu
/** The second, short name Windows gives a file: `GIT~1` opens `.git`. */
const WINDOWS_SHORT_NAME = /^[^.]{0,7}~\d+(?:\.[^.]{0,3})?$/u
// biome-ignore lint/suspicious/noControlCharactersInRegex: a path with one is what this refuses.
const UNSAFE_NAME = /^(?:|\.|\.\.)$|[\\\u0000-\u001f\u007f]/u

/** The machine names these paths, so none may lead out of the project. */
export function canHold(path: string, windows = process.platform === 'win32'): boolean {
  return path
    .split('/')
    .every(
      (name) =>
        !UNSAFE_NAME.test(name) &&
        !(windows && (WINDOWS_NAME.test(name) || WINDOWS_SHORT_NAME.test(name))),
    )
}

/** Brings back what changed on the machine since it was last sent or pulled. */
export async function pullFromMachine(options: PullOptions): Promise<PullResult> {
  const { root, machine, replace } = options
  const record = new SentFiles(options.state, root, machine.id)
  const records = new FileRecords(options.state, root)
  const { files: local } = await scanProject(root, record.files, { records })
  const rules = new ProjectRules(root)
  const conflicts: string[] = []
  const skipped: string[] = []
  const removed: string[] = []
  const wanted = new Map<string, MachineFile>()
  const settled = new Map<string, SentFile>()

  const contents = await machine.read((all) => {
    const theirs = all.filter(({ path }) => !rules.excludesAnywhere(path))
    for (const file of theirs) {
      const here = local.get(file.path)
      const ours = versionsSent(record, file.path)
      if (here?.hash === file.hash) settled.set(file.path, here)
      else if (ours.includes(file.hash)) continue
      else if (!canHold(file.path) || leadsElsewhere(root, file.path)) skipped.push(file.path)
      else if (replace || ours.every((hash) => hash === (here?.hash ?? null)))
        wanted.set(file.path, file)
      else conflicts.push(file.path)
    }
    // An empty machine is one that lost the project, not one where every file was deleted.
    if (theirs.length > 0) {
      const there = new Set(theirs.map(({ path }) => path))
      for (const path of record.files.keys()) {
        const ours = versionsSent(record, path)
        if (there.has(path) || ours.includes(null)) continue
        const here = local.get(path)
        if (here === undefined || replace || ours.every((hash) => hash === here.hash))
          removed.push(path)
        else conflicts.push(path)
      }
    }
    return conflicts.length > 0 ? [] : [...wanted.keys()]
  }, options.signal)
  if (conflicts.length > 0) return { written: [], removed: [], conflicts, skipped }

  for (const [path, file] of wanted) {
    const content = contents.get(path)
    // Edited again between the listing and the answer: the next pull brings it.
    if (content === undefined || hashOf(content) !== file.hash) continue
    settled.set(path, writeLocal(root, path, content, file.executable))
  }
  const deleted = removed.filter((path) => local.has(path))
  for (const path of deleted) rmSync(join(root, path), { force: true })
  record.save(settled, removed)
  return { written: [...wanted.keys()], removed: deleted, conflicts, skipped }
}

/**
 * Whether writing here would land on something with another name: behind a link, or where the disk
 * takes two spellings for one file. The rules about `.git` and secrets only saw the spelling.
 */
function leadsElsewhere(root: string, path: string): boolean {
  let known = ''
  for (let at = path.indexOf('/'); at !== -1; at = path.indexOf('/', at + 1)) {
    const folder = path.slice(0, at)
    const stats = lstatSync(join(root, folder), { throwIfNoEntry: false })
    if (stats === undefined) return isOtherName(root, known)
    if (!stats.isDirectory()) return true
    known = folder
  }
  // A link in the file's own place is replaced, not followed.
  const file = lstatSync(join(root, path), { throwIfNoEntry: false })
  return isOtherName(root, file?.isFile() === true ? path : known)
}

function isOtherName(root: string, path: string): boolean {
  if (path === '') return false
  const real = relative(realpathSync.native(root), realpathSync.native(join(root, path)))
  return sameCase(real.replaceAll(sep, '/')) !== sameCase(path)
}

function sameCase(path: string): string {
  return path.normalize('NFC').toLowerCase()
}

/** Renamed into place, so an editor or a watcher never sees half a file. */
function writeLocal(root: string, path: string, content: Buffer, executable: boolean): LocalFile {
  const target = join(root, path)
  mkdirSync(dirname(target), { recursive: true })
  const next = `${target}.ocbox-${process.pid}`
  writeFileSync(next, content, { mode: executable ? 0o755 : 0o644 })
  renameSync(next, target)
  const { size } = statSync(target)
  return { hash: hashOf(content), executable, size, modified: 0 }
}
