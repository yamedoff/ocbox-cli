import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tryLock, unlock } from '../platform/file-lock.js'
import { resolveCurrentPlatformPaths } from '../platform/paths.js'
import type { Hash } from '../targets/contract.js'
import type { SentFile } from './scan.js'

const VERSION = 1
const LOCK_STALE_MS = 10_000

function key(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24)
}

/** Where this computer keeps what it knows about one project. */
export function projectStateFolder(
  root: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return join(resolveCurrentPlatformPaths(environment).stateDirectory, 'projects', key(root))
}

/** A push that was sent, or is about to be, and has no answer yet. */
export interface Unclear {
  readonly id: string
  /** What it leaves at each path it names; null for no file. */
  readonly left: ReadonlyMap<string, Hash | null>
}
/** More of them in a row than this, and the oldest is no longer considered. */
const MOST_UNCLEAR = 8

type Row = [hash: string, executable: 0 | 1, size: number, modified: number]

/** The record as it is saved. */
interface Saved {
  readonly version: number
  readonly files: Record<string, Row>
  readonly unclear?: {
    /** What is certain about the paths in doubt. `files` has `IN_DOUBT` for each of them. */
    readonly certain: Record<string, Row>
    readonly pushes: readonly (readonly [id: string, left: [string, Hash | null][]])[]
  }
}
/**
 * An ocbox from before the doubts reads only `files`. This hash is no file's, so for a path in
 * doubt it is refused, and says so, instead of taking the machine to have what it may not have.
 */
const IN_DOUBT: Row = ['0'.repeat(64), 0, -1, 0]

interface Known {
  readonly files: ReadonlyMap<string, SentFile>
  readonly unclear: readonly Unclear[]
}

/** The versions of a path the machine can have from here, the certain one first. */
export function versionsSent({ files, unclear }: Known, path: string): readonly (Hash | null)[] {
  return [
    files.get(path)?.hash ?? null,
    ...unclear.flatMap(({ left }) => left.get(path) ?? (left.has(path) ? [null] : [])),
  ]
}

function withChanges(
  files: Known['files'],
  set: Iterable<readonly [string, SentFile]>,
  removed: readonly string[],
): Known['files'] {
  const next = new Map(files)
  for (const path of removed) next.delete(path)
  for (const [path, file] of set) next.set(path, file)
  return next
}

/** On Windows a file that another process has open for a moment can be neither read nor replaced. */
function patiently<Result>(action: () => Result): Result {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return action()
    } catch (error) {
      const { code = '' } = error as NodeJS.ErrnoException
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(code) || attempt === 40) throw error
      pause(5)
    }
  }
}
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * The files one machine got from this project. It is the third side of the comparison: without
 * it, a difference between here and there does not say who made the edit.
 */
export class SentFiles {
  readonly #path: string
  readonly #folder: string
  readonly #about: { readonly root: string; readonly machine: string }
  files: ReadonlyMap<string, SentFile>
  /** The pushes since then whose outcome was not known when this was read, oldest first. */
  unclear: readonly Unclear[]

  constructor(folder: string, root: string, machine: string) {
    this.#folder = folder
    this.#about = { root, machine }
    this.#path = join(folder, `${key(machine)}.json`)
    ;({ files: this.files, unclear: this.unclear } = this.#read())
  }

  /** Records what a look at the machine showed: it has the files in `set` and none in `removed`. */
  save(set: ReadonlyMap<string, SentFile>, removed: readonly string[]): void {
    const looked = new Set(this.unclear.map(({ id }) => id))
    const certain = new Set([...set.keys(), ...removed])
    this.#change(({ files, unclear }) => ({
      files: withChanges(files, set, removed),
      unclear: unclear.flatMap((push) => {
        if (!looked.has(push.id)) return push
        const left = new Map([...push.left].filter(([path]) => !certain.has(path)))
        return left.size === 0 ? [] : { ...push, left }
      }),
    }))
  }

  /**
   * The machine took `push`, which also settles the unclear ones read before it. `files` are the
   * project's: those that were not sent only get their new time.
   */
  answered(push: Unclear | undefined, files: ReadonlyMap<string, SentFile>): void {
    const settled = new Set([push, ...this.unclear].map((one) => one?.id))
    this.#change((saved) => {
      if (push !== undefined && !saved.unclear.some(({ id }) => id === push.id)) {
        // Another run saw this push without an answer, sent its own and settled both. Which of the
        // two came last is not known here, so the next run has to find out.
        const same = [...push.left].every(([path, hash]) =>
          versionsSent(saved, path).every((version) => version === hash),
        )
        return same ? saved : { ...saved, unclear: [...saved.unclear, push] }
      }
      const set = [...files].filter(
        ([path, { hash }]) => push?.left.has(path) || saved.files.get(path)?.hash === hash,
      )
      const gone = [...(push?.left ?? [])].flatMap(([path, hash]) => (hash === null ? path : []))
      return {
        files: withChanges(saved.files, set, gone),
        unclear: saved.unclear.filter(({ id }) => !settled.has(id)),
      }
    })
  }

  /**
   * Records a push before it is sent: whatever ends this run, the next one then knows that the
   * machine may have it.
   */
  doubt(left: Unclear['left']): Unclear {
    const push = { id: randomUUID(), left }
    this.#change(({ files, unclear }) => {
      const seen = new Set<string>()
      const different = unclear.filter((one) => {
        const text = JSON.stringify([...one.left].toSorted())
        return !seen.has(text) && seen.add(text)
      })
      // Kept beside the full number of others, so that withdrawing it brings all of them back.
      return { files, unclear: [...different.slice(-MOST_UNCLEAR), push] }
    })
    return push
  }

  /** The machine refused this push, so it changed nothing. */
  withdraw(push: Unclear): void {
    this.#change(({ files, unclear }) => ({
      files,
      unclear: unclear.filter(({ id }) => id !== push.id),
    }))
  }

  forget(): void {
    patiently(() => rmSync(this.#path, { force: true }))
    this.files = new Map()
    this.unclear = []
  }

  #read(): Known {
    let text: string
    try {
      text = patiently(() => readFileSync(this.#path, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return { files: new Map(), unclear: [] }
    }
    try {
      const saved = JSON.parse(text) as Saved
      if (saved.version !== VERSION) return { files: new Map(), unclear: [] }
      const { certain = {}, pushes = [] } = saved.unclear ?? {}
      const unclear = pushes.map(([id, left]) => ({ id, left: new Map(left) }))
      const rows = new Map(Object.entries(saved.files))
      for (const { left } of unclear) for (const path of left.keys()) rows.delete(path)
      for (const [path, row] of Object.entries(certain)) rows.set(path, row)
      const files = new Map(
        [...rows].map(([path, [hash, executable, size, modified]]) => [
          path,
          { hash, executable: executable === 1, size, modified },
        ]),
      )
      return { files, unclear }
    } catch {
      // Damaged: the machine is asked instead, and refuses anything that differs.
      return { files: new Map(), unclear: [] }
    }
  }

  /** Written beside the record and renamed, so a run that is killed here leaves the old one. */
  #write({ files, unclear }: Known): void {
    const rows: Record<string, Row> = Object.create(null)
    const certain: Record<string, Row> = Object.create(null)
    for (const { left } of unclear) for (const path of left.keys()) rows[path] = IN_DOUBT
    for (const [path, file] of files)
      (path in rows ? certain : rows)[path] = [
        file.hash,
        file.executable ? 1 : 0,
        file.size,
        file.modified,
      ]
    const next = `${this.#path}.${process.pid}`
    const saved = {
      version: VERSION,
      ...this.#about,
      files: rows,
      ...(unclear.length === 0
        ? {}
        : { unclear: { certain, pushes: unclear.map(({ id, left }) => [id, [...left]]) } }),
    } satisfies Saved & { root: string; machine: string }
    writeFileSync(next, JSON.stringify(saved), { mode: 0o600 })
    patiently(() => renameSync(next, this.#path))
  }

  /** Another run may have saved since this one read, so each change starts from the file. */
  #change(change: (saved: Known) => Known): void {
    mkdirSync(this.#folder, { recursive: true, mode: 0o700 })
    const lock = `${this.#path}.lock`
    while (!tryLock(lock, LOCK_STALE_MS)) pause(5)
    try {
      this.#write(change(this.#read()))
    } finally {
      patiently(() => unlock(lock))
    }
  }
}
