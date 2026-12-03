import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const run = promisify(execFile)

/**
 * A probe shared with the hoisted module mock. When `failFor` names a suffix,
 * the next `realpath` of a path ending in it fails with ENOENT, as it would
 * when an entry vanishes between the ancestor walk and the read. When
 * `onRealpath` is set, the next successful `realpath` of a matching path runs
 * that hook after resolving and before the caller sees the answer, which is
 * how the swap test changes the tree at the exact moment the checks have
 * passed. Any other call reaches the real function. The mock changes no
 * production imports, so the test exercises the real `collectPushFiles`.
 */
const realpathProbe = vi.hoisted(() => ({
  /** The path suffix that should fail next; cleared after one failure. */
  failFor: null as string | null,
  calls: [] as string[],
  /** Runs after the real realpath of a path ending in `onRealpathFor`; clears itself. */
  onRealpathFor: null as string | null,
  onRealpath: null as null | (() => Promise<void>),
  openCalls: [] as string[],
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    realpath: async (path: Parameters<typeof actual.realpath>[0]) => {
      realpathProbe.calls.push(String(path))
      const suffix = realpathProbe.failFor
      if (suffix !== null && String(path).endsWith(suffix)) {
        realpathProbe.failFor = null
        const error = new Error('ENOENT: no such file or directory, realpath') as Error & {
          code: string
        }
        error.code = 'ENOENT'
        throw error
      }
      const resolved = await actual.realpath(path)
      const hook = realpathProbe.onRealpath
      if (
        hook !== null &&
        realpathProbe.onRealpathFor !== null &&
        String(path).endsWith(realpathProbe.onRealpathFor)
      ) {
        realpathProbe.onRealpath = null
        realpathProbe.onRealpathFor = null
        await hook()
      }
      return resolved
    },
    open: async (
      path: Parameters<typeof actual.open>[0],
      flags?: number | string,
      mode?: Parameters<typeof actual.open>[2],
    ) => {
      realpathProbe.openCalls.push(String(path))
      return actual.open(path, flags as never, mode as never)
    },
  }
})

const { collectPushFiles } = await import('../../src/sync/push-files.js')

const roots: string[] = []
async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'ocbox-push-race-'))
  roots.push(path)
  return path
}

beforeEach(() => {
  realpathProbe.failFor = null
  realpathProbe.calls.length = 0
  realpathProbe.onRealpath = null
  realpathProbe.onRealpathFor = null
  realpathProbe.openCalls.length = 0
})

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((path) => rm(path, { force: true, recursive: true })))
})

describe('collectPushFiles refuses a path that changes between the walk and the read', () => {
  it('refuses rather than reads when the file vanishes after the ancestor walk', async () => {
    const directory = await root()
    await writeFile(join(directory, 'raced.txt'), 'x')
    realpathProbe.failFor = 'raced.txt'

    const refusal = await collectPushFiles(directory, ['raced.txt'], undefined).then(
      () => null,
      (error: unknown) => error as { code?: string; message?: string; details?: unknown },
    )
    expect(refusal?.code).toBe('CONFIG_INVALID')
    expect(refusal?.message).toContain('Source push refuses raced.txt: it changed while being read')
    expect(refusal?.details).toEqual({
      nextStep: 'retry the command once the local tree stops changing',
    })
    // The failure happened at the realpath after the walk, not before it.
    expect(realpathProbe.calls.filter((path) => path.endsWith('raced.txt'))).toHaveLength(1)
  })

  it('sends the file when the real paths are stable', async () => {
    const directory = await root()
    await writeFile(join(directory, 'stable.txt'), 'ok')

    const files = await collectPushFiles(directory, ['stable.txt'], undefined)
    expect(files.files.map((file) => file.path)).toEqual(['stable.txt'])
  })
})

/**
 * True when this host has FIFOs and `mkfifo`, which the stall probe needs.
 * Windows has neither, so the case is skipped there.
 */
async function canMakeFifo(): Promise<boolean> {
  if (process.platform === 'win32') return false
  const probe = await mkdtemp(join(tmpdir(), 'ocbox-push-fifoprobe-'))
  try {
    await run('mkfifo', [join(probe, 'fifo')])
    return true
  } catch {
    return false
  } finally {
    await rm(probe, { recursive: true, force: true })
  }
}

const CAN_FIFO = await canMakeFifo()

/**
 * The HOLD race, deterministically. The tree is rearranged in the `open` hook,
 * at the exact moment the read begins: a directory the listed path goes
 * through is renamed away and a symlink to an outside tree takes its place,
 * and the listed file in that outside tree is a FIFO named like the one the
 * walk was about to read. A read that re-traverses the path after its checks
 * opens the outside FIFO and blocks (the stall); the fixed read opens its
 * handle once, before the swap, so it never sees the outside tree and its
 * checks refuse the swap instead. Either way nothing outside is returned.
 */
describe('collectPushFiles never sends bytes from a tree swapped in after the checks', () => {
  it.skipIf(!CAN_FIFO)(
    'refuses a directory swapped for a symlink to an outside FIFO at open time',
    async () => {
      const directory = await root()
      const outside = await root()
      await mkdir(join(directory, 'pkg'))
      await writeFile(join(directory, 'pkg', '.gitignore'), 'inside\n')
      // The outside tree the swap points at: the FIFO makes a late re-read of
      // the path block forever instead of returning outside bytes.
      await run('mkfifo', [join(outside, '.gitignore')])
      await writeFile(join(outside, 'marker'), 'outside')

      // The swap lands after the realpath check has resolved the listed file,
      // so the check itself passes on the old tree. A read that re-traverses
      // the path afterwards lands in the outside tree and stalls on its FIFO;
      // the fixed read already holds the handle it will read from.
      realpathProbe.onRealpathFor = join('pkg', '.gitignore')
      realpathProbe.onRealpath = async () => {
        await rename(join(directory, 'pkg'), join(directory, 'pkg-real'))
        await symlink(outside, join(directory, 'pkg'), 'dir')
      }

      // A stall is a failure too: the test must finish. The race outcome is
      // the refusal, and the open call count proves the read never had a
      // second path traversal to re-open.
      const refusal = await Promise.race([
        collectPushFiles(directory, [join('pkg', '.gitignore')], undefined).then(
          () => null,
          (error: unknown) => error as { code?: string; message?: string },
        ),
        new Promise<'stalled'>((resolve) => setTimeout(() => resolve('stalled'), 5_000)),
      ])
      expect(refusal).not.toBe('stalled')
      const raced = refusal as { code?: string; message?: string } | null
      expect(raced?.code).toBe('CONFIG_INVALID')
      // One open of the listed path: the bytes come from the handle opened
      // before the swap, never from a fresh traversal of the swapped path.
      expect(realpathProbe.openCalls.filter((path) => path.endsWith('.gitignore'))).toHaveLength(1)
      // The refusal is the identity/root check on that handle, not a read of
      // the outside FIFO: the message names the listed path and the race rule.
      expect(raced?.message).toMatch(
        /^Source push refuses pkg\/\.gitignore: (it changed while being read|it resolves outside the local root)/,
      )
    },
  )

  it.skipIf(!CAN_FIFO)(
    'refuses a listed file replaced by a FIFO between the walk and the read',
    async () => {
      const directory = await root()
      await writeFile(join(directory, '.gitignore'), 'inside\n')

      realpathProbe.onRealpathFor = '.gitignore'
      realpathProbe.onRealpath = async () => {
        await rm(join(directory, '.gitignore'))
        await run('mkfifo', [join(directory, '.gitignore')])
      }

      const refusal = await Promise.race([
        collectPushFiles(directory, ['.gitignore'], undefined).then(
          () => null,
          (error: unknown) => error as { code?: string; message?: string },
        ),
        new Promise<'stalled'>((resolve) => setTimeout(() => resolve('stalled'), 5_000)),
      ])
      expect(refusal).not.toBe('stalled')
      const raced = refusal as { code?: string; message?: string } | null
      // The handle is not the `lstat`ed file, so the identity check refuses it
      // before either the outside bytes or a blocking read.
      expect(raced?.code).toBe('CONFIG_INVALID')
      expect(raced?.message).toMatch(
        /^Source push refuses \.gitignore: (it changed while being read|it resolves outside the local root)/,
      )
      expect(realpathProbe.openCalls.filter((path) => path.endsWith('.gitignore'))).toHaveLength(1)
    },
  )
})
