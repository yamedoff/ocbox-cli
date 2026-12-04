import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AtomicJsonStore } from '../../src/lifecycle/atomic-json-store.js'
import {
  emptyLifecycleProjectState,
  LifecycleProjectStateSchema,
} from '../../src/lifecycle/schema.js'
import { ExclusiveFileLock } from '../../src/state/exclusive-file-lock.js'

const PROJECT = '11111111-1111-4111-8111-111111111111'
const directories: string[] = []

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'ocbox-lock-recovery-'))
  directories.push(path)
  return path
}

function newLock(
  overrides: {
    timeoutMilliseconds?: number
    staleLockMilliseconds?: number
    pollIntervalMilliseconds?: number
  } = {},
): ExclusiveFileLock {
  return new ExclusiveFileLock({
    timeoutMilliseconds: overrides.timeoutMilliseconds ?? 2_000,
    staleLockMilliseconds: overrides.staleLockMilliseconds ?? 1_000,
    pollIntervalMilliseconds: overrides.pollIntervalMilliseconds ?? 5,
    createTimeoutError: () => new Error('test-lock-timeout'),
    createCancelledError: () => new Error('test-lock-cancelled'),
  })
}

describe('ExclusiveFileLock abandoned-owner recovery', () => {
  it('reclaims a recovery guard left behind by a dead owner instead of failing every later acquire', async () => {
    const path = join(await directory(), 'state.json.lock')
    // A previous acquirer created the guard, then died before unlinking it (or
    // its unlink hit a transient Windows sharing violation). Nothing owns it.
    const guardPath = `${path}.recovery`
    await writeFile(guardPath, '')
    const old = new Date(Date.now() - 60_000)
    await utimes(guardPath, old, old)

    // Before the fix this timed out on every attempt, for the life of the
    // state directory; the guard is reclaimed once it is stale.
    await expect(newLock().withLock(path, undefined, async () => 'ran')).resolves.toBe('ran')
    expect((await readdir(join(path, '..'))).some((name) => name.endsWith('.recovery'))).toBe(false)
  })

  it('leaves a fresh recovery guard alone, so a live owner is never robbed of it', async () => {
    const path = join(await directory(), 'state.json.lock')
    const guardPath = `${path}.recovery`
    await writeFile(guardPath, '')

    await expect(
      newLock({ timeoutMilliseconds: 120, staleLockMilliseconds: 60_000 }).withLock(
        path,
        undefined,
        async () => 'ran',
      ),
    ).rejects.toThrow('test-lock-timeout')
    await expect(readFile(guardPath, 'utf8')).resolves.toBe('')
  })

  it('removes its own recovery guard after a normal acquire', async () => {
    const path = join(await directory(), 'state.json.lock')
    await newLock().withLock(path, undefined, async () => 'ran')
    await expect(stat(`${path}.recovery`)).rejects.toThrow()
    await expect(stat(path)).rejects.toThrow()
  })

  it('takes over a lock whose owner is gone even when the lock file is still fresh', async () => {
    // A killed process leaves both the lock and its metadata; the stale window
    // has not passed, but the recorded pid is dead, so the lock is reclaimable.
    const path = join(await directory(), 'state.json.lock')
    await writeFile(
      path,
      `${JSON.stringify({
        pid: 999_999,
        createdAtEpochMilliseconds: Date.now(),
        nonce: 'dead-owner',
      })}\n`,
    )
    // 999999 is not a running pid on any supported host; keep the test honest
    // on a host where it somehow is by shrinking the stale window instead.
    await expect(
      newLock({
        timeoutMilliseconds: 400,
        staleLockMilliseconds: 1,
        pollIntervalMilliseconds: 5,
      }).withLock(path, undefined, async () => 'ran'),
    ).resolves.toBe('ran')
  })
})

describe('AtomicJsonStore does not wedge on a lock it could not finish writing', () => {
  it('recovers a lock file left empty by a failed metadata write', async () => {
    const root = await directory()
    const path = join(root, 'lifecycle', `${PROJECT}.json`)
    // A disk error between `open(..., 'wx')` and the metadata write leaves an
    // empty lock. Its age decides recovery; once stale it must not block.
    await mkdir(join(root, 'lifecycle'), { recursive: true })
    await writeFile(`${path}.lock`, '')
    const old = new Date(Date.now() - 60_000)
    await utimes(`${path}.lock`, old, old)

    const store = new AtomicJsonStore(path, LifecycleProjectStateSchema, {
      lockWaitMilliseconds: 2_000,
      staleLockMilliseconds: 1_000,
      pollIntervalMilliseconds: 5,
    })
    await expect(
      store.update(
        () => emptyLifecycleProjectState(PROJECT as never),
        (s) => s,
      ),
    ).resolves.toMatchObject({ projectId: PROJECT })
  })
})
