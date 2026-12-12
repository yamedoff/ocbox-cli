import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { constants as osConstants } from 'node:os'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OcboxApiClient } from '../../src/api/client/index.js'
import type { ApiResult, SessionSshAccess } from '../../src/api/generated/client.js'
import { AuthMetadataStore } from '../../src/auth/metadata.js'
import {
  createCredentialStore,
  defaultCredentialKey,
  resolveAuthEndpoints,
} from '../../src/auth/runtime.js'
import type { RuntimeFlags } from '../../src/cli/runtime.js'
import Ssh, {
  executeSshSession,
  resolveSshSession,
  type SshSession,
  sshRemoteArguments,
} from '../../src/commands/ssh.js'
import { PowerShellWindowsAclProtector } from '../../src/credentials/windows-acl.js'
import { UtcTimestampSchema } from '../../src/domain/timestamps.js'
import { OcboxError } from '../../src/errors/index.js'
import { createMetadataClient } from '../../src/metadata/client.js'
import { DEFAULT_API_URL } from '../../src/providers/ocbox/defaults.js'

const SECRET = 'fixture-ssh-token-never-print'
const ACCESS: SessionSshAccess = {
  host: 'gateway.example.test',
  port: 2222,
  user: 'sandbox-user',
  token: SECRET,
  expiresAt: '2026-12-12T23:00:00.000Z',
}

function result(body: unknown, status = 200): ApiResult<unknown> {
  return { body, status, requestId: null, replay: false }
}

function fakeApi(body: unknown, status = 200) {
  const createSshAccess = vi.fn(async () => result(body, status))
  const api = {
    generated: { createSshAccess },
    assertSuccess: OcboxApiClient.prototype.assertSuccess,
  } as unknown as OcboxApiClient
  return { api, createSshAccess }
}

function session(overrides: Partial<SessionSshAccess> = {}): SshSession {
  return { sessionId: 'ses_owned', access: { ...ACCESS, ...overrides } }
}

function childWith(outcome: { code: number | null; signal?: NodeJS.Signals | null }): ChildProcess {
  const child = new EventEmitter() as ChildProcess
  queueMicrotask(() => child.emit('close', outcome.code, outcome.signal ?? null))
  return child
}

async function caught(work: () => Promise<unknown>): Promise<unknown> {
  return work().then(
    () => {
      throw new Error('Expected the operation to fail')
    },
    (error: unknown) => error,
  )
}

describe('resolveSshSession', () => {
  it.each([
    { box: undefined, resolved: 'ses_active' },
    { box: 'bnd_explicit', resolved: 'ses_explicit' },
  ])(
    'uses the shared resolver for $box and mints through the real boundary',
    async ({ box, resolved }) => {
      const { api, createSshAccess } = fakeApi(ACCESS)
      const resolveSessionId = vi.fn(async () => resolved)
      const controller = new AbortController()

      const resolvedSession = await resolveSshSession({}, box, {
        client: api,
        resolveSessionId,
        signal: controller.signal,
      })

      expect(resolveSessionId).toHaveBeenCalledWith({}, box, controller.signal)
      expect(createSshAccess).toHaveBeenCalledWith({
        path: { sessionId: resolved },
        signal: controller.signal,
      })
      expect(resolvedSession).toEqual({ sessionId: resolved, access: ACCESS })
    },
  )

  it.each(Object.keys(ACCESS) as (keyof SessionSshAccess)[])(
    'fails closed without leaking the grant when %s is absent',
    async (field) => {
      const malformed = { ...ACCESS } as Partial<SessionSshAccess>
      delete malformed[field]
      const { api } = fakeApi(malformed)
      const error = await caught(() =>
        resolveSshSession({}, 'ses_owned', {
          client: api,
          resolveSessionId: async () => 'ses_owned',
        }),
      )

      expect(error).toBeInstanceOf(OcboxError)
      expect(error).toMatchObject({ code: 'INTERNAL' })
      expect(String(error)).not.toContain(SECRET)
      expect(JSON.stringify(error)).not.toContain(SECRET)
    },
  )

  it('rejects unknown response fields and never includes the response in errors', async () => {
    const { api } = fakeApi({ ...ACCESS, privateGatewaySecret: SECRET })
    const error = await caught(() => resolveSshSession({}, 'ses_owned', { client: api }))
    expect(error).toMatchObject({ code: 'INTERNAL' })
    expect(String(error)).not.toContain(SECRET)
  })

  it.each([
    { status: 404, code: 'NOT_FOUND', expectedCode: 'PROJECT_NOT_FOUND' },
    { status: 409, code: 'INVALID_STATE', expectedCode: 'INVALID_STATE' },
    { status: 503, code: 'PROVIDER_UNAVAILABLE', expectedCode: 'PROVIDER_UNAVAILABLE' },
  ])('preserves the hosted $status refusal shape', async ({ status, code, expectedCode }) => {
    const { api, createSshAccess } = fakeApi(
      {
        error: {
          code,
          message: 'The hosted Session refused SSH access',
          reasonCode: 'box_unavailable',
        },
      },
      status,
    )
    const error = await caught(() => resolveSshSession({}, 'ses_foreign', { client: api }))
    expect(error).toBeInstanceOf(OcboxError)
    expect(error).toMatchObject({
      code: expectedCode,
      message: 'The hosted Session refused SSH access',
    })
    expect(createSshAccess).toHaveBeenCalledOnce()
  })

  it('sanitizes transport failures that might contain credential material', async () => {
    const api = {
      generated: { createSshAccess: vi.fn(async () => Promise.reject(new Error(SECRET))) },
    } as unknown as OcboxApiClient
    const error = await caught(() => resolveSshSession({}, 'ses_owned', { client: api }))
    expect(error).toMatchObject({ code: 'INTERNAL', message: 'Hosted SSH access request failed' })
    expect(String(error)).not.toContain(SECRET)
  })
})

describe('SSH argv and process execution', () => {
  it('keeps the interactive and remote-command delimiters distinct', () => {
    expect(sshRemoteArguments(['box', '--state-dir', 'state'])).toBeUndefined()
    expect(sshRemoteArguments(['--', 'printf', '%s', '--', 'a b'])).toEqual([
      'printf',
      '%s',
      '--',
      'a b',
    ])
  })

  it('opens an interactive terminal with the returned gateway, user, token and port', async () => {
    const spawnProcess = vi.fn(() => childWith({ code: 0 }))
    await expect(executeSshSession(session(), undefined, spawnProcess)).resolves.toBe(0)
    expect(spawnProcess).toHaveBeenCalledWith(
      `sandbox-user#${SECRET}@gateway.example.test`,
      undefined,
      {
        allocateTty: true,
        port: 2222,
        sensitiveUsername: true,
        stdio: 'inherit',
      },
    )
  })

  it('preserves remote argument boundaries and disables the interactive tty', async () => {
    const spawnProcess = vi.fn(() => childWith({ code: 7 }))
    const remoteArgv = ['printf', '%s', 'a b', "it's", '--literal']
    await expect(executeSshSession(session(), remoteArgv, spawnProcess)).resolves.toBe(7)
    expect(spawnProcess).toHaveBeenCalledWith(expect.any(String), remoteArgv, {
      allocateTty: false,
      port: 2222,
      sensitiveUsername: true,
      stdio: 'inherit',
    })
  })

  it.each([0, 1, 42, 255])(
    'returns the native SSH status %i without adding an error',
    async (code) => {
      await expect(
        executeSshSession(session(), ['remote-command'], () => childWith({ code })),
      ).resolves.toBe(code)
    },
  )

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'maps local SSH %s to a shell exit status',
    async (signal) => {
      await expect(
        executeSshSession(session(), undefined, () => childWith({ code: null, signal })),
      ).resolves.toBe(Math.min(255, 128 + (osConstants.signals[signal] ?? 1)))
    },
  )

  it('does not retry or reinterpret a credential refusal from system ssh', async () => {
    const spawnProcess = vi.fn(() => childWith({ code: 255 }))
    await expect(executeSshSession(session(), ['hostname'], spawnProcess)).resolves.toBe(255)
    expect(spawnProcess).toHaveBeenCalledOnce()
  })

  it('sanitizes asynchronous and synchronous spawn errors', async () => {
    const asynchronous = new EventEmitter() as ChildProcess
    queueMicrotask(() => asynchronous.emit('error', new Error(`spawn failed: ${SECRET}`)))
    const asyncError = await caught(() =>
      executeSshSession(session(), undefined, () => asynchronous),
    )
    expect(String(asyncError)).not.toContain(SECRET)

    const syncError = await caught(() =>
      executeSshSession(session(), undefined, () => {
        throw new Error(SECRET)
      }),
    )
    expect(String(syncError)).not.toContain(SECRET)
  })

  it('leaves no grant file behind after the API and process complete', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ocbox-ssh-no-artifact-'))
    try {
      const before = await readdir(directory)
      const { api } = fakeApi(ACCESS)
      const resolved = await resolveSshSession({}, 'ses_owned', { client: api })
      await executeSshSession(resolved, ['hostname'], () => childWith({ code: 0 }))
      expect(await readdir(directory)).toEqual(before)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe('ocbox ssh command', () => {
  const originalExitCode = process.exitCode
  const originalEnvironment = { ...process.env }
  const roots: string[] = []
  let root: string
  let state: string
  let flags: RuntimeFlags
  let stdoutSpy: ReturnType<typeof vi.spyOn> | undefined
  let stderrSpy: ReturnType<typeof vi.spyOn> | undefined

  const output = (spy: ReturnType<typeof vi.spyOn> | undefined): string =>
    spy?.mock.calls.map((call: unknown[]) => String(call[0])).join('') ?? ''

  beforeEach(async () => {
    vi.spyOn(PowerShellWindowsAclProtector.prototype, 'protectAndVerify').mockResolvedValue(true)
    process.exitCode = 0
    root = await mkdtemp(join(tmpdir(), 'ocbox-ssh-command-'))
    roots.push(root)
    for (const [name, value] of Object.entries({
      HOME: 'home',
      XDG_CONFIG_HOME: 'config',
      XDG_STATE_HOME: 'state-home',
      APPDATA: 'appdata',
      LOCALAPPDATA: 'localappdata',
      USERPROFILE: 'userprofile',
    }))
      process.env[name] = join(root, value)
    state = join(root, 'state')
    flags = { 'api-url': DEFAULT_API_URL, 'state-dir': state }
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)

    const endpoints = resolveAuthEndpoints(flags, {})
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

  it('uses the generated client directly and sends no overridden token lifetime', async () => {
    let request: { method?: string | undefined; body?: unknown; path?: string | undefined } = {}
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        request = { method: init?.method, body: init?.body, path: new URL(String(input)).pathname }
        return new Response(JSON.stringify(ACCESS), {
          status: 200,
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        })
      }),
    )

    const resolved = await resolveSshSession(flags, 'ses_owned', {
      client: createMetadataClient(flags),
    })

    expect(resolved).toEqual(session())
    expect(request).toEqual({
      method: 'POST',
      body: undefined,
      path: '/v1/sessions/ses_owned/ssh-access',
    })
  })

  it('refuses an empty remote command before making an API request', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    await Ssh.run(
      [
        'ses_owned',
        ...Object.entries(flags).flatMap(([name, value]) => [`--${name}`, value ?? '']),
        '--',
      ],
      { root: process.cwd() },
    )
    expect(process.exitCode).toBe(1)
    expect(fetcher).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toContain('remote command is required after --')
  })

  it('refuses extra box arguments instead of silently opening a different target', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    await Ssh.run(['ses_one', 'ses_two', '--', 'hostname'], { root: process.cwd() })
    expect(process.exitCode).toBe(1)
    expect(fetcher).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toContain('at most one box')
  })

  it('returns an API-owned cross-owner not-found without printing a token', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Session not found' } }),
            { status: 404, headers: { 'content-type': 'application/json' } },
          ),
      ),
    )

    await Ssh.run(['ses_foreign', '--api-url', DEFAULT_API_URL, '--state-dir', state, '--json'], {
      root: process.cwd(),
    })

    expect(process.exitCode).toBe(1)
    expect(output(stdoutSpy)).toBe('')
    expect(output(stderrSpy)).not.toContain(SECRET)
    expect(JSON.parse(output(stderrSpy))).toMatchObject({
      kind: 'error',
      data: { code: 'PROJECT_NOT_FOUND' },
    })
  })
})
