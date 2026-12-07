import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthMetadataStore } from '../../src/auth/metadata.js'
import {
  createCredentialStore,
  defaultCredentialKey,
  resolveAuthEndpoints,
} from '../../src/auth/runtime.js'
import { DEFAULT_PROJECT_CONFIG } from '../../src/cli/runtime.js'
import SyncPush from '../../src/commands/sync/push.js'
import { PowerShellWindowsAclProtector } from '../../src/credentials/windows-acl.js'
import { UtcTimestampSchema } from '../../src/domain/timestamps.js'
import { DEFAULT_API_URL } from '../../src/providers/ocbox/defaults.js'

const originalExitCode = process.exitCode
const originalEnvironment = { ...process.env }
const roots: string[] = []
let root: string
let workspace: string
let state: string
let config: string
let stdoutSpy: ReturnType<typeof vi.spyOn>
let stderrSpy: ReturnType<typeof vi.spyOn>

/**
 * True when this host can create a file symlink. Windows needs Developer Mode
 * or an elevated shell for it, so the symlink case is skipped where the link
 * cannot be made at all.
 */
function canCreateFileLink(): boolean {
  const probe = mkdtempSync(join(tmpdir(), 'ocbox-push-linkprobe-'))
  try {
    writeFileSync(join(probe, 'target.txt'), 'x')
    symlinkSync(join(probe, 'target.txt'), join(probe, 'link.txt'), 'file')
    return true
  } catch {
    return false
  } finally {
    rmSync(probe, { recursive: true, force: true })
  }
}

const CAN_FILE_LINK = canCreateFileLink()

function output(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-request-id': 'request-1' },
  })
}

async function logIn(): Promise<void> {
  const endpoints = resolveAuthEndpoints({ 'api-url': DEFAULT_API_URL }, {})
  const key = defaultCredentialKey()
  const credential = {
    accessToken: 'fixture-access-'.padEnd(48, 'a'),
    refreshToken: 'fixture-refresh-'.padEnd(48, 'r'),
    expiresAt: UtcTimestampSchema.parse(new Date(Date.now() + 3_600_000).toISOString()),
    scopes: [...endpoints.scopes],
    tokenType: 'Bearer' as const,
  }
  await createCredentialStore().set(key, credential)
  await new AuthMetadataStore(join(state, 'auth.json')).save({
    schemaVersion: 1,
    issuer: endpoints.issuer,
    clientId: endpoints.clientId,
    scopes: credential.scopes,
    expiresAt: credential.expiresAt,
    identity: key,
    updatedAt: UtcTimestampSchema.parse(new Date().toISOString()),
  })
}

const runArguments = () => ['--config', config, '--state-dir', state, '--api-url', DEFAULT_API_URL]

beforeEach(async () => {
  vi.spyOn(PowerShellWindowsAclProtector.prototype, 'protectAndVerify').mockResolvedValue(true)
  process.exitCode = 0
  root = await mkdtemp(join(tmpdir(), 'ocbox-push-files-'))
  roots.push(root)
  workspace = join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  process.env['HOME'] = join(root, 'home')
  process.env['XDG_CONFIG_HOME'] = join(root, 'config')
  process.env['XDG_STATE_HOME'] = join(root, 'state-home')
  process.env['APPDATA'] = join(root, 'appdata')
  process.env['LOCALAPPDATA'] = join(root, 'localappdata')
  process.env['USERPROFILE'] = join(root, 'userprofile')
  state = join(root, 'state')
  config = join(root, 'opencloudbox.toml')
  await writeFile(config, DEFAULT_PROJECT_CONFIG.replace('name = "fake"', 'name = "ocbox"'))
  await logIn()
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
})

afterEach(async () => {
  stdoutSpy?.mockRestore()
  stderrSpy?.mockRestore()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  process.exitCode = originalExitCode
  for (const name of Object.keys(process.env)) {
    if (!(name in originalEnvironment)) delete process.env[name]
  }
  Object.assign(process.env, originalEnvironment)
  await Promise.all(
    roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

const receipt = {
  version: 2,
  planId: 'casdo_0123456789abcdef0123456789abcd',
  state: 'succeeded' as const,
  expiresAt: 1_800_000_000,
  replayed: false,
  fetchedBlobs: 2,
  fetchedBytes: 12,
}

/** The one-call push replaces the box tree, so every accepted run acknowledges it. */
const acknowledgeTreeReplacement = ['--yes']

describe('sync push --files', () => {
  it('sends each listed file as base64 with the mode the tool takes', async () => {
    await writeFile(join(workspace, 'index.js'), 'console.log(1)\n')
    const script = join(workspace, 'run.sh')
    await writeFile(script, '#!/bin/sh\n', { mode: 0o755 })
    const calls: { path: string; method?: string; key: string | null; body: unknown }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        calls.push({
          ...(init?.method === undefined ? {} : { method: init.method }),
          path: new URL(String(input)).pathname,
          key: new Headers(init?.headers).get('idempotency-key'),
          body: init?.body === undefined ? null : JSON.parse(String(init.body)),
        })
        return jsonResponse(receipt)
      }),
    )

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        'index.js',
        '--files',
        'run.sh',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode ?? 0).toBe(0)
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/v1/sessions/ses_0123456789abcdef0123456789abcd/source/files',
        key: expect.any(String),
        body: {
          files: [
            {
              path: 'index.js',
              content: Buffer.from('console.log(1)\n').toString('base64'),
              mode: 420,
            },
            {
              path: 'run.sh',
              content: Buffer.from('#!/bin/sh\n').toString('base64'),
              // Windows has no POSIX execute bit: chmod does not change the
              // reported mode, so the file is sent as non-executable there.
              mode: process.platform === 'win32' ? 420 : 493,
            },
          ],
        },
      },
    ])
    expect(output(stdoutSpy)).toContain(
      'Source push succeeded (plan casdo_0123456789abcdef0123456789abcd',
    )
  })

  it('sends a caller idempotency key so a pending push can be repeated', async () => {
    await writeFile(join(workspace, 'index.js'), 'x')
    let sentKey: string | null = null
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init?: RequestInit) => {
        sentKey = new Headers(init?.headers).get('idempotency-key')
        return jsonResponse({ ...receipt, state: 'pending' }, 202)
      }),
    )

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        'index.js',
        '--idempotency-key',
        'push-files-key-0001',
      ],
      { root: process.cwd() },
    )

    expect(sentKey).toBe('push-files-key-0001')
    expect(output(stdoutSpy)).toContain('Source push pending (plan casdo_')
    expect(output(stdoutSpy)).toContain(
      'Next: repeat the same command with --idempotency-key push-files-key-0001 to observe completion',
    )
  })

  it('refuses flags the one-call push does not take, before any request', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await writeFile(join(workspace, 'index.js'), 'x')

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        '--files',
        'index.js',
        '--delete',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toContain('--delete cannot be used with it')
  })

  it('fails locally on an unsafe path without sending it', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        '../outside.txt',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toContain('Source file not found under the local root')
  })
})

describe('sync push --files applies the workspace exclusions', () => {
  /** The listed file the normal push would leave behind, and the rule it names. */
  const excluded: readonly {
    readonly name: string
    readonly path: string
    readonly reason: string
    readonly arrange?: () => Promise<void>
  }[] = [
    { name: '.env', path: '.env', reason: 'environment secret' },
    { name: '.env.local', path: '.env.local', reason: 'environment secret' },
    { name: 'id_rsa', path: 'id_rsa', reason: 'key material' },
    { name: '.git/config', path: '.git/config', reason: 'git metadata' },
    {
      name: 'node_modules/pkg/index.js',
      path: 'node_modules/pkg/index.js',
      reason: 'dependency cache',
    },
    {
      name: 'a credential store',
      path: '.aws/credentials',
      reason: 'credential store',
    },
    // The two exact paths the workspace push always excludes, outside user-rule
    // precedence: the sync state directory and the CAS owned-tree manifest.
    { name: '.ocb state', path: '.ocb/state.json', reason: 'sync state' },
    {
      name: 'the CAS ownership record',
      path: '.ocb-cas-owned.json',
      reason: 'sync ownership record',
    },
  ]

  for (const item of excluded) {
    it(`refuses ${item.name} and names the rule, before anything is sent`, async () => {
      const fetch = vi.fn()
      vi.stubGlobal('fetch', fetch)
      const target = join(workspace, ...item.path.split('/'))
      await mkdir(join(target, '..'), { recursive: true })
      await writeFile(target, 'secret-content')

      await SyncPush.run(
        [
          ...runArguments(),
          '--session',
          'ses_0123456789abcdef0123456789abcd',
          '--local-dir',
          workspace,
          ...acknowledgeTreeReplacement,
          '--files',
          item.path,
        ],
        { root: process.cwd() },
      )

      expect(process.exitCode).toBe(1)
      expect(fetch).not.toHaveBeenCalled()
      const stderr = output(stderrSpy)
      expect(stderr).toContain(`Source push refuses ${item.path}`)
      expect(stderr).toContain(item.reason)
      // The refusal names the way out.
      expect(stderr).toContain('Next: ocbox sync push')
    })
  }

  it('refuses a listed file under an in-project --state-dir', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    // The workspace push always excludes the resolved state directory; here it
    // lives inside the project, so a listed path under it is refused instead
    // of being sent.
    const inProjectState = join(workspace, 'state')
    await mkdir(inProjectState, { recursive: true })
    await writeFile(join(inProjectState, 'state.json'), '{}')
    // `runArguments` already carries the default `--state-dir`; the flag takes
    // one value, so the in-project directory replaces that pair.
    const args = runArguments()
    const stateFlag = args.indexOf('--state-dir')
    args.splice(stateFlag, 2, '--state-dir', inProjectState)

    await SyncPush.run(
      [
        ...args,
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        'state/state.json',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toContain(
      'Source push refuses state/state.json: the workspace push always excludes it as sync state',
    )
  })

  it('refuses a nested copy of the owned-tree manifest', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await mkdir(join(workspace, 'pkg'), { recursive: true })
    await writeFile(join(workspace, 'pkg', '.ocb-cas-owned.json'), '{}')

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        'pkg/.ocb-cas-owned.json',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toContain(
      'Source push refuses pkg/.ocb-cas-owned.json: the workspace push always excludes it as sync ownership record',
    )
  })

  it('refuses a file .gitignore excludes and names the ignore rule', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await writeFile(join(workspace, '.gitignore'), 'secrets.txt\n')
    await writeFile(join(workspace, 'secrets.txt'), 'hidden')

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        'secrets.txt',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    const stderr = output(stderrSpy)
    expect(stderr).toContain('Source push refuses secrets.txt')
    expect(stderr).toContain('ignore rule')
  })

  it('refuses a file .opencloudboxignore excludes', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await writeFile(join(workspace, '.opencloudboxignore'), 'private/\n')
    await mkdir(join(workspace, 'private'), { recursive: true })
    await writeFile(join(workspace, 'private', 'notes.md'), 'hidden')

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        'private/notes.md',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toContain('Source push refuses private/notes.md')
  })

  it('refuses a gitignored file inside a subfolder', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await mkdir(join(workspace, 'pkg'), { recursive: true })
    await writeFile(join(workspace, 'pkg', '.gitignore'), '*.local\n')
    await writeFile(join(workspace, 'pkg', 'build.local'), 'hidden')

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        'pkg/build.local',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toContain('Source push refuses pkg/build.local')
  })

  it('sends a file the rules do not exclude', async () => {
    await writeFile(join(workspace, '.gitignore'), 'secrets.txt\n')
    await writeFile(join(workspace, 'index.js'), 'ok\n')
    const calls: { path: string; body: unknown }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        calls.push({
          path: new URL(String(input)).pathname,
          body: init?.body === undefined ? null : JSON.parse(String(init.body)),
        })
        return jsonResponse(receipt)
      }),
    )

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        'index.js',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode ?? 0).toBe(0)
    expect(calls).toHaveLength(1)
  })

  it('sends a checked-in environment sample, which is not a secret', async () => {
    await writeFile(join(workspace, '.env.example'), 'TOKEN=\n')
    const calls: { path: string; body: unknown }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        calls.push({
          path: new URL(String(input)).pathname,
          body: init?.body === undefined ? null : JSON.parse(String(init.body)),
        })
        return jsonResponse(receipt)
      }),
    )

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        '.env.example',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode ?? 0).toBe(0)
    expect(calls).toHaveLength(1)
  })
})

describe('sync push --files refuses the paths it already refuses', () => {
  it('refuses a file outside the local root', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await writeFile(join(root, 'outside.txt'), 'outside')

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        '../outside.txt',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toContain(
      'Source push refuses an unsafe path (EMPTY_OR_TRAVERSAL_SEGMENT): ../outside.txt',
    )
  })

  it('refuses an absolute path outside the root as CONFIG_INVALID, not an internal error', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const absolute = join(root, 'outside-absolute.txt')
    await writeFile(absolute, 'outside')

    // A host path in the refusal message would make `OcboxError` refuse to
    // construct (its message schema forbids local paths), turning the answer
    // into an INTERNAL ZodError. The argument is shown as `[path]` instead, and
    // the answer stays the typed refusal. A POSIX absolute path joins under
    // the root and is not found there, so this case is the not-found refusal.
    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        absolute,
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    const stderr = output(stderrSpy)
    expect(stderr).toContain('Source file not found under the local root: [path]')
    // The absolute argument itself never appears in the answer.
    expect(stderr).not.toContain(absolute)
    expect(stderr).not.toContain('invalid_type')
    expect(stderr).not.toContain('"code": "INTERNAL"')
  })

  it('names an absolute directory argument as [path] without an internal error', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await mkdir(join(workspace, 'pkg'), { recursive: true })

    // An argument that is a host path by construction reaches a refusal whose
    // message interpolated it, and `OcboxError` then rejected the message
    // schema: the user saw an INTERNAL ZodError instead of the refusal. With
    // the safe display form the argument is `[path]` and the answer stays the
    // typed refusal. A directory under the root is the regular-files-only
    // refusal.
    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        '/pkg',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    const stderr = output(stderrSpy)
    expect(stderr).toContain('Source push accepts regular files only: [path]')
    expect(stderr).not.toContain('invalid_type')
    expect(stderr).not.toContain('"code": "INTERNAL"')
  })

  it.skipIf(!CAN_FILE_LINK)('refuses a symlink', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await writeFile(join(workspace, 'real.txt'), 'real')
    await symlink(join(workspace, 'real.txt'), join(workspace, 'link.txt'), 'file')

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        'link.txt',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toContain('Source push accepts regular files only: link.txt')
  })

  it.skipIf(!CAN_FILE_LINK)('refuses a file reached through a parent linked outside', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const outside = join(root, 'outside-dir')
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'leak.txt'), 'outside material')
    await symlink(outside, join(workspace, 'outdir-link'), 'dir')

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        'outdir-link/leak.txt',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    const stderr = output(stderrSpy)
    expect(stderr).toContain(
      'Source push refuses outdir-link/leak.txt: it is reached through the symlink outdir-link',
    )
    // The refusal names the way out.
    expect(stderr).toContain('Next: ocbox sync push')
  })

  it.skipIf(!CAN_FILE_LINK)('refuses a file reached through a parent linked inside', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await mkdir(join(workspace, 'real-dir'), { recursive: true })
    await writeFile(join(workspace, 'real-dir', 'file.txt'), 'inside')
    await symlink(join(workspace, 'real-dir'), join(workspace, 'inside-link'), 'dir')

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        'inside-link/file.txt',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toContain(
      'Source push refuses inside-link/file.txt: it is reached through the symlink inside-link',
    )
  })

  it('refuses a directory', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await mkdir(join(workspace, 'pkg'), { recursive: true })

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        'pkg',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toContain('Source push accepts regular files only: pkg')
  })

  it('refuses a request larger than 2 MiB decoded', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await writeFile(join(workspace, 'big.bin'), Buffer.alloc(2 * 1024 * 1024 + 1, 0x41))

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        'big.bin',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toContain('at most 2097152 decoded bytes per call')
  })

  it('refuses more than 200 files', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const paths: string[] = []
    for (let index = 0; index < 201; index += 1) {
      const name = `file-${String(index)}.txt`
      paths.push(name)
      await writeFile(join(workspace, name), 'x')
    }

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        ...paths.flatMap((name) => ['--files', name]),
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toContain('at most 200 files per call')
  })
})

describe('sync push --files replaces the box tree', () => {
  it('says so before pushing and refuses without a confirmation when it cannot ask', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await writeFile(join(workspace, 'index.js'), 'x')

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        '--files',
        'index.js',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
    const stderr = output(stderrSpy)
    // The user is told what the push does before anything is sent.
    expect(stderr).toContain('Source push replaces the box tree')
    expect(stderr).toContain('removed from the box')
    // And the refusal names the way out.
    expect(stderr).toContain('rerun with --yes')
    expect(stderr).toContain('Next: ocbox sync push --files <path> --yes')
  })

  it('pushes with --yes without asking again', async () => {
    const calls: unknown[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        calls.push({ path: new URL(String(input)).pathname, body: init?.body })
        return jsonResponse(receipt)
      }),
    )
    await writeFile(join(workspace, 'index.js'), 'x')

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        '--yes',
        '--files',
        'index.js',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode ?? 0).toBe(0)
    expect(calls).toHaveLength(1)
    const stderr = output(stderrSpy)
    expect(stderr).toContain('Warning: Source push replaces the box tree for --files')
    expect(stderr).toContain('remote files omitted from this list are removed from the box')
  })

  it('leaves the human notice out of the structured modes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(receipt)),
    )
    await writeFile(join(workspace, 'index.js'), 'x')

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        '--json',
        '--files',
        'index.js',
      ],
      { root: process.cwd() },
    )

    // The structured answer carries the refusal; the human notice is not
    // repeated into the machine-readable stream.
    expect(process.exitCode).toBe(1)
    const envelope = JSON.parse(output(stderrSpy))
    expect(envelope.kind).toBe('error')
    expect(envelope.data.code).toBe('INVALID_STATE')
    expect(envelope.data.details.nextStep).toBe('ocbox sync push --files <path> --yes')
    expect(output(stdoutSpy)).toBe('')
  })
})

describe('sync push --files prints the idempotency key', () => {
  it('names the key in the human output', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ ...receipt, state: 'pending' }, 202)),
    )
    await writeFile(join(workspace, 'index.js'), 'x')

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        'index.js',
      ],
      { root: process.cwd() },
    )

    const stdout = output(stdoutSpy)
    const key = /idempotency key ([A-Za-z0-9._:-]+)/.exec(stdout)?.[1]
    expect(key).toBeDefined()
    // The key in the answer is the key on the wire, so the repeat is the same
    // request.
    expect(stdout).toContain(`Next: repeat the same command with --idempotency-key ${key ?? ''}`)
  })

  it('carries the key in the JSON output', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ ...receipt, state: 'pending' }, 202)),
    )
    await writeFile(join(workspace, 'index.js'), 'x')

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        '--json',
        ...acknowledgeTreeReplacement,
        '--files',
        'index.js',
      ],
      { root: process.cwd() },
    )

    const envelope = JSON.parse(output(stdoutSpy))
    expect(envelope.kind).toBe('result')
    expect(envelope.data.state).toBe('pending')
    expect(envelope.data.idempotencyKey).toMatch(/^[A-Za-z0-9._:-]{16,128}$/)
  })

  it('uses the key the caller supplied', async () => {
    let sentKey: string | null = null
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init?: RequestInit) => {
        sentKey = new Headers(init?.headers).get('idempotency-key')
        return jsonResponse(receipt)
      }),
    )
    await writeFile(join(workspace, 'index.js'), 'x')

    await SyncPush.run(
      [
        ...runArguments(),
        '--session',
        'ses_0123456789abcdef0123456789abcd',
        '--local-dir',
        workspace,
        ...acknowledgeTreeReplacement,
        '--files',
        'index.js',
        '--idempotency-key',
        'caller-key-0000001',
      ],
      { root: process.cwd() },
    )

    expect(sentKey).toBe('caller-key-0000001')
    expect(output(stdoutSpy)).toContain('idempotency key caller-key-0000001')
  })
})
