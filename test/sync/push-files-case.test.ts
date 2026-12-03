import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hostFoldsCase } from '../../src/sync/manifest.js'
import { collectPushFiles } from '../../src/sync/push-files.js'

/**
 * A macOS or Windows default filesystem opens `.OCB/x` and `.ocb/x` as the
 * same entry, so a differently-cased spelling of an excluded name must be
 * refused there; a Linux filesystem keeps them distinct and so does the rule.
 * `process.platform` is the only input to the fold, and it is read at each
 * decision, so the platform is stubbed per test and restored afterwards.
 */
const roots: string[] = []
async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'ocbox-push-case-'))
  roots.push(path)
  return path
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

/** Runs `action` with `process.platform` reporting `platform`. */
async function onPlatform(platform: NodeJS.Platform, action: () => Promise<void>): Promise<void> {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true })
    await action()
  } finally {
    if (descriptor === undefined) Reflect.deleteProperty(process, 'platform')
    else Object.defineProperty(process, 'platform', descriptor)
  }
}

describe('excluded names fold case on case-insensitive hosts', () => {
  it('reports the fold only for macOS and Windows', () => {
    expect(hostFoldsCase('darwin')).toBe(true)
    expect(hostFoldsCase('win32')).toBe(true)
    expect(hostFoldsCase('linux')).toBe(false)
    expect(hostFoldsCase('freebsd')).toBe(false)
  })

  it('refuses .OCB/x on a case-folding host', async () => {
    const directory = await root()
    await mkdir(join(directory, '.OCB'))
    await writeFile(join(directory, '.OCB', 'x'), 'state')

    await onPlatform('darwin', async () => {
      await expect(collectPushFiles(directory, ['.OCB/x'], undefined)).rejects.toThrow(
        'Source push refuses .OCB/x: the workspace push always excludes it as sync state',
      )
    })
  })

  it('refuses a differently-cased owned-manifest segment on a case-folding host', async () => {
    const directory = await root()
    await mkdir(join(directory, 'pkg'))
    await writeFile(join(directory, 'pkg', '.OCB-CAS-OWNED.JSON'), '{}')

    await onPlatform('win32', async () => {
      await expect(
        collectPushFiles(directory, ['pkg/.OCB-CAS-OWNED.JSON'], undefined),
      ).rejects.toThrow(/always excludes it as sync ownership record/)
    })
  })

  it('keeps the exact compare on Linux: .OCB/x is ordinary source', async () => {
    const directory = await root()
    await mkdir(join(directory, '.OCB'))
    await writeFile(join(directory, '.OCB', 'x'), 'notes')

    await onPlatform('linux', async () => {
      const files = await collectPushFiles(directory, ['.OCB/x'], undefined)
      expect(files.files.map((file) => file.path)).toEqual(['.OCB/x'])
    })
  })

  it('keeps the exact compare on Linux: a cased manifest name is ordinary source', async () => {
    const directory = await root()
    await writeFile(join(directory, 'Pkg.JSON'), '{}')

    await onPlatform('linux', async () => {
      const files = await collectPushFiles(directory, ['Pkg.JSON'], undefined)
      expect(files.files.map((file) => file.path)).toEqual(['Pkg.JSON'])
    })
  })
})
