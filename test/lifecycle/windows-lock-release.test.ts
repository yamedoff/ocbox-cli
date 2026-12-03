import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * Windows can report a transient sharing violation when this process removes
 * the lock file it just wrote (an antivirus scanner still holds the handle).
 * Release used to throw that error out of the `finally`, leaving a lock owned
 * by this still-live pid, which stale recovery (rightly) refuses to take — so
 * every later command failed with a conflict. These tests drive the real
 * `AtomicJsonStore` while `unlink` fails once with EPERM.
 */
const unlinkProbe = vi.hoisted(() => ({
  failuresLeft: 0,
  platform: 'linux' as NodeJS.Platform,
  lockUnlinks: 0,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    unlink: async (path: string) => {
      if (String(path).endsWith('.json.lock')) {
        unlinkProbe.lockUnlinks += 1
        if (unlinkProbe.failuresLeft > 0) {
          unlinkProbe.failuresLeft -= 1
          const error: Error & { code?: string } = new Error('simulated sharing violation')
          error.code = 'EPERM'
          throw error
        }
      }
      return actual.unlink(path)
    },
  }
})

// The retry condition reads `process.platform`, which is a constant on this
// host; replace the getter so the Windows branch is reachable from Linux. This
// is the same technique `windows-sharing-retry.test.ts` already uses.
Object.defineProperty(process, 'platform', {
  configurable: true,
  get: () => unlinkProbe.platform,
})

import { AtomicJsonStore } from '../../src/lifecycle/atomic-json-store.js'
import {
  emptyLifecycleProjectState,
  LifecycleProjectStateSchema,
  type LifecycleProjectState,
} from '../../src/lifecycle/schema.js'

const PROJECT = '11111111-1111-4111-8111-111111111111'
const directories: string[] = []

afterEach(async () => {
  unlinkProbe.failuresLeft = 0
  unlinkProbe.lockUnlinks = 0
  unlinkProbe.platform = 'linux'
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

function emptyState(): LifecycleProjectState {
  return emptyLifecycleProjectState(PROJECT as never)
}

async function store(): Promise<{ value: AtomicJsonStore<LifecycleProjectState> }> {
  const root = await mkdtemp(join(tmpdir(), 'ocbox-lock-release-'))
  directories.push(root)
  await mkdir(join(root, 'lifecycle'), { recursive: true })
  return {
    value: new AtomicJsonStore(
      join(root, 'lifecycle', `${PROJECT}.json`),
      LifecycleProjectStateSchema,
      {
        lockWaitMilliseconds: 1_000,
        pollIntervalMilliseconds: 5,
        staleLockMilliseconds: 60_000,
      },
    ),
  }
}

describe('lock release under a Windows sharing violation', () => {
  it('retries the unlink so a lock this pid still owns does not block the next update', async () => {
    unlinkProbe.platform = 'win32'
    const { value } = await store()
    await value.update(emptyState, (state) => state)

    // The first release hits one transient EPERM; the retry removes the lock.
    unlinkProbe.failuresLeft = 1
    await expect(value.update(emptyState, (state) => state)).resolves.toMatchObject({
      projectId: PROJECT,
    })
    expect(unlinkProbe.lockUnlinks).toBeGreaterThanOrEqual(2)
  })

  it('still reports the release failure after the bounded retry, never silently succeeding', async () => {
    unlinkProbe.platform = 'win32'
    const { value } = await store()
    await value.update(emptyState, (state) => state)

    unlinkProbe.failuresLeft = 1_000
    await expect(value.update(emptyState, (state) => state)).rejects.toThrow(
      /simulated sharing violation/,
    )
  })
})
