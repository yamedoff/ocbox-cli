import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ListSessions from '../../src/commands/ls.js'
import { DEFAULT_PROJECT_CONFIG } from '../../src/cli/runtime.js'
import { OperationIdSchema, SandboxIdSchema, SessionIdSchema } from '../../src/domain/ids.js'
import { UtcTimestampSchema } from '../../src/domain/timestamps.js'
import { LifecycleStore, projectIdForPath } from '../../src/lifecycle/index.js'
import { testSpec } from '../providers/doubles.js'

const originalExitCode = process.exitCode
const originalEnvironment = { ...process.env }
const roots: string[] = []
let root: string
let state: string
let config: string
let stdoutSpy: ReturnType<typeof vi.spyOn>

const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const SANDBOX_ID = '22222222-2222-4222-8222-222222222222'
const OPERATION_ID = '33333333-3333-4333-8333-333333333333'
const REQUEST_ID = '44444444-4444-4444-8444-444444444444'
const HOSTED_OPERATION = 'op_hosted_123'
const PROJECT_ID = '55555555-5555-4555-8555-555555555555'

function output(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
}

const runArguments = () => ['--config', config, '--state-dir', state]

beforeEach(async () => {
  process.exitCode = 0
  root = await mkdtemp(join(tmpdir(), 'ocbox-ls-json-'))
  roots.push(root)
  process.env['HOME'] = join(root, 'home')
  process.env['XDG_CONFIG_HOME'] = join(root, 'config')
  process.env['XDG_STATE_HOME'] = join(root, 'state-home')
  process.env['APPDATA'] = join(root, 'appdata')
  process.env['LOCALAPPDATA'] = join(root, 'localappdata')
  process.env['USERPROFILE'] = join(root, 'userprofile')
  state = join(root, 'state')
  config = join(root, 'opencloudbox.toml')
  // The fake provider records no hosted Operation, which exercises the
  // "local only" branch of the structured output.
  await writeFile(config, DEFAULT_PROJECT_CONFIG)
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
})

afterEach(async () => {
  stdoutSpy?.mockRestore()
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

/** One Session with a running local Operation and an optional hosted pair. */
async function seed(hostedOperation: boolean): Promise<void> {
  const spec = testSpec()
  const store = new LifecycleStore(state, projectIdForPath(process.cwd()))
  const now = UtcTimestampSchema.parse(new Date().toISOString())
  await store.update((current) => ({
    ...current,
    activeSessionId: SessionIdSchema.parse(SESSION_ID),
    hostedMappings: hostedOperation
      ? {
          scope: {
            [SANDBOX_ID]: {
              createdAt: now,
              deleted: false,
              hostedSessionId: 'ses_0123456789abcdef0123456789abcd',
              hostedSandboxId: 'bnd_0123456789abcdef0123456789abcd',
              lastHostedOperation: {
                hostedOperationId: HOSTED_OPERATION,
                localOperationId: OperationIdSchema.parse(OPERATION_ID),
              },
              localId: SandboxIdSchema.parse(SANDBOX_ID),
              localProjectId: projectIdForPath(process.cwd()),
              localSessionId: SessionIdSchema.parse(SESSION_ID),
              // A valid SandboxSpec, copied from the shared fixture shape.
              spec,
              stale: false,
              updatedAt: now,
            },
          },
        }
      : {},
    operations: {
      [OPERATION_ID]: {
        action: 'stop',
        completedAt: null,
        createdAt: now,
        id: OperationIdSchema.parse(OPERATION_ID),
        idempotencyKey: `stop:${SESSION_ID}:${OPERATION_ID}`,
        idempotencyResolution: null,
        providerVerifiedAt: null,
        requestId: REQUEST_ID,
        sandboxId: SandboxIdSchema.parse(SANDBOX_ID),
        sessionId: SessionIdSchema.parse(SESSION_ID),
        startedAt: now,
        status: 'running',
      },
    },
    sessions: {
      [SESSION_ID]: {
        bindings: [
          {
            boundAt: now,
            id: randomUUID(),
            ordinal: 0,
            releasedAt: null,
            role: 'primary',
            sandboxId: SandboxIdSchema.parse(SANDBOX_ID),
            sessionId: SessionIdSchema.parse(SESSION_ID),
          },
        ],
        createdAt: now,
        currentOperationId: OperationIdSchema.parse(OPERATION_ID),
        id: SessionIdSchema.parse(SESSION_ID),
        projectId: PROJECT_ID,
        providerVerifiedAt: null,
        sandboxDeletionVerifiedAt: null,
        state: 'stopping',
        updatedAt: now,
      },
    },
  }))
}

describe('ocbox ls --json operation identity', () => {
  it('prints the local operation id only under localOperationId', async () => {
    await seed(false)

    await ListSessions.run([...runArguments(), '--json'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    const printed = JSON.parse(output(stdoutSpy))
    const view = printed.data[0]
    // The local ID names nothing on the hosted API, so `operation` is null and
    // the local ID is named for what it is.
    expect(view.operation).toBeNull()
    expect(view.localOperationId).toBe(OPERATION_ID)
  })

  it('prints the hosted operation id when the mapping recorded one', async () => {
    await seed(true)

    await ListSessions.run([...runArguments(), '--json'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    const printed = JSON.parse(output(stdoutSpy))
    const view = printed.data[0]
    // `ocbox operation get op_hosted_123` now names a real hosted Operation.
    expect(view.operation).toBe(HOSTED_OPERATION)
    expect(view.localOperationId).toBe(OPERATION_ID)
  })
})
