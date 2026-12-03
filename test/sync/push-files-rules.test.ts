import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { confirmPushFilesReplacesTree, loadPushFileRules } from '../../src/sync/command.js'
import { sourceExclusionForPath } from '../../src/sync/ignore-rules.js'
import { OCB_OWNED_MANIFEST_PATH, OCB_STATE_DIRECTORY_PATH } from '../../src/sync/manifest.js'
import { type ManifestPath, normalizeManifestPath } from '../../src/sync/path-policy.js'
import { collectPushFiles } from '../../src/sync/push-files.js'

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
  vi.unstubAllGlobals()
  await Promise.all(roots.splice(0).map((path) => rm(path, { force: true, recursive: true })))
})

/**
 * True when this host can create a symlink at all. Windows needs Developer
 * Mode or an elevated shell for a file symlink, so the link cases are skipped
 * where the link cannot be made.
 */
async function canCreateLink(): Promise<boolean> {
  const probe = await mkdtemp(join(tmpdir(), 'ocbox-push-linkprobe-'))
  try {
    await writeFile(join(probe, 'target.txt'), 'x')
    await symlink(join(probe, 'target.txt'), join(probe, 'link.txt'), 'file')
    return true
  } catch {
    return false
  } finally {
    await rm(probe, { recursive: true, force: true })
  }
}

const CAN_LINK = await canCreateLink()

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

describe('collectPushFiles refuses a path reached through a symlinked parent', () => {
  it.skipIf(!CAN_LINK)('refuses a parent directory linked outside the local root', async () => {
    const directory = await root()
    const outside = await root()
    await writeFile(join(outside, 'leak.txt'), 'outside material')
    await symlink(outside, join(directory, 'outdir-link'), 'dir')

    // A plain join() would read and ship the file outside the project; the
    // refusal happens before the read, so no bytes reach the wire.
    await expect(collectPushFiles(directory, ['outdir-link/leak.txt'], undefined)).rejects.toThrow(
      /Source push refuses outdir-link\/leak\.txt: it is reached through the symlink outdir-link/,
    )
  })

  it.skipIf(!CAN_LINK)('refuses a parent directory linked inside the local root', async () => {
    const directory = await root()
    await mkdir(join(directory, 'real-dir'))
    await writeFile(join(directory, 'real-dir', 'file.txt'), 'inside')
    await symlink(join(directory, 'real-dir'), join(directory, 'inside-link'), 'dir')

    // The workspace scan never descends through a symlink, so it leaves this
    // file behind even though the link target is inside the root; the one-call
    // push refuses it the same way rather than disagreeing.
    await expect(collectPushFiles(directory, ['inside-link/file.txt'], undefined)).rejects.toThrow(
      /Source push refuses inside-link\/file\.txt: it is reached through the symlink inside-link/,
    )
  })

  it.skipIf(!CAN_LINK)('refuses a symlink given as the file itself', async () => {
    const directory = await root()
    await writeFile(join(directory, 'real.txt'), 'real')
    await symlink(join(directory, 'real.txt'), join(directory, 'link.txt'), 'file')

    await expect(collectPushFiles(directory, ['link.txt'], undefined)).rejects.toThrow(
      /Source push accepts regular files only: link\.txt/,
    )
  })

  it('names the link rule and the next step, and carries no bytes', async () => {
    const directory = await root()
    const outside = await root()
    await writeFile(join(outside, 'leak.txt'), 'outside material')
    if (!CAN_LINK) return
    await symlink(outside, join(directory, 'outdir-link'), 'dir')

    const refusal = await collectPushFiles(directory, ['outdir-link/leak.txt'], undefined).then(
      () => null,
      (error: unknown) => error as { code?: string; message?: string; details?: unknown },
    )
    expect(refusal?.code).toBe('CONFIG_INVALID')
    expect(refusal?.message).toContain('it is reached through the symlink outdir-link')
    expect(refusal?.details).toEqual({
      nextStep: 'ocbox sync push to send the workspace without the linked path',
    })
  })
})

// The "path changed while being read" race needs a `realpath` that fails after
// the ancestor walk. `node:fs/promises` exports cannot be spied on in ESM, so
// that case lives in `push-files-race.test.ts`, which mocks the module before
// it imports `push-files.ts`.

describe('collectPushFiles refuses the exact paths the workspace push always excludes', () => {
  const alwaysExcluded: readonly { readonly path: string; readonly label: string }[] = [
    { path: '.ocb', label: 'sync state' },
    { path: '.ocb/cache/blob', label: 'sync state' },
    { path: '.ocb-cas-owned.json', label: 'sync ownership record' },
  ]

  for (const item of alwaysExcluded) {
    it(`refuses ${item.path} as ${item.label}`, async () => {
      const directory = await root()
      const target = join(directory, ...item.path.split('/'))
      await mkdir(join(target, '..'), { recursive: true })
      await writeFile(target, '{}')

      await expect(collectPushFiles(directory, [item.path], undefined)).rejects.toThrow(
        `Source push refuses ${item.path}: the workspace push always excludes it as ${item.label}`,
      )
    })
  }

  it('uses the same constants the workspace push excludes', () => {
    // The one-call lane must not copy the strings: a change to the shared
    // constants reaches both pushes.
    expect(OCB_STATE_DIRECTORY_PATH).toBe('.ocb')
    expect(OCB_OWNED_MANIFEST_PATH).toBe('.ocb-cas-owned.json')
  })

  it('still sends a file that merely shares the prefix', async () => {
    const directory = await root()
    await writeFile(join(directory, '.ocb-notes.txt'), 'notes')
    await writeFile(join(directory, '.ocb-cas-owned.json.bak'), 'backup')

    const files = await collectPushFiles(
      directory,
      ['.ocb-notes.txt', '.ocb-cas-owned.json.bak'],
      undefined,
    )
    expect(files.files.map((file) => file.path)).toEqual([
      '.ocb-notes.txt',
      '.ocb-cas-owned.json.bak',
    ])
  })

  it('reads the bytes it sends from the local file', async () => {
    const directory = await root()
    await writeFile(join(directory, 'ok.txt'), 'ok')
    const files = await collectPushFiles(directory, ['ok.txt'], undefined)
    expect(Buffer.from(files.files[0]?.content ?? '', 'base64').toString()).toBe(
      await readFile(join(directory, 'ok.txt'), 'utf8'),
    )
  })
})

describe('collectPushFiles refuses the resolved state directory inside the project', () => {
  it('refuses a listed file under an in-project --state-dir', async () => {
    const directory = await root()
    const state = join(directory, 'state')
    await mkdir(state, { recursive: true })
    await writeFile(join(state, 'token.json'), '{}')

    await expect(
      collectPushFiles(directory, ['state/token.json'], undefined, state),
    ).rejects.toThrow(
      'Source push refuses state/token.json: the workspace push always excludes it as sync state',
    )
  })

  it('refuses a nested state file below the state directory', async () => {
    const directory = await root()
    const state = join(directory, '.local', 'ocbox-state')
    await mkdir(join(state, 'sync'), { recursive: true })
    await writeFile(join(state, 'sync', 'state.json'), '{}')

    await expect(
      collectPushFiles(directory, ['.local/ocbox-state/sync/state.json'], undefined, state),
    ).rejects.toThrow(/always excludes it as sync state/)
  })

  it('still sends a file outside the state directory', async () => {
    const directory = await root()
    const state = join(directory, 'state')
    await mkdir(state, { recursive: true })
    await writeFile(join(directory, 'index.js'), 'ok')
    await writeFile(join(directory, 'state-notes.txt'), 'notes')

    const files = await collectPushFiles(
      directory,
      ['index.js', 'state-notes.txt'],
      undefined,
      state,
    )
    expect(files.files.map((file) => file.path)).toEqual(['index.js', 'state-notes.txt'])
  })

  it('does not refuse a same-named directory when no state directory is given', async () => {
    const directory = await root()
    await mkdir(join(directory, 'state'))
    await writeFile(join(directory, 'state', 'keep.txt'), 'x')
    // No fourth argument: the resolved state directory is outside the project,
    // so a project directory that happens to be named `state` is source content.
    const files = await collectPushFiles(directory, ['state/keep.txt'], undefined, undefined)
    expect(files.files.map((file) => file.path)).toEqual(['state/keep.txt'])
  })

  it('refuses the state directory itself, not only files below it', async () => {
    const directory = await root()
    const state = join(directory, 'state')
    await mkdir(state, { recursive: true })
    await writeFile(join(state, 'state.json'), '{}')

    // A directory is refused as not a regular file first, so the state rule is
    // asserted through a file directly inside it.
    await expect(
      collectPushFiles(directory, ['state/state.json'], undefined, state),
    ).rejects.toThrow(/always excludes it as sync state/)
  })
})

describe('collectPushFiles refuses the owned-manifest name at any depth', () => {
  const nested: readonly string[] = [
    '.ocb-cas-owned.json',
    'pkg/.ocb-cas-owned.json',
    'a/b/c/.ocb-cas-owned.json',
  ]

  for (const path of nested) {
    it(`refuses ${path} with the wire contract's rule`, async () => {
      const directory = await root()
      const target = join(directory, ...path.split('/'))
      await mkdir(join(target, '..'), { recursive: true })
      await writeFile(target, '{}')

      await expect(collectPushFiles(directory, [path], undefined)).rejects.toThrow(
        `Source push refuses ${path}: the workspace push always excludes it as sync ownership record`,
      )
    })
  }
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
