import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A mutable probe shared with the hoisted module mock. Each entry consumes one
 * queued failure for the next `rename` call; an unconsumed queue means the
 * real rename runs. The mock never changes which module the production code
 * imports, so the test exercises the real `moveIntoAccountDirectory`.
 */
const renameProbe = vi.hoisted(() => ({
  calls: [] as Array<{ readonly source: string; readonly destination: string }>,
  failures: [] as Array<{ readonly code: string }>,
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

const { moveIntoAccountDirectory } = await import('../../src/lifecycle/account-claim.js')

const roots: string[] = []

beforeEach(() => {
  renameProbe.calls.length = 0
  renameProbe.failures.length = 0
})

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ocbox-move-claim-'))
  roots.push(root)
  return root
}

describe('moving legacy state into the account directory', () => {
  it('moves a file with one rename and leaves no claim temporary behind', async () => {
    const root = await tempRoot()
    const source = join(root, 'state', 'lifecycle', 'project.json')
    const destination = join(root, 'state', 'accounts', 'a'.repeat(32), 'lifecycle', 'project.json')
    await mkdir(join(root, 'state', 'lifecycle'), { recursive: true })
    await writeFile(source, '{"sessions":{}}\n')

    await moveIntoAccountDirectory(source, destination)

    expect(await readFile(destination, 'utf8')).toBe('{"sessions":{}}\n')
    await expect(stat(source)).rejects.toThrow()
    expect(renameProbe.calls).toHaveLength(1)
    expect(await readdir(join(root, 'state', 'accounts', 'a'.repeat(32), 'lifecycle'))).toEqual([
      'project.json',
    ])
  })

  it('copies across devices on EXDEV and removes the source only after the copy lands', async () => {
    const root = await tempRoot()
    const source = join(root, 'shared', 'lifecycle', 'project.json')
    const destination = join(root, 'elsewhere', 'lifecycle', 'project.json')
    await mkdir(join(root, 'shared', 'lifecycle'), { recursive: true })
    await writeFile(source, '{"sessions":{"x":{}}}\n')
    // The first rename is the direct move; it fails like `rename(2)` across
    // mount points. Node does not fall back to a copy, and neither does the CLI
    // before this branch: https://nodejs.org/api/fs.html#fspromisesrenameoldpath-newpath
    renameProbe.failures.push({ code: 'EXDEV' })

    await moveIntoAccountDirectory(source, destination)

    expect(await readFile(destination, 'utf8')).toBe('{"sessions":{"x":{}}}\n')
    await expect(stat(source)).rejects.toThrow()
    // The destination is never written under its final name by the copy: the
    // copy goes to a unique temporary named with `randomUUID()` (36-char UUID
    // after the pid) and is then renamed into place.
    const temporarySource = renameProbe.calls[1]?.source ?? ''
    expect(temporarySource).toMatch(
      new RegExp(
        `^${escapeRegExp(destination)}\\.claim\\.\\d+\\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`,
      ),
    )
    expect(renameProbe.calls[1]?.destination).toBe(destination)
    // Both renames happened: the failed direct move and the temporary's move.
    expect(renameProbe.calls).toHaveLength(2)
  })

  it('copies a directory across devices and keeps its files', async () => {
    const root = await tempRoot()
    const source = join(root, 'shared', 'lifecycle')
    const destination = join(root, 'elsewhere', 'lifecycle')
    await mkdir(source, { recursive: true })
    await writeFile(join(source, 'project.json'), '{}\n')
    await writeFile(join(source, 'other.json'), '{}\n')
    renameProbe.failures.push({ code: 'EXDEV' })

    await moveIntoAccountDirectory(source, destination)

    expect((await readdir(destination)).sort()).toEqual(['other.json', 'project.json'])
    await expect(stat(source)).rejects.toThrow()
  })

  it('retries the Windows-only sharing codes through the shared atomic-replace helper', async () => {
    // `replaceFileAtomically` (`src/state/exclusive-file-lock.ts:57`) retries
    // only on win32 for EACCES/EBUSY/EPERM, for a bounded number of attempts.
    // This host is Linux, so the retry decision itself is pinned in
    // `test/lifecycle/windows-sharing-retry.test.ts`; here the move must go
    // through that helper rather than a bare `rename` (whose own EACCES is not
    // retried, as the next test shows).
    const root = await tempRoot()
    const source = join(root, 'shared', 'lifecycle', 'project.json')
    const destination = join(root, 'account', 'lifecycle', 'project.json')
    await mkdir(join(root, 'shared', 'lifecycle'), { recursive: true })
    await writeFile(source, '{"kept":true}\n')

    await moveIntoAccountDirectory(source, destination)

    expect(await readFile(destination, 'utf8')).toBe('{"kept":true}\n')
    expect(renameProbe.calls).toHaveLength(1)
  })

  it('does not retry a non-sharing failure and leaves the source in place', async () => {
    const root = await tempRoot()
    const source = join(root, 'shared', 'lifecycle', 'project.json')
    const destination = join(root, 'account', 'lifecycle', 'project.json')
    await mkdir(join(root, 'shared', 'lifecycle'), { recursive: true })
    await writeFile(source, '{"kept":true}\n')
    // EIO is not one of the Windows sharing codes (EACCES/EBUSY/EPERM), so no
    // host retries it. The previous fixture pushed EACCES, which real Windows
    // retries by design; the retry then landed on the real rename and the move
    // succeeded there instead of rejecting.
    renameProbe.failures.push({ code: 'EIO' })

    await expect(moveIntoAccountDirectory(source, destination)).rejects.toThrow(/EIO/)
    expect(renameProbe.calls).toHaveLength(1)
    expect(await readFile(source, 'utf8')).toBe('{"kept":true}\n')
    await expect(stat(destination)).rejects.toThrow()
  })

  it('leaves the source untouched when the cross-device copy fails mid-way', async () => {
    const root = await tempRoot()
    const source = join(root, 'shared', 'lifecycle', 'project.json')
    const destination = join(root, 'account', 'lifecycle', 'project.json')
    await mkdir(join(root, 'shared', 'lifecycle'), { recursive: true })
    await writeFile(source, '{"kept":true}\n')
    // The direct move reports EXDEV; the copy's final rename then fails for a
    // different reason, so the source must survive and the temporary is gone.
    renameProbe.failures.push({ code: 'EXDEV' }, { code: 'EIO' })

    await expect(moveIntoAccountDirectory(source, destination)).rejects.toThrow(/EIO/)
    expect(await readFile(source, 'utf8')).toBe('{"kept":true}\n')
    const accountLifecycle = join(root, 'account', 'lifecycle')
    const leftovers = (await readdir(accountLifecycle)).filter((name) => name.includes('.claim.'))
    expect(leftovers).toEqual([])
    await expect(stat(destination)).rejects.toThrow()
  })
})

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
