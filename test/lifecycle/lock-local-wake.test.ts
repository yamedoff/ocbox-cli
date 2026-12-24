import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { ExclusiveFileLock } from '../../src/state/exclusive-file-lock.js'
import { deferred } from '../auth/doubles.js'

const directories: string[] = []

async function lockPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ocbox-local-wake-'))
  directories.push(directory)
  return join(directory, 'state.lock')
}

/** Polls so rarely that only a wake can hand the lock over inside a test. */
const lock = new ExclusiveFileLock({
  pollIntervalMilliseconds: 60_000,
  timeoutMilliseconds: 120_000,
  createCancelledError: () => new Error('test-cancelled'),
  createTimeoutError: () => new Error('test-timeout'),
})

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
  )
})

describe('a lock wanted twice in one process', () => {
  it('is handed over at the release, one holder at a time', async () => {
    const path = await lockPath()
    const release = deferred<void>()
    const order: string[] = []
    let holders = 0
    const first = lock.withLock(path, undefined, async () => {
      holders += 1
      await release.promise
      order.push('first')
      holders -= 1
    })
    const waiting = [1, 2, 3].map(async (id) => {
      await delay(50)
      await lock.withLock(path, undefined, async () => {
        holders += 1
        expect(holders).toBe(1)
        await delay(5)
        order.push(`waiter ${id}`)
        holders -= 1
      })
    })
    await delay(300)
    expect(order).toEqual([])
    release.resolve(undefined)
    await Promise.all([first, ...waiting])
    expect(order[0]).toBe('first')
    expect([...order].sort()).toEqual(['first', 'waiter 1', 'waiter 2', 'waiter 3'])
  }, 15_000)

  it('is handed over when the holder fails', async () => {
    const path = await lockPath()
    const release = deferred<void>()
    const first = lock.withLock(path, undefined, async () => {
      await release.promise
      throw new Error('holder failed')
    })
    const second = delay(50).then(() => lock.withLock(path, undefined, async () => 'ran'))
    await delay(300)
    release.resolve(undefined)
    await expect(first).rejects.toThrow('holder failed')
    await expect(second).resolves.toBe('ran')
  }, 15_000)

  it('still lets a waiter cancel', async () => {
    const path = await lockPath()
    const release = deferred<void>()
    const first = lock.withLock(path, undefined, () => release.promise)
    const cancel = new AbortController()
    const second = delay(50).then(() => lock.withLock(path, cancel.signal, async () => 'ran'))
    const refused = expect(second).rejects.toThrow('test-cancelled')
    await delay(300)
    cancel.abort()
    await refused
    release.resolve(undefined)
    await first
  }, 15_000)
})
