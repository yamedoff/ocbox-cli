import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * A mutable probe shared with the hoisted module mock: each entry consumes one
 * queued failure for the next `rename` call. Nothing else is mocked.
 */
const renameProbe = vi.hoisted(() => ({
  calls: [] as Array<{ readonly source: string; readonly destination: string }>,
  failures: [] as Array<{ readonly code: string }>,
  platform: 'linux' as NodeJS.Platform,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (source: string, destination: string) => {
      renameProbe.calls.push({ destination, source })
      const failure = renameProbe.failures.shift()
      if (failure === undefined) return actual.rename(source, destination)
      const error = new Error(`simulated ${failure.code} rename failure`)
      Object.assign(error, { code: failure.code })
      throw error
    },
  }
})

// The platform is a constant in `replaceFileAtomically`'s retry condition;
// replacing the getter is the only way to reach its Windows branch on Linux.
// This affects the mocked module's import of `process`, which is the same
// global the production helper reads.
Object.defineProperty(process, 'platform', {
  configurable: true,
  get: () => renameProbe.platform,
})

const { replaceFileAtomically } = await import('../../src/state/exclusive-file-lock.js')

const roots: string[] = []

afterEach(async () => {
  renameProbe.platform = 'linux'
  renameProbe.calls.length = 0
  renameProbe.failures.length = 0
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function tempFile(): Promise<{ source: string; destination: string }> {
  const root = await mkdtemp(join(tmpdir(), 'ocbox-sharing-retry-'))
  roots.push(root)
  const source = join(root, 'source.tmp')
  const destination = join(root, 'destination.json')
  await writeFile(source, '{"kept":true}\n')
  return { destination, source }
}

describe('bounded Windows sharing-violation retry in replaceFileAtomically', () => {
  it('retries EPERM, EBUSY and EACCES on win32 until the rename succeeds', async () => {
    renameProbe.platform = 'win32'
    renameProbe.failures.push({ code: 'EPERM' }, { code: 'EBUSY' }, { code: 'EACCES' })
    const { destination, source } = await tempFile()

    await replaceFileAtomically(source, destination)

    expect(await readFile(destination, 'utf8')).toBe('{"kept":true}\n')
    // Three rejected attempts and one success; every attempt targets the same
    // source and destination, so the replacement stayed a single atomic rename.
    expect(renameProbe.calls).toHaveLength(4)
    for (const call of renameProbe.calls) {
      expect(call.source).toBe(source)
      expect(call.destination).toBe(destination)
    }
  })

  it('gives up after the bounded attempt count instead of retrying forever', async () => {
    renameProbe.platform = 'win32'
    // The helper allows 100 retries (attempt 0..100) then throws the last one.
    for (let attempt = 0; attempt <= 100; attempt += 1) {
      renameProbe.failures.push({ code: 'EBUSY' })
    }
    const { destination, source } = await tempFile()

    await expect(replaceFileAtomically(source, destination)).rejects.toThrow(/EBUSY/)
    expect(renameProbe.calls).toHaveLength(101)
  })

  it('does not retry those codes on a non-Windows host', async () => {
    renameProbe.platform = 'linux'
    renameProbe.failures.push({ code: 'EPERM' })
    const { destination, source } = await tempFile()

    await expect(replaceFileAtomically(source, destination)).rejects.toThrow(/EPERM/)
    expect(renameProbe.calls).toHaveLength(1)
  })

  it('does not retry a code outside the sharing set on win32', async () => {
    renameProbe.platform = 'win32'
    renameProbe.failures.push({ code: 'EXDEV' })
    const { destination, source } = await tempFile()

    await expect(replaceFileAtomically(source, destination)).rejects.toThrow(/EXDEV/)
    expect(renameProbe.calls).toHaveLength(1)
  })
})
