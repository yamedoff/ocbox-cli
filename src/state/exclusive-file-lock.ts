import { randomUUID } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, rm, stat, unlink } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

interface LockMetadata {
  readonly pid: number
  readonly createdAtEpochMilliseconds: number
  readonly nonce: string
}

type LockAttemptResult =
  | { readonly kind: 'acquired'; readonly nonce: string }
  | { readonly kind: 'contended' }
  | { readonly kind: 'retry' }

export interface ExclusiveFileLockOptions {
  readonly timeoutMilliseconds?: number
  readonly staleLockMilliseconds?: number
  readonly pollIntervalMilliseconds?: number
  readonly now?: () => number
  readonly createNonce?: () => string
  readonly processId?: number
  readonly isProcessAlive?: (processId: number) => boolean
  readonly createTimeoutError: () => Error
  readonly createCancelledError: () => Error
}

/** Waiters in this process, by lock path, to wake when this process releases that lock. */
const localWaiters = new Map<string, Set<() => void>>()

function wakeLocalWaiters(path: string): void {
  for (const wake of [...(localWaiters.get(path) ?? [])]) wake()
}

/**
 * Waits one poll interval, or less when this process releases the lock first.
 * Another process gives no such signal, so its release is found by the poll.
 */
async function waitForRelease(
  path: string,
  milliseconds: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const woken = new AbortController()
  const wake = (): void => woken.abort()
  const waiters = localWaiters.get(path) ?? new Set<() => void>()
  localWaiters.set(path, waiters.add(wake))
  try {
    const either = signal === undefined ? woken.signal : AbortSignal.any([signal, woken.signal])
    await delay(milliseconds, undefined, { signal: either })
  } catch (error) {
    if (signal?.aborted === true || !woken.signal.aborted) throw error
  } finally {
    waiters.delete(wake)
    if (waiters.size === 0) localWaiters.delete(path)
  }
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error
    ? String(error.code)
    : undefined
}

function defaultProcessAlive(processId: number): boolean {
  try {
    process.kill(processId, 0)
    return true
  } catch (error) {
    return errorCode(error) === 'EPERM'
  }
}

const SHARING_VIOLATION_CODES = new Set(['EACCES', 'EBUSY', 'EPERM'])
const SHARING_RETRY_ATTEMPTS = 100

function isSharingViolation(error: unknown): boolean {
  return process.platform === 'win32' && SHARING_VIOLATION_CODES.has(errorCode(error) ?? '')
}

/**
 * Windows reports EPERM, EBUSY or EACCES while another handle (an antivirus
 * scanner, an indexer, a concurrent reader) still holds a file open, even one
 * this process just wrote and closed. Retry those codes with backoff for a
 * bounded period; every other error, and every error off Windows, is thrown at
 * once, so a genuine permission problem cannot spin forever.
 *
 * Only use this for operations on a path that already exists (unlink, rename,
 * remove). An exclusive create (`flag: 'wx'`) must not retry EPERM: on Windows
 * that code reports ordinary contention, and retrying would turn every wait
 * into seconds of backoff.
 */
async function withSharingRetry<Result>(operation: () => Promise<Result>): Promise<Result> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      if (!isSharingViolation(error) || attempt >= SHARING_RETRY_ATTEMPTS) throw error
      await delay(Math.min(5 * (attempt + 1), 50))
    }
  }
}

/** Retries Windows sharing violations while retaining atomic rename semantics. */
export async function replaceFileAtomically(source: string, destination: string): Promise<void> {
  // Antivirus scanners and concurrent readers may keep the destination open
  // briefly on Windows. Keep the replacement atomic and retry for a bounded
  // period instead of falling back to delete-and-move.
  await withSharingRetry(() => rename(source, destination))
}

/**
 * Cross-process exclusive file lock with bounded, cancellation-aware waiting.
 * Stale-owner recovery is itself serialized so a reaper cannot remove a newly
 * acquired lock. A guard abandoned by a dead or crashed owner is reclaimed
 * once it is older than the stale window, so one failed cleanup cannot wedge
 * the lock for the life of the state directory.
 */
export class ExclusiveFileLock {
  readonly #timeoutMilliseconds: number
  readonly #staleLockMilliseconds: number
  readonly #pollIntervalMilliseconds: number
  readonly #now: () => number
  readonly #createNonce: () => string
  readonly #processId: number
  readonly #isProcessAlive: (processId: number) => boolean
  readonly #createTimeoutError: () => Error
  readonly #createCancelledError: () => Error

  constructor(options: ExclusiveFileLockOptions) {
    this.#timeoutMilliseconds = options.timeoutMilliseconds ?? 5_000
    this.#staleLockMilliseconds = options.staleLockMilliseconds ?? 30_000
    this.#pollIntervalMilliseconds = options.pollIntervalMilliseconds ?? 25
    this.#now = options.now ?? Date.now
    this.#createNonce = options.createNonce ?? randomUUID
    this.#processId = options.processId ?? process.pid
    this.#isProcessAlive = options.isProcessAlive ?? defaultProcessAlive
    this.#createTimeoutError = options.createTimeoutError
    this.#createCancelledError = options.createCancelledError
  }

  async withLock<Result>(
    path: string,
    signal: AbortSignal | undefined,
    action: () => Promise<Result>,
  ): Promise<Result> {
    if (!isAbsolute(path)) throw new TypeError('Lock path must be absolute')
    const directory = dirname(path)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') await chmod(directory, 0o700)
    const nonce = await this.#acquire(path, signal)
    try {
      return await action()
    } finally {
      try {
        await this.#release(path, nonce)
      } finally {
        wakeLocalWaiters(path)
      }
    }
  }

  async #acquire(path: string, signal: AbortSignal | undefined): Promise<string> {
    const startedAt = this.#now()
    while (true) {
      if (signal?.aborted === true) throw this.#createCancelledError()
      const attempt = await this.#attemptAcquireUnderRecoveryGuard(path)
      if (attempt.kind === 'acquired') return attempt.nonce
      if (attempt.kind === 'retry') continue
      if (this.#now() - startedAt >= this.#timeoutMilliseconds) {
        throw this.#createTimeoutError()
      }
      try {
        await waitForRelease(path, this.#pollIntervalMilliseconds, signal)
      } catch {
        throw this.#createCancelledError()
      }
    }
  }

  async #attemptAcquireUnderRecoveryGuard(path: string): Promise<LockAttemptResult> {
    const guardPath = `${path}.recovery`
    let guard: Awaited<ReturnType<typeof open>> | undefined
    try {
      guard = await open(guardPath, 'wx', 0o600)
    } catch (error) {
      if (
        errorCode(error) === 'EEXIST' ||
        (process.platform === 'win32' && errorCode(error) === 'EPERM')
      ) {
        // A live owner holds the guard only for the few milliseconds it takes
        // to create the lock; one older than the stale window was abandoned
        // (its owner died, or its unlink hit a sharing violation). Reclaiming
        // it here keeps a single failed unlink from failing every later
        // acquire for the life of the state directory.
        return {
          kind: (await this.#recoverAbandonedRecoveryGuard(guardPath)) ? 'retry' : 'contended',
        }
      }
      throw error
    }

    try {
      const nonce = this.#createNonce()
      const metadata: LockMetadata = {
        pid: this.#processId,
        createdAtEpochMilliseconds: this.#now(),
        nonce,
      }
      let handle: Awaited<ReturnType<typeof open>> | undefined
      let created = false
      try {
        handle = await open(path, 'wx', 0o600)
        // Only a lock this attempt created through `wx` may be removed below;
        // an EEXIST means another owner holds it and it must never be touched.
        created = true
        await handle.writeFile(`${JSON.stringify(metadata)}\n`, 'utf8')
        await handle.sync()
        await handle.close()
        handle = undefined
        return { kind: 'acquired', nonce }
      } catch (error) {
        await handle?.close()
        // A lock file this attempt created but could not finish writing (a
        // disk error, not a crash, reaches here) would otherwise sit until the
        // stale window passes; remove it now so the next waiter does not wait
        // out 30 s for a lock that was never held. If removal fails too, fall
        // back to stale recovery instead of masking the original error.
        if (created) {
          try {
            await withSharingRetry(() => unlink(path))
          } catch {
            // Fall through to the original error.
          }
        }
        if (
          errorCode(error) !== 'EEXIST' &&
          !(process.platform === 'win32' && errorCode(error) === 'EPERM')
        ) {
          throw error
        }
        return (await this.#recoverStaleLockExclusively(path))
          ? { kind: 'retry' }
          : { kind: 'contended' }
      }
    } finally {
      await guard?.close()
      try {
        await withSharingRetry(() => unlink(guardPath))
      } catch {
        // A guard that could not be removed is reclaimed by the age test on a
        // later acquire (`#recoverAbandonedRecoveryGuard`), so it no longer
        // wedges the lock. The lifecycle operation that just completed is
        // reported instead of being masked by this cleanup error.
      }
    }
  }

  /**
   * Removes a recovery guard older than the stale window. A live owner holds
   * the guard only while it creates and writes the lock file, so an old guard
   * belongs to an owner that died or failed to unlink it. Taking a hung
   * owner's guard cannot create two lock owners: the lock itself is created
   * with `wx`, which admits exactly one, and the guard only serializes stale
   * recovery.
   */
  async #recoverAbandonedRecoveryGuard(guardPath: string): Promise<boolean> {
    try {
      const guardStat = await stat(guardPath)
      if (this.#now() - guardStat.mtimeMs < this.#staleLockMilliseconds) return false
      await withSharingRetry(() => unlink(guardPath))
      return true
    } catch (error) {
      // ENOENT: another waiter reclaimed it first, so trying again is correct.
      return errorCode(error) === 'ENOENT'
    }
  }

  async #recoverStaleLockExclusively(path: string): Promise<boolean> {
    let metadata: LockMetadata | undefined
    let lockStat: Awaited<ReturnType<typeof stat>>
    try {
      lockStat = await stat(path)
      const candidate: unknown = JSON.parse(await readFile(path, 'utf8'))
      if (
        candidate !== null &&
        typeof candidate === 'object' &&
        'pid' in candidate &&
        'createdAtEpochMilliseconds' in candidate &&
        'nonce' in candidate &&
        typeof candidate.pid === 'number' &&
        Number.isSafeInteger(candidate.pid) &&
        candidate.pid > 0 &&
        typeof candidate.createdAtEpochMilliseconds === 'number' &&
        typeof candidate.nonce === 'string'
      ) {
        metadata = candidate as LockMetadata
      }
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return true
      try {
        lockStat = await stat(path)
      } catch (statError) {
        if (errorCode(statError) === 'ENOENT') return true
        throw statError
      }
    }

    if (this.#now() - lockStat.mtimeMs < this.#staleLockMilliseconds) return false
    if (metadata !== undefined && this.#isProcessAlive(metadata.pid)) return false

    const stalePath = `${path}.stale.${this.#createNonce()}`
    try {
      await withSharingRetry(() => rename(path, stalePath))
      await withSharingRetry(() => rm(stalePath, { force: true }))
      return true
    } catch (error) {
      return errorCode(error) === 'ENOENT'
    }
  }

  async #release(path: string, nonce: string): Promise<void> {
    try {
      const owner: unknown = JSON.parse(await withSharingRetry(() => readFile(path, 'utf8')))
      if (
        owner !== null &&
        typeof owner === 'object' &&
        'nonce' in owner &&
        owner.nonce === nonce
      ) {
        // A transient Windows sharing violation here used to throw out of the
        // `finally` and leave a lock owned by this still-running pid, which
        // stale recovery (rightly) refuses to take. Retry instead; a removal
        // that still fails leaves the owner metadata for recovery, and the
        // retry bound stops a genuine permission error from hanging.
        await withSharingRetry(() => unlink(path))
      }
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error
    }
  }
}
