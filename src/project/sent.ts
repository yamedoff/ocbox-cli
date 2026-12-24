import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tryLock, unlock } from '../platform/file-lock.js'
import { resolveCurrentPlatformPaths } from '../platform/paths.js'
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

  constructor(folder: string, root: string, machine: string) {
    this.#folder = folder
    this.#about = { root, machine }
    this.#path = join(folder, `${key(machine)}.json`)
    this.files = this.#read()
  }

  /** Records what the machine now has. Another run of the same project may be saving too. */
  save(set: ReadonlyMap<string, SentFile>, removed: Iterable<string>): void {
    mkdirSync(this.#folder, { recursive: true, mode: 0o700 })
    this.#locked(() => {
      const files = new Map(this.#read())
      for (const path of removed) files.delete(path)
      for (const [path, { hash, executable, size, modified }] of set)
        files.set(path, { hash, executable, size, modified })
      this.#write(files)
    })
  }

  forget(): void {
    rmSync(this.#path, { force: true })
    this.files = new Map()
  }

  #read(): ReadonlyMap<string, SentFile> {
    try {
      const saved = JSON.parse(readFileSync(this.#path, 'utf8')) as {
        version: number
        files: Record<string, Row>
      }
      if (saved.version !== VERSION) return new Map()
      return new Map(
        Object.entries(saved.files).map(([path, [hash, executable, size, modified]]) => [
          path,
          { hash, executable: executable === 1, size, modified },
        ]),
      )
    } catch {
      // Missing or damaged: the machine is asked instead, and refuses anything that differs.
      return new Map()
    }
  }

  #write(files: ReadonlyMap<string, SentFile>): void {
    const rows: Record<string, Row> = Object.create(null)
    for (const [path, file] of files)
      rows[path] = [file.hash, file.executable ? 1 : 0, file.size, file.modified]
    const next = `${this.#path}.${process.pid}`
    writeFileSync(next, JSON.stringify({ version: VERSION, ...this.#about, files: rows }), {
      mode: 0o600,
    })
    renameSync(next, this.#path)
    this.files = files
  }

  #locked(action: () => void): void {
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
