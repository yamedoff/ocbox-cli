import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { confirmPushFilesReplacesTree, loadPushFileRules } from '../../src/sync/command.js'
import { sourceExclusionForPath } from '../../src/sync/ignore-rules.js'
import { type ManifestPath, normalizeManifestPath } from '../../src/sync/path-policy.js'

/** A safe relative path, branded the way the exclusion rules expect it. */
function manifestPath(path: string): ManifestPath {
  return normalizeManifestPath(path)
}

const roots: string[] = []
async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'ocbox-push-rules-'))
  roots.push(path)
  return path
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map((path) => rm(path, { force: true, recursive: true })))
})

describe('loadPushFileRules', () => {
  it('loads the rules the workspace push loads', async () => {
    const directory = await root()
    await writeFile(join(directory, '.gitignore'), 'secrets.txt\n')
    const rules = await loadPushFileRules(directory)
    expect(await sourceExclusionForPath(rules, '', manifestPath('secrets.txt'), false)).toBe(
      'user-rule',
    )
    expect(await sourceExclusionForPath(rules, '', manifestPath('index.js'), false)).toBeNull()
  })

  it('names the built-in exclusions', async () => {
    const directory = await root()
    const rules = await loadPushFileRules(directory)
    expect(await sourceExclusionForPath(rules, '', manifestPath('.env'), false)).toBe(
      'secret-environment',
    )
    expect(await sourceExclusionForPath(rules, '', manifestPath('id_rsa'), false)).toBe(
      'key-material',
    )
    expect(await sourceExclusionForPath(rules, '.git', manifestPath('.git/config'), false)).toBe(
      'git-metadata',
    )
    expect(
      await sourceExclusionForPath(
        rules,
        'node_modules/pkg',
        manifestPath('node_modules/pkg/index.js'),
        false,
      ),
    ).toBe('dependency-cache')
  })

  it('refuses an invalid ignore rule instead of ignoring it', async () => {
    const directory = await root()
    await writeFile(join(directory, '.opencloudboxignore'), '../escape\n')
    await expect(loadPushFileRules(directory)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    })
  })
})

describe('confirmPushFilesReplacesTree', () => {
  it('does not ask when --yes acknowledges the replacement', async () => {
    const confirm = vi.fn(async () => false)
    await confirmPushFilesReplacesTree({ yes: true }, 3, confirm)
    expect(confirm).not.toHaveBeenCalled()
  })

  it('refuses without --yes where it cannot ask, and names the way out', async () => {
    const confirm = vi.fn(async () => true)
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    await expect(confirmPushFilesReplacesTree({}, 3, confirm)).rejects.toMatchObject({
      code: 'INVALID_STATE',
      details: { nextStep: 'ocbox sync push --files <path> --yes' },
    })
    expect(confirm).not.toHaveBeenCalled()
    // The user is told what the push does before anything is sent.
    expect(stderr.mock.calls.map((call: unknown[]) => String(call[0])).join('')).toContain(
      'Source push replaces the box tree',
    )
  })

  it('asks on a terminal and pushes when the answer is yes', async () => {
    const descriptors = {
      stdin: Object.getOwnPropertyDescriptor(process.stdin, 'isTTY'),
      stdout: Object.getOwnPropertyDescriptor(process.stdout, 'isTTY'),
    }
    try {
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true })
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
      const confirm = vi.fn(async () => true)
      await confirmPushFilesReplacesTree({}, 2, confirm)
      expect(confirm).toHaveBeenCalledTimes(1)
    } finally {
      for (const [name, descriptor] of Object.entries(descriptors)) {
        const stream = name === 'stdin' ? process.stdin : process.stdout
        if (descriptor === undefined) Reflect.deleteProperty(stream, 'isTTY')
        else Object.defineProperty(stream, 'isTTY', descriptor)
      }
    }
  })

  it('refuses when the answer is no', async () => {
    const descriptors = {
      stdin: Object.getOwnPropertyDescriptor(process.stdin, 'isTTY'),
      stdout: Object.getOwnPropertyDescriptor(process.stdout, 'isTTY'),
    }
    try {
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true })
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
      const confirm = vi.fn(async () => false)
      await expect(confirmPushFilesReplacesTree({}, 2, confirm)).rejects.toMatchObject({
        code: 'INVALID_STATE',
      })
    } finally {
      for (const [name, descriptor] of Object.entries(descriptors)) {
        const stream = name === 'stdin' ? process.stdin : process.stdout
        if (descriptor === undefined) Reflect.deleteProperty(stream, 'isTTY')
        else Object.defineProperty(stream, 'isTTY', descriptor)
      }
    }
  })

  it('never prompts in the structured modes', async () => {
    const confirm = vi.fn(async () => true)
    await expect(confirmPushFilesReplacesTree({ json: true }, 2, confirm)).rejects.toMatchObject({
      code: 'INVALID_STATE',
    })
    expect(confirm).not.toHaveBeenCalled()
  })
})

describe('the one-call push and the workspace push agree on the exclusions', () => {
  it('refuses the same files the workspace push leaves out', async () => {
    const directory = await root()
    await mkdir(join(directory, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(directory, 'node_modules', 'pkg', 'index.js'), 'x')
    await writeFile(join(directory, '.env'), 'SECRET=1')
    await writeFile(join(directory, 'id_rsa'), 'PRIVATE')
    await mkdir(join(directory, '.git'), { recursive: true })
    await writeFile(join(directory, '.git', 'config'), '[core]')
    await writeFile(join(directory, '.gitignore'), 'ignored.txt\n')
    await writeFile(join(directory, 'ignored.txt'), 'x')
    await writeFile(join(directory, 'kept.txt'), 'x')

    const rules = await loadPushFileRules(directory)
    const refused = ['node_modules/pkg/index.js', '.env', 'id_rsa', '.git/config', 'ignored.txt']
    for (const path of refused) {
      const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
      expect(await sourceExclusionForPath(rules, folder, manifestPath(path), false)).not.toBeNull()
    }
    expect(await sourceExclusionForPath(rules, '', manifestPath('kept.txt'), false)).toBeNull()
  })
})
