import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A probe shared with the hoisted module mock. When `failFor` names a suffix,
 * the next `realpath` of a path ending in it fails with ENOENT, as it would
 * when an entry vanishes between the ancestor walk and the read. Any other
 * call reaches the real `realpath`. The mock changes no production imports, so
 * the test exercises the real `collectPushFiles`.
 */
const realpathProbe = vi.hoisted(() => ({
  /** The path suffix that should fail next; cleared after one failure. */
  failFor: null as string | null,
  calls: [] as string[],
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
      return actual.realpath(path)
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
