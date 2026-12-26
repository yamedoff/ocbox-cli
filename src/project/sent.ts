import { createHash } from 'node:crypto'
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

/** What a push without an answer would have left at each path it named; null for no file. */
export type Unclear = ReadonlyMap<string, Hash | null>
/** More of them in a row than this, and the oldest is no longer considered. */
const MOST_UNCLEAR = 4

type Row = [hash: string, executable: 0 | 1, size: number, modified: number]

/**
 * The files one machine got from this project. It is the third side of the comparison: without
 * it, a difference between here and there does not say who made the edit.
 */
export class SentFiles {
  readonly #path: string
  readonly #folder: string
  readonly #about: { readonly root: string; readonly machine: string }
  files: ReadonlyMap<string, SentFile>
  /** The pushes since then whose outcome is not known, oldest first. */
  unclear: readonly Unclear[]

  constructor(folder: string, root: string, machine: string) {
    this.#folder = folder
    this.#about = { root, machine }
    this.#path = join(folder, `${key(machine)}.json`)
    ;({ files: this.files, unclear: this.unclear } = this.#read())
  }

  /**
   * Records what the machine now has. Another run of the same project may be saving too. `settled`:
   * this also answers what became of the unclear pushes.
   */
  save(set: ReadonlyMap<string, SentFile>, removed: Iterable<string>, settled = false): void {
    this.#locked(() => {
      const saved = this.#read()
      const files = new Map(saved.files)
      for (const path of removed) files.delete(path)
      for (const [path, { hash, executable, size, modified }] of set)
        files.set(path, { hash, executable, size, modified })
      this.#write(files, settled ? [] : saved.unclear)
    })
  }

  /** Records a push whose outcome is not known. */
  doubt(push: Unclear): void {
    this.#locked(() => {
      const { files, unclear } = this.#read()
      this.#write(files, [...unclear, push].slice(-MOST_UNCLEAR))
    })
  }

  forget(): void {
    rmSync(this.#path, { force: true })
    this.files = new Map()
    this.unclear = []
  }

  #read(): { files: ReadonlyMap<string, SentFile>; unclear: readonly Unclear[] } {
    try {
      const saved = JSON.parse(readFileSync(this.#path, 'utf8')) as {
        version: number
        files: Record<string, Row>
        unclear?: [string, Hash | null][][]
      }
      if (saved.version !== VERSION) return { files: new Map(), unclear: [] }
      const files = new Map(
        Object.entries(saved.files).map(([path, [hash, executable, size, modified]]) => [
          path,
          { hash, executable: executable === 1, size, modified },
        ]),
      )
      return { files, unclear: (saved.unclear ?? []).map((push) => new Map(push)) }
    } catch {
      // Missing or damaged: the machine is asked instead, and refuses anything that differs.
      return { files: new Map(), unclear: [] }
    }
  }

  #write(files: ReadonlyMap<string, SentFile>, unclear: readonly Unclear[]): void {
    const rows: Record<string, Row> = Object.create(null)
    for (const [path, file] of files)
      rows[path] = [file.hash, file.executable ? 1 : 0, file.size, file.modified]
    const next = `${this.#path}.${process.pid}`
    const saved = {
      version: VERSION,
      ...this.#about,
      files: rows,
      ...(unclear.length === 0 ? {} : { unclear: unclear.map((push) => [...push]) }),
    }
    writeFileSync(next, JSON.stringify(saved), { mode: 0o600 })
    renameSync(next, this.#path)
    this.files = files
    this.unclear = unclear
  }

  #locked(action: () => void): void {
    mkdirSync(this.#folder, { recursive: true, mode: 0o700 })
    const lock = `${this.#path}.lock`
    while (!tryLock(lock, LOCK_STALE_MS))
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    try {
      action()
    } finally {
      unlock(lock)
    }
  }
}
