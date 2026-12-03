import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthMetadataStore } from '../../src/auth/metadata.js'
import {
  createCredentialStore,
  defaultCredentialKey,
  resolveAuthEndpoints,
} from '../../src/auth/runtime.js'
import { DEFAULT_PROJECT_CONFIG } from '../../src/cli/runtime.js'
import Destroy from '../../src/commands/destroy.js'
import Start from '../../src/commands/start.js'
import Status from '../../src/commands/status.js'
import SyncPush from '../../src/commands/sync/push.js'
import type { Session } from '../../src/contracts.js'
import { PowerShellWindowsAclProtector } from '../../src/credentials/windows-acl.js'
import { UtcTimestampSchema } from '../../src/domain/timestamps.js'
import { LifecycleStore, projectIdForPath } from '../../src/lifecycle/index.js'
import { DEFAULT_API_URL } from '../../src/providers/ocbox/defaults.js'

const originalExitCode = process.exitCode
const originalEnvironment = { ...process.env }
const roots: string[] = []
let root: string
let stdoutSpy: ReturnType<typeof vi.spyOn>
let stderrSpy: ReturnType<typeof vi.spyOn>

function output(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
}

beforeEach(async () => {
  process.exitCode = 0
  root = await mkdtemp(join(tmpdir(), 'ocbox-start-command-'))
  roots.push(root)
  process.env['HOME'] = join(root, 'home')
  process.env['XDG_CONFIG_HOME'] = join(root, 'config')
  process.env['XDG_STATE_HOME'] = join(root, 'state-home')
  process.env['APPDATA'] = join(root, 'appdata')
  process.env['LOCALAPPDATA'] = join(root, 'localappdata')
  process.env['USERPROFILE'] = join(root, 'userprofile')
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
})

afterEach(async () => {
  stdoutSpy.mockRestore()
  stderrSpy.mockRestore()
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

describe('start command next step', () => {
  it('points at sync push only until source has been synced to the box', async () => {
    const config = join(root, 'opencloudbox.toml')
    const state = join(root, 'state')
    const local = join(root, 'local')
    await mkdir(local)
    await writeFile(config, DEFAULT_PROJECT_CONFIG)
    const runtime = ['--config', config, '--state-dir', state]

    await Start.run(runtime, { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toMatch(/Next: ocbox sync push\n$/)

    await writeFile(join(local, 'value.txt'), 'content')
    stdoutSpy.mockClear()
    await SyncPush.run([...runtime, '--local-dir', local], { root: process.cwd() })
    expect(process.exitCode ?? 0).toBe(0)

    stdoutSpy.mockClear()
    await Start.run(runtime, { root: process.cwd() })
    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).not.toContain('Next: ocbox sync push')
  })
})

describe('destroyed Session selection', () => {
  async function startedProject(): Promise<{
    readonly runtime: string[]
    readonly state: string
    readonly store: LifecycleStore
    readonly sessionId: Session['id']
  }> {
    const config = join(root, 'opencloudbox.toml')
    const state = join(root, 'state')
    await writeFile(config, DEFAULT_PROJECT_CONFIG)
    const runtime = ['--config', config, '--state-dir', state]
    await Start.run(runtime, { root: process.cwd() })
    expect(process.exitCode ?? 0).toBe(0)
    const store = new LifecycleStore(state, projectIdForPath(resolve(process.cwd())))
    const current = await store.load()
    if (current.activeSessionId === null) throw new Error('Expected a selected Session')
    return { runtime, state, store, sessionId: current.activeSessionId }
  }

  it('clears the selection when destroy removes the selected box', async () => {
    const { runtime, store, sessionId } = await startedProject()

    await Destroy.run([...runtime, '--yes'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    const state = await store.load()
    expect(state.activeSessionId).toBeNull()
    expect(state.sessions[sessionId]?.state).toBe('destroyed')

    stdoutSpy.mockClear()
    stderrSpy.mockClear()
    await Status.run(runtime, { root: process.cwd() })
    expect(process.exitCode).toBe(1)
    expect(output(stderrSpy)).toContain('No Session is selected')
  })

  it('starts a new box and says so when the selected box is already destroyed', async () => {
    const { runtime, store, sessionId } = await startedProject()
    await Destroy.run([...runtime, '--yes'], { root: process.cwd() })
    expect(process.exitCode ?? 0).toBe(0)
    // Older state can still point at a destroyed Session; start must recover.
    await store.update((current) => ({ ...current, activeSessionId: sessionId }))

    stdoutSpy.mockClear()
    await Start.run(runtime, { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toContain('The selected box was destroyed; started a new one')
    const state = await store.load()
    expect(state.activeSessionId).not.toBe(sessionId)
    const selected =
      state.activeSessionId === null ? undefined : state.sessions[state.activeSessionId]
    expect(selected?.state).toBe('active')
  })

  it('refuses box-shape flags for an existing box instead of ignoring them', async () => {
    const { runtime, store, sessionId } = await startedProject()
    stderrSpy.mockClear()
    await Start.run([...runtime, '--size', 'cpu-large', '--cpu', '4'], { root: process.cwd() })
    expect(process.exitCode).toBe(1)
    const text = output(stderrSpy)
    expect(text).toContain('--size, --cpu apply only when a box is created')
    expect(text).toContain('Add --new')
    // Nothing was created or replaced.
    const state = await store.load()
    expect(state.activeSessionId).toBe(sessionId)
    expect(Object.keys(state.sessions)).toHaveLength(1)
  })
})

/**
 * `ocbox start --new` against the hosted API. The server answers a refused
 * create either on the create response itself (a rate or size refusal) or,
 * later, as a failed `session.create` Operation (an admission refusal). Both
 * lanes must reach the terminal user with the limit, its value, the next step
 * and the retry hint, in the human line and in `--json` details.
 */
describe('start refuses a hosted box create', () => {
  const REQUEST_ID = '11111111-1111-4111-8111-111111111111'
  const PROJECT_ID = 'proj_refused'
  const HOSTED_SESSION_ID = 'ses_2a08186210f9c89b7879e6d6d1c90d'
  const operationContext = {
    createdAt: '2026-09-12T10:00:00.000Z',
    id: 'op_hosted_1',
    kind: 'session.create',
    progress: 0,
    projectId: PROJECT_ID,
    requestId: REQUEST_ID,
    resource: null,
    sessionId: HOSTED_SESSION_ID,
    state: 'running',
    updatedAt: '2026-09-12T10:00:00.500Z',
  }

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', 'x-request-id': REQUEST_ID },
    })
  }

  async function logIn(state: string): Promise<void> {
    const endpoints = resolveAuthEndpoints({ 'api-url': DEFAULT_API_URL }, {})
    const key = defaultCredentialKey()
    const expiresAt = UtcTimestampSchema.parse(new Date(Date.now() + 3_600_000).toISOString())
    await createCredentialStore().set(key, {
      accessToken: 'fixture-access-'.padEnd(48, 'a'),
      refreshToken: 'fixture-refresh-'.padEnd(48, 'r'),
      expiresAt,
      scopes: [...endpoints.scopes],
      tokenType: 'Bearer' as const,
    })
    await new AuthMetadataStore(join(state, 'auth.json')).save({
      schemaVersion: 1,
      issuer: endpoints.issuer,
      clientId: endpoints.clientId,
      scopes: [...endpoints.scopes],
      expiresAt,
      identity: key,
      updatedAt: UtcTimestampSchema.parse(new Date().toISOString()),
    })
  }

  /**
   * The hosted project read and the login subject; `createSession` and
   * `getOperation` are the caller's. Any other route answers 500, so a test
   * that reaches one fails loudly instead of reading an empty body as a box.
   */
  function hostedFetch(
    createSession: () => Response,
    getOperation: () => Response = () => jsonResponse({ error: { code: 'UNEXPECTED' } }, 500),
  ): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input))
        if (url.pathname === '/v1/me') {
          return jsonResponse({ actor: { userId: 'user_refused', scopes: 'all' } })
        }
        if (url.pathname === `/v1/projects/${PROJECT_ID}` && (init?.method ?? 'GET') === 'GET') {
          return jsonResponse({
            createdAt: '2026-09-12T10:00:00.000Z',
            id: PROJECT_ID,
            name: 'refused',
            updatedAt: '2026-09-12T10:00:00.000Z',
          })
        }
        if (url.pathname === `/v1/projects/${PROJECT_ID}/sessions` && init?.method === 'POST') {
          return createSession()
        }
        if (url.pathname === `/v1/operations/${operationContext.id}`) {
          // The first poll carries the verdict; the waiter throws on it before
          // any second poll, so later calls never run.
          return getOperation()
        }
        return jsonResponse({ error: { code: 'UNEXPECTED' } }, 500)
      }),
    )
  }

  async function startAgainstHostedApi(
    createSession: () => Response,
    extra: readonly string[],
    getOperation?: () => Response,
  ): Promise<{ readonly config: string; readonly state: string }> {
    const config = join(root, 'opencloudbox.toml')
    const state = join(root, 'state')
    await writeFile(
      config,
      DEFAULT_PROJECT_CONFIG.replace('name = "fake"', 'name = "ocbox"').replace(
        'schemaVersion = 1',
        `schemaVersion = 1\nprojectId = "${PROJECT_ID}"`,
      ),
    )
    await logIn(state)
    hostedFetch(createSession, getOperation)
    await Start.run(
      ['--config', config, '--state-dir', state, '--api-url', DEFAULT_API_URL, ...extra],
      { root: process.cwd() },
    )
    return { config, state }
  }

  beforeEach(() => {
    vi.spyOn(PowerShellWindowsAclProtector.prototype, 'protectAndVerify').mockResolvedValue(true)
  })

  it('prints the account limit and retry hint of a create refused on its response', async () => {
    // The deployment's account box limit, decided by the create's rate/admission
    // answer itself. The rate refusal is a 429 that carries the limit name, the
    // value the account hit and the interval to wait.
    await startAgainstHostedApi(
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'RATE_LIMITED',
              message: 'Too many boxes were created in this period',
              retryable: true,
              reasonCode: 'api_quota_box_creation_rate',
              nextStep:
                'Wait for the advertised interval, then retry with the same idempotency key.',
              limitName: 'create_rate_per_account',
              limitValue: 120,
              retryAfterSeconds: 3600,
            },
            requestId: REQUEST_ID,
          }),
          {
            headers: {
              'content-type': 'application/json',
              'retry-after': '3600',
              'x-request-id': REQUEST_ID,
            },
            status: 429,
          },
        ),
      ['--new'],
    )

    expect(process.exitCode).toBe(1)
    expect(output(stdoutSpy)).toBe('')
    const stderr = output(stderrSpy)
    expect(stderr).toContain('The create_rate_per_account limit is 120.')
    expect(stderr).toContain(
      'Next: Wait for the advertised interval, then retry with the same idempotency key.',
    )
    expect(stderr).toContain('\nlimit create_rate_per_account = 120; retry after 3600 s\n')
    expect(stderr).not.toMatch(/\bINTERNAL\b/)
    expect(stderr).not.toContain('unexpected response')
  })

  it('writes the same refusal into --json details', async () => {
    await startAgainstHostedApi(
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'RATE_LIMITED',
              message: 'Too many boxes were created in this period',
              retryable: true,
              reasonCode: 'api_quota_box_creation_rate',
              nextStep:
                'Wait for the advertised interval, then retry with the same idempotency key.',
              limitName: 'create_rate_per_account',
              limitValue: 120,
              retryAfterSeconds: 3600,
            },
            requestId: REQUEST_ID,
          }),
          {
            headers: {
              'content-type': 'application/json',
              'retry-after': '3600',
              'x-request-id': REQUEST_ID,
            },
            status: 429,
          },
        ),
      ['--new', '--json'],
    )

    expect(process.exitCode).toBe(1)
    const printed = JSON.parse(output(stderrSpy)) as {
      kind: string
      data: { code: string; details: Record<string, unknown> }
    }
    expect(printed.kind).toBe('error')
    expect(printed.data.code).toBe('PROVIDER_RATE_LIMIT')
    expect(printed.data.details).toEqual({
      operation: 'createSession',
      reasonCode: 'api_quota_box_creation_rate',
      nextStep: 'Wait for the advertised interval, then retry with the same idempotency key.',
      limitName: 'create_rate_per_account',
      limitValue: 120,
      retryAfterSeconds: 3600,
    })
  })

  it('reports a refusal that lands later as a failed create operation', async () => {
    // The create answered 202, so the box's fate arrives on the Operation. The
    // billing refusal is an admission reason this CLI's own message table does
    // not name: its limit, next step and retry hint must still reach the user.
    await startAgainstHostedApi(
      () => jsonResponse(operationContext, 202),
      ['--new'],
      () =>
        jsonResponse({
          ...operationContext,
          error: {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Box admission was refused',
            reason: 'billing_required',
            reasonCode: 'billing_required',
            retryable: false,
            limitName: 'monthly_ceiling_usd',
            limitValue: 1000,
            retryAfterSeconds: 3600,
            nextStep: 'Add credit, then retry.',
          },
          progress: 100,
          state: 'failed',
        }),
    )
    // The Session read after the refusal must not run: the box never existed.
    expect(process.exitCode).toBe(1)
    expect(output(stdoutSpy)).toBe('')
    const stderr = output(stderrSpy)
    expect(stderr).toContain('Box admission was refused')
    expect(stderr).toContain('Next: Add credit, then retry.')
    expect(stderr).toContain('\nlimit monthly_ceiling_usd = 1000; retry after 3600 s\n')
    expect(stderr).not.toMatch(/\bINTERNAL\b/)
  })

  it('keeps a failed operation refusal in --json details', async () => {
    await startAgainstHostedApi(
      () => jsonResponse(operationContext, 202),
      ['--new', '--json'],
      () =>
        jsonResponse({
          ...operationContext,
          error: {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Box admission was refused',
            reason: 'billing_required',
            reasonCode: 'billing_required',
            retryable: false,
            limitName: 'monthly_ceiling_usd',
            limitValue: 1000,
            retryAfterSeconds: 3600,
            nextStep: 'Add credit, then retry.',
          },
          progress: 100,
          state: 'failed',
        }),
    )
    expect(process.exitCode).toBe(1)
    const printed = JSON.parse(output(stderrSpy)) as {
      kind: string
      data: { code: string; details: Record<string, unknown> }
    }
    expect(printed.kind).toBe('error')
    expect(printed.data.code).toBe('PROVIDER_UNAVAILABLE')
    expect(printed.data.details).toEqual({
      operation: 'operation:session.create',
      reason: 'billing_required',
      reasonCode: 'billing_required',
      nextStep: 'Add credit, then retry.',
      limitName: 'monthly_ceiling_usd',
      limitValue: 1000,
      retryAfterSeconds: 3600,
    })
  })
})
