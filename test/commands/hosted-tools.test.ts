import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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
import ExecutionGet from '../../src/commands/execution/get.js'
import GpuCheck from '../../src/commands/gpu/check.js'
import OperationCancel from '../../src/commands/operation/cancel.js'
import OperationGet from '../../src/commands/operation/get.js'
import PreviewCreate from '../../src/commands/preview/create.js'
import SessionGet from '../../src/commands/session/get.js'
import SessionList from '../../src/commands/session/list.js'
import UsageList from '../../src/commands/usage/list.js'
import WalletGet from '../../src/commands/wallet/get.js'
import { PowerShellWindowsAclProtector } from '../../src/credentials/windows-acl.js'
import { UtcTimestampSchema } from '../../src/domain/timestamps.js'
import { DEFAULT_API_URL } from '../../src/providers/ocbox/defaults.js'

const originalExitCode = process.exitCode
const originalEnvironment = { ...process.env }
const roots: string[] = []
let root: string
let state: string
let config: string
let stdoutSpy: ReturnType<typeof vi.spyOn> | undefined
let stderrSpy: ReturnType<typeof vi.spyOn> | undefined

function output(spy: ReturnType<typeof vi.spyOn> | undefined): string {
  if (spy === undefined) throw new Error('The output spy is not installed')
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
    // `auth login` records the account subject; without it an offline
    // resolver fails closed instead of choosing a state directory.
    subject: 'fixture-subject',
    updatedAt: UtcTimestampSchema.parse(new Date().toISOString()),
  })
}

const runArguments = () => ['--config', config, '--state-dir', state, '--api-url', DEFAULT_API_URL]

beforeEach(async () => {
  // The credential store verifies Windows ACLs by starting powershell.exe. On
  // the Windows CI runner a cold start can outlast the 10s hook budget, so this
  // suite answers the ACL boundary in-process: it covers command routing, not
  // ACL protection (test/infrastructure/credentials.test.ts does).
  vi.spyOn(PowerShellWindowsAclProtector.prototype, 'protectAndVerify').mockResolvedValue(true)
  process.exitCode = 0
  root = await mkdtemp(join(tmpdir(), 'ocbox-hosted-tools-'))
  roots.push(root)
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
  // A timed-out beforeEach never installed the spies; teardown must not throw
  // and mask the hook's own error.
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

const now = () => new Date().toISOString()

function operation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'op_1',
    createdAt: now(),
    updatedAt: now(),
    kind: 'session.start',
    projectId: 'prj_1',
    sessionId: 'ses_1',
    state: 'succeeded',
    progress: 100,
    requestId: 'request-1',
    error: null,
    resource: null,
    ...overrides,
  }
}

function execution(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'exe_1',
    createdAt: now(),
    updatedAt: now(),
    sessionId: 'ses_1',
    sandboxId: 'sbx_1',
    state: 'pending',
    command: 'echo hello',
    exitCode: null,
    failureKind: null,
    failure: null,
    truncated: false,
    outputBytes: 0,
    outputLimitBytes: 1_048_576,
    ...overrides,
  }
}

function session(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'ses_1',
    createdAt: now(),
    updatedAt: now(),
    projectId: 'prj_1',
    requestedSpec: { cpu: 2, memoryMib: 2048 },
    effectiveSpec: { cpu: 2, memoryMib: 2048 },
    normalizedState: 'running',
    rawState: 'RUNNING',
    sandboxes: [],
    primarySandboxId: null,
    ...overrides,
  }
}

describe('session list command', () => {
  it('lists a project from the hosted route and follows the cursor', async () => {
    const calls: { path: string; query: Record<string, string> }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = new URL(String(input))
        calls.push({ path: url.pathname, query: Object.fromEntries(url.searchParams) })
        return jsonResponse({
          data: [session(), session({ id: 'ses_2', normalizedState: 'paused' })],
          nextCursor: 'next-session',
        })
      }),
    )

    await SessionList.run(
      [
        ...runArguments(),
        '--project-id',
        'prj_1',
        '--limit',
        '10',
        '--include-destroyed',
        '--json',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode ?? 0).toBe(0)
    expect(calls).toEqual([
      {
        path: '/v1/projects/prj_1/sessions',
        query: { includeDestroyed: 'true', limit: '10' },
      },
    ])
    const printed = JSON.parse(output(stdoutSpy))
    expect(printed.data.sessions).toHaveLength(2)
    expect(printed.data.sessions[0]).toMatchObject({ id: 'ses_1', normalizedState: 'running' })
    expect(printed.data.nextCursor).toBe('next-session')
  })

  it('lists a failed box and a destroyed binding from the current server shapes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          data: [
            session({
              id: 'ses_failed',
              normalizedState: 'failed',
              rawState: 'admission_denied',
              failure: {
                reasonCode: 'user_active_limit',
                nextStep:
                  'You have reached the number of running boxes for your plan; stop or destroy one (session_list) and retry.',
              },
            }),
            session({
              id: 'ses_destroyed',
              normalizedState: 'destroyed',
              rawState: 'destroyed',
              sandboxes: [
                {
                  ordinal: 0,
                  role: 'primary',
                  active: false,
                  state: 'destroyed',
                  sandboxId: 'sbx_1',
                  boundAt: now(),
                  releasedAt: now(),
                },
              ],
            }),
          ],
          nextCursor: null,
        }),
      ),
    )

    await SessionList.run([...runArguments(), '--project-id', 'prj_1'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toContain(
      'ses_failed  failed  project=prj_1\nReason user_active_limit.',
    )
    expect(output(stdoutSpy)).toContain('ses_destroyed  destroyed  project=prj_1')
  })

  it('passes an unknown future state through as a string', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          data: [
            session({
              normalizedState: 'hibernating',
              sandboxes: [
                {
                  ordinal: 0,
                  role: 'primary',
                  active: true,
                  state: 'hibernating',
                  sandboxId: 'sbx_1',
                  boundAt: now(),
                  releasedAt: null,
                },
              ],
              primarySandboxId: 'sbx_1',
            }),
          ],
          nextCursor: null,
        }),
      ),
    )

    await SessionList.run([...runArguments(), '--project-id', 'prj_1'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toContain('ses_1  hibernating  project=prj_1 sandbox=sbx_1')
  })
})

describe('session get command', () => {
  it('reads a hosted Session created over MCP and shows its failure reason', async () => {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        calls.push(new URL(String(input)).pathname)
        return jsonResponse(
          session({
            normalizedState: 'stopped',
            failure: {
              reasonCode: 'api_box_state_conflict',
              nextStep: 'Start the box again before running a command.',
            },
          }),
        )
      }),
    )

    await SessionGet.run([...runArguments(), 'ses_1'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(calls).toEqual(['/v1/sessions/ses_1'])
    expect(output(stdoutSpy)).toContain('ses_1  stopped  project=prj_1')
    expect(output(stdoutSpy)).toContain('Reason api_box_state_conflict.')
  })

  it('reports the hosted api_session_not_found reason for an unknown Session', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          {
            error: {
              code: 'SESSION_NOT_FOUND',
              message: 'The Session was not found',
              reasonCode: 'api_session_not_found',
              nextStep: 'List the project Sessions and use an existing Session ID.',
            },
            requestId: 'request-1',
          },
          404,
        ),
      ),
    )

    await SessionGet.run([...runArguments(), 'ses_missing'], { root: process.cwd() })

    expect(process.exitCode).toBe(1)
    expect(output(stderrSpy)).toContain('Reason api_session_not_found.')
  })

  it('renders a failed box and its admission reason', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          session({
            normalizedState: 'failed',
            rawState: 'admission_denied',
            failure: {
              reasonCode: 'user_active_limit',
              nextStep:
                'You have reached the number of running boxes for your plan; stop or destroy one (session_list) and retry.',
            },
          }),
        ),
      ),
    )

    await SessionGet.run([...runArguments(), 'ses_1'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toContain('ses_1  failed  project=prj_1\nReason user_active_limit.')
  })

  it('renders a destroyed box whose primary binding is destroyed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          session({
            normalizedState: 'destroyed',
            rawState: 'destroyed',
            sandboxes: [
              {
                ordinal: 0,
                role: 'primary',
                active: false,
                state: 'destroyed',
                sandboxId: 'sbx_1',
                boundAt: now(),
                releasedAt: now(),
              },
            ],
          }),
        ),
      ),
    )

    await SessionGet.run([...runArguments(), 'ses_1'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toContain('ses_1  destroyed  project=prj_1')
  })

  it('passes an unknown future state through as a string', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          session({
            normalizedState: 'hibernating',
            sandboxes: [
              {
                ordinal: 0,
                role: 'primary',
                active: true,
                state: 'hibernating',
                sandboxId: 'sbx_1',
                boundAt: now(),
                releasedAt: null,
              },
            ],
            primarySandboxId: 'sbx_1',
          }),
        ),
      ),
    )

    await SessionGet.run([...runArguments(), 'ses_1'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toContain('ses_1  hibernating  project=prj_1 sandbox=sbx_1')
  })
})

describe('session get command with a local Session ID', () => {
  it('resolves a local Session ID to its mapped hosted Session', async () => {
    // A local ID copied from `ocbox ls` is not a hosted ID; one resolver turns
    // it into the mapped `ses_` ID before the read, so the route is the same
    // as for a hosted ID. The login-scoped mapping lookup is stubbed because
    // the store's scope is derived from the real signed-in login, which this
    // table builds through the credential store.
    process.env['OCBOX_PROJECT_ID'] = 'prj_1'
    const localSessionId = '11111111-1111-4111-8111-111111111111'
    const hostedSessionId = 'ses_0123456789abcdef0123456789abcd'
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const path = new URL(String(input)).pathname
        calls.push(path)
        return jsonResponse(session({ id: hostedSessionId }))
      }),
    )
    const { OcboxSandboxProvider } = await import('../../src/providers/ocbox/provider.js')
    vi.spyOn(OcboxSandboxProvider.prototype, 'hostedSessionIdForLocalSession').mockResolvedValue(
      hostedSessionId,
    )
    // Seed a local Session the resolver finds; the hosted mapping read is the
    // stubbed seam above.
    const { LifecycleStore, projectIdForPath } = await import('../../src/lifecycle/index.js')
    const { resolve } = await import('node:path')
    const { SessionIdSchema } = await import('../../src/domain/ids.js')
    const timestamp = now()
    const lifecycle = new LifecycleStore(state, projectIdForPath(resolve(process.cwd())))
    await lifecycle.update((current) => ({
      ...current,
      activeSessionId: SessionIdSchema.parse(localSessionId),
      sessions: {
        [localSessionId]: {
          bindings: [
            {
              boundAt: timestamp,
              id: '44444444-4444-4444-8444-444444444444',
              ordinal: 0,
              releasedAt: timestamp,
              role: 'primary',
              sandboxId: '22222222-2222-4222-8222-222222222222',
              sessionId: localSessionId,
            },
          ],
          createdAt: timestamp,
          currentOperationId: null,
          id: SessionIdSchema.parse(localSessionId),
          projectId: '55555555-5555-4555-8555-555555555555',
          providerVerifiedAt: timestamp,
          sandboxDeletionVerifiedAt: timestamp,
          state: 'destroyed',
          updatedAt: timestamp,
        },
      },
    }))

    await SessionGet.run([...runArguments(), localSessionId], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(calls).toContain(`/v1/sessions/${hostedSessionId}`)
    expect(calls).not.toContain(`/v1/sessions/${localSessionId}`)
  })
})

describe('gpu check command', () => {
  it('sends the GPU query in the MCP units and prints the answer', async () => {
    const calls: { path: string; query: Record<string, string> }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = new URL(String(input))
        calls.push({ path: url.pathname, query: Object.fromEntries(url.searchParams) })
        return jsonResponse({
          ok: true,
          sizeId: 'gpu-small',
          gpu: { type: 'gpu-a', count: 1 },
          maxLifetimeSeconds: 3600,
          price: { microUsdPerHour: 1_500_000 },
          capacityKnown: true,
          lifetimeSeconds: 3600,
          message: 'This box is available.',
        })
      }),
    )

    await GpuCheck.run(
      [
        ...runArguments(),
        '--gpu-type',
        'gpu-a',
        '--gpu-count',
        '1',
        '--lifetime-seconds',
        '3600',
        '--cpu',
        '8',
        '--memory-mib',
        '65536',
        '--disk-gib',
        '100',
        '--json',
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode ?? 0).toBe(0)
    expect(calls).toEqual([
      {
        path: '/v1/gpu-check',
        query: {
          gpuType: 'gpu-a',
          gpuCount: '1',
          lifetimeSeconds: '3600',
          cpu: '8',
          memoryMib: '65536',
          diskGib: '100',
        },
      },
    ])
    const printed = JSON.parse(output(stdoutSpy))
    expect(printed.data.gpuCheck).toMatchObject({ ok: true, sizeId: 'gpu-small' })
  })

  it('shows every problem reason when the GPU box is not possible', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          ok: false,
          reason: 'gpu_unavailable',
          message: 'No box of this size is free right now',
          problems: [
            {
              field: 'gpu',
              reason: 'gpu_unavailable',
              message: 'No box of this size is free right now',
              requested: '1 x gpu-a',
              availableNow: ['gpu-b'],
            },
          ],
          alternatives: [
            {
              sizeId: 'gpu-small-b',
              gpu: { type: 'gpu-b', count: 1 },
              maxLifetimeSeconds: 3600,
              price: { microUsdPerHour: 1_500_000 },
              capacityKnown: true,
            },
          ],
        }),
      ),
    )

    await GpuCheck.run([...runArguments(), '--gpu-type', 'gpu-a', '--gpu-count', '1'], {
      root: process.cwd(),
    })

    // The read succeeded and the answer is printed, but a script can gate on
    // the negative answer: "not possible now" exits 1.
    expect(process.exitCode).toBe(1)
    expect(output(stdoutSpy)).toContain('reason gpu_unavailable')
    expect(output(stdoutSpy)).toContain('Alternatives: gpu-small-b')
  })

  it('exits 1 with a JSON negative answer and 0 with a JSON positive one', async () => {
    const answer = (ok: boolean) =>
      ok
        ? {
            ok: true,
            sizeId: 'gpu-small',
            gpu: { type: 'gpu-a', count: 1 },
            maxLifetimeSeconds: 3600,
            price: { microUsdPerHour: 1_500_000 },
            capacityKnown: true,
            lifetimeSeconds: 3600,
            message: 'This box is available.',
          }
        : {
            ok: false,
            reason: 'gpu_unavailable',
            message: 'No box of this size is free right now',
            problems: [],
            alternatives: [],
          }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(answer(false))),
    )
    await GpuCheck.run([...runArguments(), '--gpu-type', 'gpu-a', '--gpu-count', '1', '--json'], {
      root: process.cwd(),
    })
    expect(process.exitCode).toBe(1)
    expect(JSON.parse(output(stdoutSpy)).data.gpuCheck.ok).toBe(false)

    process.exitCode = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(answer(true))),
    )
    await GpuCheck.run([...runArguments(), '--gpu-type', 'gpu-a', '--gpu-count', '1', '--json'], {
      root: process.cwd(),
    })
    expect(process.exitCode).toBe(0)
  })
})

describe('execution get command', () => {
  it('reads one execution and its result once terminal', async () => {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const path = new URL(String(input)).pathname
        calls.push(path)
        if (path === '/v1/executions/exe_1') {
          return jsonResponse(
            execution({ state: 'completed', exitCode: 0, outputBytes: 5, truncated: false }),
          )
        }
        return jsonResponse({
          kind: 'command',
          exitCode: 0,
          stdout: 'hello',
          stderr: '',
          truncated: false,
          outputBytes: 5,
          outputLimitBytes: 1_048_576,
          encoding: { stdout: 'utf-8', stderr: 'utf-8' },
        })
      }),
    )

    await ExecutionGet.run([...runArguments(), 'exe_1', '--json'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(calls).toEqual(['/v1/executions/exe_1', '/v1/executions/exe_1/result'])
    const printed = JSON.parse(output(stdoutSpy))
    expect(printed.data.execution).toMatchObject({ id: 'exe_1', state: 'completed' })
    expect(printed.data.result).toMatchObject({ kind: 'command', exitCode: 0 })
    expect(printed.data.cursor).toBeNull()
  })

  it('returns the execution while it is still pending', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(execution())),
    )

    await ExecutionGet.run([...runArguments(), 'exe_1', '--json'], { root: process.cwd() })

    const printed = JSON.parse(output(stdoutSpy))
    expect(printed.data.execution.state).toBe('pending')
    expect(printed.data.cursor).toBe('exe_1')
    expect(printed.data.result).toBeUndefined()
  })

  it('points human readers at `ocbox logs` because output is redacted here', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const path = new URL(String(input)).pathname
        if (path === '/v1/executions/exe_1') {
          return jsonResponse(
            execution({ state: 'completed', exitCode: 0, outputBytes: 5, truncated: false }),
          )
        }
        return jsonResponse({
          kind: 'command',
          exitCode: 0,
          stdout: 'hello',
          stderr: '',
          truncated: false,
          outputBytes: 5,
          outputLimitBytes: 1_048_576,
          encoding: { stdout: 'utf-8', stderr: 'utf-8' },
        })
      }),
    )

    await ExecutionGet.run([...runArguments(), 'exe_1'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toBe(
      'Execution exe_1: completed, exit 0\n' +
        'Output is not shown here; run `ocbox logs exe_1` to read it.\n',
    )
  })

  it('does not point at `ocbox logs` when the command produced no output', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const path = new URL(String(input)).pathname
        if (path === '/v1/executions/exe_1') {
          return jsonResponse(execution({ state: 'completed', exitCode: 0, outputBytes: 0 }))
        }
        return jsonResponse({
          kind: 'command',
          exitCode: 0,
          stdout: '',
          stderr: '',
          truncated: false,
          outputBytes: 0,
          outputLimitBytes: 1_048_576,
          encoding: { stdout: 'utf-8', stderr: 'utf-8' },
        })
      }),
    )

    await ExecutionGet.run([...runArguments(), 'exe_1'], { root: process.cwd() })

    expect(output(stdoutSpy)).toBe('Execution exe_1: completed, exit 0\n')
  })

  it('does not point at `ocbox logs` for an execution whose result is not ready yet', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const path = new URL(String(input)).pathname
        if (path === '/v1/executions/exe_1') {
          return jsonResponse(execution({ state: 'running', exitCode: null }))
        }
        return jsonResponse({}, 409)
      }),
    )

    await ExecutionGet.run([...runArguments(), 'exe_1'], { root: process.cwd() })

    expect(output(stdoutSpy)).toBe('Execution exe_1: running\n')
  })

  it('shows the product reason code of a failed execution', async () => {
    const failure = {
      code: 'GPU_BUDGET_EXHAUSTED',
      message: 'The GPU budget for this account is exhausted',
      reasonCode: 'gpu_budget_exhausted',
      retryable: false,
      nextStep: 'Choose a smaller box or wait for the budget window to reset.',
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const path = new URL(String(input)).pathname
        if (path === '/v1/executions/exe_1') {
          return jsonResponse(
            execution({
              state: 'failed',
              exitCode: 1,
              failureKind: 'infrastructure',
              failure,
            }),
          )
        }
        return jsonResponse({ kind: 'infrastructure', error: failure })
      }),
    )

    await ExecutionGet.run([...runArguments(), 'exe_1'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toBe(
      'Execution exe_1: failed, exit 1\nReason gpu_budget_exhausted.\n',
    )
  })

  it('keeps the execution when the result is not ready yet', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const path = new URL(String(input)).pathname
        if (path === '/v1/executions/exe_1') {
          return jsonResponse(
            execution({
              state: 'failed',
              exitCode: 1,
              failureKind: 'infrastructure',
              failure: {
                code: 'BOX_STOPPED',
                message: 'The box stopped before the command finished',
                reasonCode: 'box_stopped',
                retryable: true,
                nextStep: 'Start the box again and retry the command.',
              },
            }),
          )
        }
        return jsonResponse(
          {
            error: {
              code: 'EXECUTION_NOT_COMPLETE',
              message: 'The execution result is not ready yet',
              reasonCode: 'api_execution_not_complete',
              nextStep: 'Poll the execution again.',
            },
            requestId: 'request-1',
          },
          409,
        )
      }),
    )

    await ExecutionGet.run([...runArguments(), 'exe_1', '--json'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    const printed = JSON.parse(output(stdoutSpy))
    expect(printed.data.execution.state).toBe('failed')
    expect(printed.data.result).toBeUndefined()
    expect(printed.data.cursor).toBeNull()
  })
})

describe('operation get command', () => {
  it('reads one operation and shows its stored failure reason', async () => {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        calls.push(new URL(String(input)).pathname)
        return jsonResponse(
          operation({
            state: 'failed',
            progress: 40,
            error: {
              code: 'PROVIDER_TIMEOUT',
              message: 'The provider did not answer',
              reason: 'provider_timeout',
            },
          }),
        )
      }),
    )

    await OperationGet.run([...runArguments(), 'op_1'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(calls).toEqual(['/v1/operations/op_1'])
    expect(output(stdoutSpy)).toBe(
      'Operation op_1: failed (session.start, 40%)\nReason provider_timeout.\n',
    )
  })

  it('shows a product failure reason code and its next step', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          operation({
            state: 'failed',
            progress: 100,
            error: {
              code: 'GPU_BUDGET_EXHAUSTED',
              message: 'The GPU budget for this account is exhausted',
              reasonCode: 'gpu_budget_exhausted',
              retryable: false,
              nextStep: 'Choose a smaller box or wait for the budget window to reset.',
            },
          }),
        ),
      ),
    )

    await OperationGet.run([...runArguments(), 'op_1'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toBe(
      'Operation op_1: failed (session.start, 100%)\nReason gpu_budget_exhausted.\n',
    )
  })
})

describe('operation cancel command', () => {
  it('posts the cancellation with an idempotency key', async () => {
    const calls: { method?: string; path: string; key: string | null }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input))
        calls.push({
          ...(init?.method === undefined ? {} : { method: init.method }),
          path: url.pathname,
          key: new Headers(init?.headers).get('idempotency-key'),
        })
        return jsonResponse(operation({ state: 'cancelled', progress: 0 }), 202)
      }),
    )

    await OperationCancel.run(
      [...runArguments(), 'op_1', '--idempotency-key', 'cancel-operation-1', '--json'],
      { root: process.cwd() },
    )

    expect(process.exitCode ?? 0).toBe(0)
    expect(calls).toEqual([
      { method: 'POST', path: '/v1/operations/op_1/cancel', key: 'cancel-operation-1' },
    ])
    const printed = JSON.parse(output(stdoutSpy))
    expect(printed.data.operation.state).toBe('cancelled')
  })

  it('shows the server reason code when the operation cannot be cancelled', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          {
            error: {
              code: 'OPERATION_NOT_CANCELLABLE',
              reasonCode: 'api_operation_not_cancellable',
              message: 'Completed operation cannot be cancelled',
              nextStep: 'Wait for the operation to finish; it cannot be cancelled.',
            },
            requestId: 'request-1',
          },
          409,
        ),
      ),
    )

    await OperationCancel.run([...runArguments(), 'op_1'], { root: process.cwd() })

    expect(process.exitCode).toBe(1)
    expect(output(stderrSpy)).toContain('Reason api_operation_not_cancellable.')
    expect(output(stderrSpy)).toContain('Next: Wait for the operation to finish')
  })
})

describe('hosted features the service does not serve yet', () => {
  it('exposes preview create in help and refuses without a request', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    expect(PreviewCreate.hidden ?? false).toBe(false)

    await PreviewCreate.run([...runArguments(), '--session', 'ses_1', '--port', '8080'], {
      root: process.cwd(),
    })

    expect(process.exitCode).toBe(1)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toContain('Previews')
    expect(output(stderrSpy)).toContain('is not available on the hosted service yet')
  })
})

describe('wallet get command', () => {
  it('reads the account billing state from GET /v1/billing', async () => {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        calls.push(new URL(String(input)).pathname)
        return jsonResponse({
          plan: 'starter',
          billing: 'credit',
          creditMicroUsd: '12345678',
          boxHoursUsed: 12.5,
          boxHoursCap: 100,
          maxActiveBoxes: 4,
          month: '2026-12',
        })
      }),
    )

    await WalletGet.run([...runArguments()], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(calls).toEqual(['/v1/billing'])
    expect(output(stdoutSpy)).toBe(
      'plan starter; billing credit; credit $12.345678; box-hours 12.5 of 100; max boxes at once 4; month 2026-12\n',
    )
  })

  it('shows absent optional fields as - and keeps an uncapped plan readable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ plan: 'none', boxHoursCap: null })),
    )

    await WalletGet.run([...runArguments()], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toBe(
      'plan none; billing -; credit -; box-hours - of no cap; max boxes at once -; month -\n',
    )
  })

  it('carries the published state in the JSON result envelope', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          plan: 'payg',
          billing: 'credit',
          creditMicroUsd: '-500000',
          boxHoursUsed: 0,
          boxHoursCap: null,
          maxActiveBoxes: 1,
          month: '2026-12',
        }),
      ),
    )

    await WalletGet.run([...runArguments(), '--json'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    const envelope = JSON.parse(output(stdoutSpy))
    expect(envelope.kind).toBe('result')
    expect(envelope.name).toBe('wallet.inspected')
    expect(envelope.data.billing).toEqual({
      plan: 'payg',
      billing: 'credit',
      creditMicroUsd: '-500000',
      boxHoursUsed: 0,
      boxHoursCap: null,
      maxActiveBoxes: 1,
      month: '2026-12',
    })
  })

  it('drops unknown fields a newer service publishes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({ plan: 'starter', billing: 'credit', futureField: 'ignored' }),
      ),
    )

    await WalletGet.run([...runArguments(), '--json'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    const envelope = JSON.parse(output(stdoutSpy))
    expect(envelope.data.billing).toEqual({ plan: 'starter', billing: 'credit' })
  })

  it('says billing is not enabled on a 404 and exits non-zero', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          {
            error: {
              code: 'NOT_FOUND',
              message: 'Resource was not found',
              reasonCode: 'api_resource_not_found',
              nextStep: 'Check the identifier and try again.',
            },
            requestId: 'request-1',
          },
          404,
        ),
      ),
    )

    await WalletGet.run([...runArguments(), '--json'], { root: process.cwd() })

    expect(process.exitCode).toBe(1)
    const envelope = JSON.parse(output(stderrSpy))
    expect(envelope.data.code).toBe('CAPABILITY_UNSUPPORTED')
    expect(envelope.data.message).toBe('Billing is not enabled for this deployment')
    expect(envelope.data.details.reasonCode).toBe('cli_billing_not_enabled')
  })

  it('prints the same 404 refusal for a human reader', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 404 })),
    )

    await WalletGet.run([...runArguments()], { root: process.cwd() })

    expect(process.exitCode).toBe(1)
    expect(output(stderrSpy)).toContain('Billing is not enabled for this deployment')
    expect(output(stderrSpy)).toContain('Reason cli_billing_not_enabled.')
  })

  it('passes a non-404 failure through the standard API mapping', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          {
            error: { code: 'SERVICE_UNAVAILABLE', message: 'Billing is down' },
            requestId: 'request-1',
          },
          503,
        ),
      ),
    )

    await WalletGet.run([...runArguments()], { root: process.cwd() })

    expect(process.exitCode).toBe(1)
    expect(output(stderrSpy)).toContain('Billing is down')
    expect(output(stderrSpy)).not.toContain('not enabled')
  })
})

describe('usage list command', () => {
  it('is hidden and explains that usage events are no longer published', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    expect(UsageList.hidden).toBe(true)

    await UsageList.run([...runArguments(), '--limit', '10'], { root: process.cwd() })

    expect(process.exitCode).toBe(1)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toContain('Billing usage events are no longer published')
    expect(output(stderrSpy)).toContain('Reason cli_billing_usage_removed.')
    expect(output(stderrSpy)).toContain('`ocbox wallet get`')
  })
})
