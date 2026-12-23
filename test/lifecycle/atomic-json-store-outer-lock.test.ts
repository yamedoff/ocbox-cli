import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AtomicJsonStore,
  AtomicStoreCancelledError,
  AtomicStoreConflictError,
} from '../../src/lifecycle/atomic-json-store.js'
import { ExclusiveFileLock } from '../../src/state/exclusive-file-lock.js'

const ValueSchema = z.object({ value: z.number() })
const directories: string[] = []

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'ocbox-outer-lock-'))
  directories.push(directory)
  const path = join(directory, 'state.json')
  const store = new AtomicJsonStore(path, ValueSchema, {
    lockWaitMilliseconds: 500,
    pollIntervalMilliseconds: 5,
  })
  const hold = <Result>(action: () => Promise<Result>) =>
    new ExclusiveFileLock({
      createCancelledError: () => new Error('cancelled'),
      createTimeoutError: () => new Error('timeout'),
    }).withLock(`${path}.lock`, undefined, action)
  return { directory, hold, path, store }
}

describe('AtomicJsonStore.loadUnderOuterLock', () => {
  it('reads a whole file without taking the file lock', async () => {
    const { hold, store } = await setup()
    await store.update(
      () => ({ value: 0 }),
      () => ({ value: 7 }),
    )
    await hold(async () => {
      expect(await store.loadUnderOuterLock()).toEqual({ value: 7 })
      await expect(store.load()).rejects.toBeInstanceOf(AtomicStoreConflictError)
    })
  })

  it('asks the locked read again before it says a file is absent', async () => {
    const { directory, hold, store } = await setup()
    expect(await store.loadUnderOuterLock()).toBeNull()
    await hold(async () => {
      await expect(store.loadUnderOuterLock()).rejects.toBeInstanceOf(AtomicStoreConflictError)
    })
    expect(await readdir(directory)).toEqual([])
  })

  it('fails like the locked read on content that does not parse, and on a cancelled call', async () => {
    const { path, store } = await setup()
    await writeFile(path, '{"value":"seven"}')
    await expect(store.loadUnderOuterLock()).rejects.toBeInstanceOf(z.ZodError)
    await writeFile(path, '{"value":7}')
    await expect(store.loadUnderOuterLock(AbortSignal.abort())).rejects.toBeInstanceOf(
      AtomicStoreCancelledError,
    )
  })

  it('never sees a half-written file while another writer replaces it', async () => {
    const { store } = await setup()
    await store.update(
      () => ({ value: 0 }),
      () => ({ value: 0 }),
    )
    let writing = true
    const writes = (async () => {
      for (let value = 1; value <= 40; value += 1)
        await store.update(
          () => ({ value }),
          () => ({ value }),
        )
      writing = false
    })()
    let last = 0
    while (writing) {
      const seen = await store.loadUnderOuterLock()
      expect(seen?.value).toBeGreaterThanOrEqual(last)
      last = seen?.value ?? last
    }
    await writes
    expect(await store.loadUnderOuterLock()).toEqual({ value: 40 })
  })
})
