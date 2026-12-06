import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AtomicJsonStore } from '../../src/lifecycle/atomic-json-store.js'
import { ExclusiveFileLock } from '../../src/state/exclusive-file-lock.js'

/**
 * `updateGuarded` defers `initialize()` until the guard accepts, so a refusal
 * on a missing file leaves the file missing and never synthesizes a default.
 * These tests pin that order: refusal, guard failure and cancellation must all
 * leave the initializer and the mutation unrun, while an accepted missing file
 * still initializes exactly once and writes.
 */

const ValueSchema = z.object({ value: z.number() })
const directories: string[] = []

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

async function storePath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ocbox-guarded-store-'))
  directories.push(directory)
  return join(directory, 'state.json')
}

function newStore(path: string): AtomicJsonStore<{ value: number }> {
  return new AtomicJsonStore(path, ValueSchema, {
    lockWaitMilliseconds: 2_000,
    pollIntervalMilliseconds: 5,
  })
}

describe('AtomicJsonStore.updateGuarded', () => {
  it('does not initialize, mutate or write when the guard refuses a missing file', async () => {
    const path = await storePath()
    const store = newStore(path)
    let initializeCalls = 0
    let mutateCalls = 0
    const result = await store.updateGuarded(
      () => {
        initializeCalls += 1
        return { value: 1 }
      },
      async () => ({ proceed: false }),
      (current) => {
        mutateCalls += 1
        return { value: current.value + 1 }
      },
    )
    expect(result).toEqual({ applied: false })
    expect(initializeCalls).toBe(0)
    expect(mutateCalls).toBe(0)
    // The file was never created.
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
    // The lock was released: a second guarded update can acquire it.
    const second = await store.updateGuarded(
      () => ({ value: 1 }),
      async () => ({ proceed: false }),
      (current) => current,
    )
    expect(second).toEqual({ applied: false })
  })

  it('does not initialize or mutate when the guard throws', async () => {
    const path = await storePath()
    const store = newStore(path)
    let initializeCalls = 0
    let mutateCalls = 0
    await expect(
      store.updateGuarded(
        () => {
          initializeCalls += 1
          return { value: 1 }
        },
        async () => {
          throw new Error('guard failed')
        },
        (current) => {
          mutateCalls += 1
          return current
        },
      ),
    ).rejects.toThrow('guard failed')
    expect(initializeCalls).toBe(0)
    expect(mutateCalls).toBe(0)
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not initialize or mutate when the lock wait is cancelled', async () => {
    const path = await storePath()
    const store = newStore(path)
    const lock = new ExclusiveFileLock({
      timeoutMilliseconds: 2_000,
      pollIntervalMilliseconds: 5,
      createTimeoutError: () => new Error('test-lock-timeout'),
      createCancelledError: () => new Error('test-lock-cancelled'),
    })
    const release = Promise.withResolvers<void>()
    const held = lock.withLock(`${path}.lock`, undefined, () => release.promise)
    let initializeCalls = 0
    let mutateCalls = 0
    const controller = new AbortController()
    const pending = store.updateGuarded(
      () => {
        initializeCalls += 1
        return { value: 1 }
      },
      async () => ({ proceed: true, value: undefined }),
      (current) => {
        mutateCalls += 1
        return current
      },
      controller.signal,
    )
    controller.abort()
    await expect(pending).rejects.toBeTruthy()
    release.resolve()
    await held
    expect(initializeCalls).toBe(0)
    expect(mutateCalls).toBe(0)
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('initializes exactly once and writes when the guard accepts a missing file', async () => {
    const path = await storePath()
    const store = newStore(path)
    let initializeCalls = 0
    let mutateCalls = 0
    const result = await store.updateGuarded(
      () => {
        initializeCalls += 1
        return { value: 1 }
      },
      async () => ({ proceed: true, value: 10 }),
      (current, increment) => {
        mutateCalls += 1
        return { value: current.value + increment }
      },
    )
    expect(result).toEqual({ applied: true, value: { value: 11 } })
    expect(initializeCalls).toBe(1)
    expect(mutateCalls).toBe(1)
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ value: 11 })
  })

  it('reads existing state before the guard and does not initialize it', async () => {
    const path = await storePath()
    const store = newStore(path)
    // Seed a real value through the ordinary update path.
    await store.update(
      () => ({ value: 0 }),
      () => ({ value: 5 }),
    )
    let initializeCalls = 0
    let seen: number | undefined
    const result = await store.updateGuarded(
      () => {
        initializeCalls += 1
        return { value: 0 }
      },
      async () => ({ proceed: true, value: undefined }),
      (current) => {
        seen = current.value
        return { value: current.value + 1 }
      },
    )
    expect(result).toEqual({ applied: true, value: { value: 6 } })
    expect(initializeCalls).toBe(0)
    expect(seen).toBe(5)
  })
})
