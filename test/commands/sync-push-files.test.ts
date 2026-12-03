import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
            { path: 'run.sh', content: Buffer.from('#!/bin/sh\n').toString('base64'), mode: 493 },
          ],
        },
      },
    ])
    expect(output(stdoutSpy)).toBe(
      'Source push succeeded (plan casdo_0123456789abcdef0123456789abcd; fetched 2 blobs (12 bytes))\n',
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
      'Next: repeat the same command with the same idempotency key to observe completion',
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
