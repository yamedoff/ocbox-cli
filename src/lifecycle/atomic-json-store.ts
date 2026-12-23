import { randomUUID } from 'node:crypto'
import { access, chmod, open, readFile, rm } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { z } from 'zod'
import { ExclusiveFileLock, replaceFileAtomically } from '../state/exclusive-file-lock.js'

// Bounded retry for transient Windows sharing violations during delete.
const DELETE_RETRY_ATTEMPTS = 100

export interface AtomicJsonStoreOptions {
  readonly lockWaitMilliseconds?: number
  readonly staleLockMilliseconds?: number
  readonly pollIntervalMilliseconds?: number
  readonly now?: () => number
  readonly createNonce?: () => string
  readonly processId?: number
  readonly isProcessAlive?: (processId: number) => boolean
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error
    ? String(error.code)
    : undefined
}

async function syncDirectory(path: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(path, 'r')
    await handle.sync()
  } catch (error) {
    if (!['EACCES', 'EINVAL', 'EISDIR', 'ENOSYS', 'EPERM'].includes(errorCode(error) ?? '')) {
      throw error
    }
  } finally {
    await handle?.close()
  }
}

export class AtomicStoreConflictError extends Error {
  constructor() {
    super('Another process is updating this state')
    this.name = 'AtomicStoreConflictError'
  }
}

export class AtomicStoreCancelledError extends Error {
  constructor() {
    super('State lock wait was cancelled')
    this.name = 'AtomicStoreCancelledError'
  }
}

/** Schema-validating atomic JSON repository backed by the shared file lock. */
export class AtomicJsonStore<Value> {
  readonly #path: string
  readonly #schema: z.ZodType<Value>
  readonly #lock: ExclusiveFileLock
  readonly #createNonce: () => string
  readonly #processId: number

  constructor(path: string, schema: z.ZodType<Value>, options: AtomicJsonStoreOptions = {}) {
    if (!isAbsolute(path)) throw new TypeError('Atomic JSON store path must be absolute')
    this.#path = path
    this.#schema = schema
    this.#createNonce = options.createNonce ?? randomUUID
    this.#processId = options.processId ?? process.pid
    this.#lock = new ExclusiveFileLock({
      createNonce: this.#createNonce,
      processId: this.#processId,
      createTimeoutError: () => new AtomicStoreConflictError(),
      createCancelledError: () => new AtomicStoreCancelledError(),
      ...(options.lockWaitMilliseconds === undefined
        ? {}
        : { timeoutMilliseconds: options.lockWaitMilliseconds }),
      ...(options.staleLockMilliseconds === undefined
        ? {}
        : { staleLockMilliseconds: options.staleLockMilliseconds }),
      ...(options.pollIntervalMilliseconds === undefined
        ? {}
        : { pollIntervalMilliseconds: options.pollIntervalMilliseconds }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.isProcessAlive === undefined ? {} : { isProcessAlive: options.isProcessAlive }),
    })
  }

  /**
   * Reads through the same lock as writes. This prevents Windows readers from
   * transiently holding the destination open during an atomic replacement.
   */
  async load(signal?: AbortSignal): Promise<Value | null> {
    return this.#lock.withLock(`${this.#path}.lock`, signal, () => this.#read())
  }

  /**
   * One read without the file lock, for a caller that already holds an outer
   * lock around the state this file belongs to. A replacement is one rename, so
   * the file is always whole, whoever writes it. Anything but a clean read (an absent file, a
   * Windows sharing violation, content that does not parse) is not an answer
   * here: it is asked again through the locked `load`, which decides.
   */
  async loadUnderOuterLock(signal?: AbortSignal): Promise<Value | null> {
    if (signal?.aborted !== true) {
      try {
        return this.#schema.parse(JSON.parse(await readFile(this.#path, 'utf8')))
      } catch {
        // Fall through to the locked read.
      }
    }
    return this.load(signal)
  }

  async #read(): Promise<Value | null> {
    try {
      return this.#schema.parse(JSON.parse(await readFile(this.#path, 'utf8')))
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null
      throw error
    }
  }

  async update(
    initialize: () => Value,
    mutate: (current: Value) => Value,
    signal?: AbortSignal,
  ): Promise<Value> {
    return this.#lock.withLock(`${this.#path}.lock`, signal, async () => {
      const current = (await this.#read()) ?? this.#schema.parse(initialize())
      const next = this.#schema.parse(mutate(current))
      await this.#write(next)
      return next
    })
  }

  /**
   * A guarded update for a caller whose mutation depends on state outside this
   * file (an account boundary, a live login). The guard runs after the lock is
   * acquired and after the file is read, and its result is checked
   * synchronously in the same tick as the mutation: no await separates the
   * guard's decision from the write.
   *
   * A refusal is a discriminated result with no value: nothing is initialized,
   * mutated or written, so a missing file stays missing and the caller cannot
   * mistake a synthesized default for real state. `initialize` runs only after
   * the guard accepts and only when the file is absent, exactly once.
   *
   * The guard itself may await (it may re-read another store), but that await
   * happens before the mutation, never between the check and the write. A
   * caller that needs a check against live state must do the awaiting inside
   * the guard, not before calling this method.
   */
  async updateGuarded<Guard>(
    initialize: () => Value,
    guard: () => Promise<
      { readonly proceed: true; readonly value: Guard } | { readonly proceed: false }
    >,
    mutate: (current: Value, guard: Guard) => Value,
    signal?: AbortSignal,
  ): Promise<{ readonly applied: true; readonly value: Value } | { readonly applied: false }> {
    return this.#lock.withLock(`${this.#path}.lock`, signal, async () => {
      // Read the file before the guard so a guard can inspect current state,
      // but do not synthesize a default yet: a refusal must leave a missing
      // file missing and must not run the initializer at all.
      const stored = await this.#read()
      const decision = await guard()
      if (!decision.proceed) return { applied: false }
      const current = stored ?? this.#schema.parse(initialize())
      const next = this.#schema.parse(mutate(current, decision.value))
      await this.#write(next)
      return { applied: true, value: next }
    })
  }

  /**
   * Removes the underlying file under the same cross-process lock used by
   * load/update, so a reader never sees the file vanish mid-replacement and a
   * writer never resurrects it after a concurrent delete. On Windows,
   * ReplaceFileAtomically keeps the destination open briefly, so a transient
   * sharing violation is retried with backoff; the delete only reports success
   * once the file's absence has been confirmed, never after a swallowed error.
   */
  async delete(signal?: AbortSignal): Promise<void> {
    await this.#lock.withLock(`${this.#path}.lock`, signal, async () => {
      const retryable = ['EACCES', 'EBUSY', 'EPERM']
      for (let attempt = 0; ; attempt += 1) {
        if (signal?.aborted === true) throw new AtomicStoreCancelledError()
        try {
          await rm(this.#path, { force: true })
          await syncDirectory(dirname(this.#path))
          // Windows `rm` can fail transiently with EACCES/EBUSY/EPERM while
          // another handle holds the destination; absence is verified so a
          // silently retained file can never be reported as cleared.
          try {
            await access(this.#path)
          } catch (error) {
            if (errorCode(error) === 'ENOENT') return
            throw error
          }
          // `rm({force:true})` reported success but the destination is still
          // present. Treat that as contention and retry instead of claiming a
          // credential-bearing metadata file was cleared.
          throw Object.assign(new Error('State file remained after deletion'), { code: 'EBUSY' })
        } catch (error) {
          if (errorCode(error) === 'ENOENT') return
          if (retryable.includes(errorCode(error) ?? '') && attempt < DELETE_RETRY_ATTEMPTS) {
            try {
              await delay(Math.min(5 * (attempt + 1), 50), undefined, { signal })
            } catch {
              throw new AtomicStoreCancelledError()
            }
            continue
          }
          throw error
        }
      }
    })
  }

  async #write(value: Value): Promise<void> {
    const directory = dirname(this.#path)
    const temporary = `${this.#path}.tmp.${this.#processId}.${this.#createNonce()}`
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(temporary, 'wx', 0o600)
      await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8')
      await handle.sync()
      await handle.close()
      handle = undefined
      if (process.platform !== 'win32') await chmod(temporary, 0o600)
      await replaceFileAtomically(temporary, this.#path)
      await syncDirectory(directory)
    } catch (error) {
      await handle?.close()
      await rm(temporary, { force: true })
      throw error
    }
  }
}
