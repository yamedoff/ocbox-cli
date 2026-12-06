import { describe, expect, it } from 'vitest'
import { DEFAULT_PROJECT_CONFIG } from '../../src/cli/runtime.js'
import { parseProjectConfig, toSandboxSpec } from '../../src/config/index.js'
import type { OcboxError } from '../../src/errors/index.js'
import { parseExecArguments } from '../../src/execution/cli-arguments.js'
import { MemoryOperationCheckpointStore } from '../../src/providers/ocbox/operations.js'
import {
  executionWaitDeadlineMilliseconds,
  OcboxSandboxProvider,
} from '../../src/providers/ocbox/provider.js'
import {
  ADMISSION_MESSAGES,
  assertHostedMemoryMib,
  hostedMemoryMib,
  requestedSpecFromConfig,
  requestedSpecFromFlags,
  SIZE_REFUSAL_MESSAGES,
} from '../../src/providers/ocbox/requested-spec.js'
import { REDACTED_VALUE, redactForOutput } from '../../src/security/redaction.js'
import {
  errorResponse,
  HOSTED_PROJECT,
  HOSTED_SANDBOX,
  HOSTED_SESSION,
  hostedOperationFixture,
  hostedSessionFixture,
  jsonResponse,
  LOCAL_IDS,
  operationContext,
  seededApi,
  testSpec,
} from './doubles.js'

function projectFixture(): Record<string, unknown> {
  return {
    createdAt: '2026-09-12T10:00:00.000Z',
    id: HOSTED_PROJECT,
    name: 'hosted project',
    updatedAt: '2026-09-12T10:00:00.000Z',
  }
}

function routeFetch(scenario: 'happy' | 'incompatible' | 'missing-project') {
  return (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    if (url.endsWith(`/projects/${HOSTED_PROJECT}`) && method === 'GET') {
      if (scenario === 'missing-project') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: { code: 'NOT_FOUND', message: 'no' },
              requestId: LOCAL_IDS.request,
            }),
            {
              headers: { 'x-request-id': LOCAL_IDS.request },
              status: 404,
            },
          ),
        )
      }
      return Promise.resolve(jsonResponse(projectFixture()))
    }
    if (url.endsWith(`/projects/${HOSTED_PROJECT}/sessions`) && method === 'POST') {
      return Promise.resolve(jsonResponse(hostedOperationFixture({}), 202))
    }
    if (url.includes('/operations/') && method === 'GET') {
      return Promise.resolve(jsonResponse(hostedOperationFixture({})))
    }
    if (url.endsWith(`/sessions/${HOSTED_SESSION}`) && method === 'GET') {
      if (scenario === 'incompatible') {
        return Promise.resolve(
          jsonResponse(
            hostedSessionFixture({
              sandboxes: [
                {
                  active: true,
                  boundAt: '2026-09-12T10:00:00.000Z',
                  ordinal: 0,
                  releasedAt: null,
                  role: 'primary',
                  sandboxId: 'sbx_a',
                  state: 'running',
                },
                {
                  active: true,
                  boundAt: '2026-09-12T10:00:01.000Z',
                  ordinal: 1,
                  releasedAt: null,
                  role: 'primary',
                  sandboxId: 'sbx_b',
                  state: 'running',
                },
              ],
            }),
          ),
        )
      }
      return Promise.resolve(jsonResponse(hostedSessionFixture({})))
    }
    if (url.includes(`/sessions/${HOSTED_SESSION}/start`) && method === 'POST') {
      return Promise.resolve(
        jsonResponse(hostedOperationFixture({ id: 'op_start_1', kind: 'session_start' }), 202),
      )
    }
    return Promise.resolve(jsonResponse({}))
  }
}

describe('hosted ocbox provider lifecycle', () => {
  it('creates a sandbox from the ordered primary binding with replay metadata', async () => {
    const { api } = await seededApi(routeFetch('happy'))
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    const context = operationContext()
    const result = await provider.create(
      context as never,
      {
        adoption: {
          metadata: { operationId: context.operationId, sessionId: LOCAL_IDS.session },
          strategy: 'serialize_then_reconcile',
        },
        projectId: LOCAL_IDS.project,
        sessionId: LOCAL_IDS.session,
        specification: testSpec() as never,
      } as never,
    )
    expect(result.sandbox.provider).toBe('ocbox')
    expect(result.sandbox.providerSandboxId).toBe('sbx_hosted_1')
    expect(result.operation.action).toBe('create')
    expect(result.operation.id).toBe(context.operationId)
    expect(result.operation.providerVerifiedAt).toBe(result.sandbox.lifecycle.observedAt)
    const fetched = await provider.get(
      { issuedAt: context.issuedAt, requestId: context.requestId } as never,
      {
        sandboxId: result.sandbox.id,
      } as never,
    )
    expect(fetched?.id).toBe(result.sandbox.id)
  })

  it('does not expose the retired hosted source upload route', async () => {
    const { api } = await seededApi(routeFetch('happy'))
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    expect('uploadSource' in provider).toBe(false)
  })

  it('maps a valid hosted effectiveSpec into the Sandbox specification', async () => {
    const effectiveSpec = { ...testSpec(), cpu: { millicores: 2000 } }
    const { api } = await seededApi((input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith(`/projects/${HOSTED_PROJECT}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(projectFixture()))
      }
      if (url.endsWith(`/projects/${HOSTED_PROJECT}/sessions`) && method === 'POST') {
        return Promise.resolve(jsonResponse(hostedOperationFixture({}), 202))
      }
      if (url.includes('/operations/') && method === 'GET') {
        return Promise.resolve(jsonResponse(hostedOperationFixture({})))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(hostedSessionFixture({ effectiveSpec })))
      }
      return Promise.resolve(jsonResponse({}))
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      now: () => '2026-09-12T10:02:00.000Z',
    })
    const context = operationContext()
    const result = await provider.create(
      context as never,
      {
        adoption: {
          metadata: { operationId: context.operationId, sessionId: LOCAL_IDS.session },
          strategy: 'serialize_then_reconcile',
        },
        projectId: LOCAL_IDS.project,
        sessionId: LOCAL_IDS.session,
        specification: testSpec() as never,
      } as never,
    )
    expect(result.sandbox.specification.effective).toEqual(effectiveSpec)
    expect(result.sandbox.specification.effective?.operatingSystem).toBe('linux')
    expect(result.sandbox.specification.effectiveObservedAt).toBe('2026-09-12T10:02:00.000Z')
    expect(result.sandbox.specification.requested).toEqual(testSpec())
    expect(result.sandbox.provider).toBe('ocbox')
    expect(result.sandbox.providerSandboxId).toBe('sbx_hosted_1')
    expect(result.sandbox.lifecycle.rawState).toBe('running')
    expect(result.sandbox.lifecycle.normalizedState).toBe('running')
  })

  it('maps the hosted public scalar effective fields onto the full specification', async () => {
    const effectiveSpec = {
      cpu: 2,
      memory: 4096,
      region: 'eu-west',
      runtime: 'managed',
      lifetimeSeconds: 1800,
    }
    const { api } = await seededApi((input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith(`/projects/${HOSTED_PROJECT}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(projectFixture()))
      }
      if (url.endsWith(`/projects/${HOSTED_PROJECT}/sessions`) && method === 'POST') {
        return Promise.resolve(jsonResponse(hostedOperationFixture({}), 202))
      }
      if (url.includes('/operations/') && method === 'GET') {
        return Promise.resolve(jsonResponse(hostedOperationFixture({})))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(hostedSessionFixture({ effectiveSpec })))
      }
      return Promise.resolve(jsonResponse({}))
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      now: () => '2026-09-12T10:02:00.000Z',
    })
    const context = operationContext()
    const result = await provider.create(
      context as never,
      {
        adoption: {
          metadata: { operationId: context.operationId, sessionId: LOCAL_IDS.session },
          strategy: 'serialize_then_reconcile',
        },
        projectId: LOCAL_IDS.project,
        sessionId: LOCAL_IDS.session,
        specification: testSpec() as never,
      } as never,
    )
    const effective = result.sandbox.specification.effective
    expect(effective).not.toBeNull()
    expect(effective?.cpu.millicores).toBe(2000)
    expect(effective?.memory.bytes).toBe(4096 * 2 ** 20)
    expect(effective?.region).toBe('eu-west')
    expect(effective?.image).toEqual(testSpec()['image'])
    expect(result.sandbox.specification.effectiveObservedAt).toBe('2026-09-12T10:02:00.000Z')
  })

  it('uses the observed hosted image and region when the local config omitted them', async () => {
    const effectiveSpec = {
      cpu: 1,
      memory: 2048,
      image: 'opencloudbox/node:24',
      region: 'eu-west',
    }
    const { api } = await seededApi((input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith(`/projects/${HOSTED_PROJECT}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(projectFixture()))
      }
      if (url.endsWith(`/projects/${HOSTED_PROJECT}/sessions`) && method === 'POST') {
        return Promise.resolve(jsonResponse(hostedOperationFixture({}), 202))
      }
      if (url.includes('/operations/') && method === 'GET') {
        return Promise.resolve(jsonResponse(hostedOperationFixture({})))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(hostedSessionFixture({ effectiveSpec })))
      }
      return Promise.resolve(jsonResponse({}))
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      now: () => '2026-09-12T10:02:00.000Z',
      requestedSpec: { cpu: 1 },
    })
    const context = operationContext()
    const result = await provider.create(
      context as never,
      {
        adoption: {
          metadata: { operationId: context.operationId, sessionId: LOCAL_IDS.session },
          strategy: 'serialize_then_reconcile',
        },
        projectId: LOCAL_IDS.project,
        sessionId: LOCAL_IDS.session,
        specification: testSpec() as never,
      } as never,
    )
    expect(result.sandbox.specification.requested.image).toEqual({
      kind: 'image',
      reference: 'opencloudbox/node:24',
    })
    expect(result.sandbox.specification.requested.region).toBe('eu-west')
  })

  it('shows the observed image and region when the hosted config omits them', async () => {
    const effectiveSpec = {
      ...testSpec(),
      image: { kind: 'template', reference: 'node-24' },
      region: 'eu',
    }
    const { api } = await seededApi((input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith(`/projects/${HOSTED_PROJECT}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(projectFixture()))
      }
      if (url.endsWith(`/projects/${HOSTED_PROJECT}/sessions`) && method === 'POST') {
        return Promise.resolve(jsonResponse(hostedOperationFixture({}), 202))
      }
      if (url.includes('/operations/') && method === 'GET') {
        return Promise.resolve(jsonResponse(hostedOperationFixture({})))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(hostedSessionFixture({ effectiveSpec })))
      }
      return Promise.resolve(jsonResponse({}))
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      now: () => '2026-09-12T10:02:00.000Z',
      requestedSpec: { cpu: 1 },
    })
    const context = operationContext()
    const result = await provider.create(
      context as never,
      {
        adoption: {
          metadata: { operationId: context.operationId, sessionId: LOCAL_IDS.session },
          strategy: 'serialize_then_reconcile',
        },
        projectId: LOCAL_IDS.project,
        sessionId: LOCAL_IDS.session,
        specification: testSpec() as never,
      } as never,
    )
    expect(result.sandbox.specification.requested.image).toEqual({
      kind: 'template',
      reference: 'node-24',
    })
    expect(result.sandbox.specification.requested.region).toBe('eu')
  })

  it('shows the hosted session requested image and region and keeps public secret metadata readable', async () => {
    const sessionRequestedSpec = { image: 'node-24', region: 'eu' }
    const { api } = await seededApi((input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith(`/projects/${HOSTED_PROJECT}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(projectFixture()))
      }
      if (url.endsWith(`/projects/${HOSTED_PROJECT}/sessions`) && method === 'POST') {
        return Promise.resolve(jsonResponse(hostedOperationFixture({}), 202))
      }
      if (url.includes('/operations/') && method === 'GET') {
        return Promise.resolve(jsonResponse(hostedOperationFixture({})))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}`) && method === 'GET') {
        return Promise.resolve(
          jsonResponse(
            hostedSessionFixture({ effectiveSpec: {}, requestedSpec: sessionRequestedSpec }),
          ),
        )
      }
      return Promise.resolve(jsonResponse({}))
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      now: () => '2026-09-12T10:02:00.000Z',
      // The local config still carries the offline defaults; the Session answer wins.
      requestedSpec: { image: 'fake-node-24', region: 'local' },
    })
    const specification = {
      ...testSpec(),
      environment: {
        name: 'development',
        secretReferenceIds: ['ocbox:project/reference'],
        variableNames: [],
      },
    }
    const context = operationContext()
    const result = await provider.create(
      context as never,
      {
        adoption: {
          metadata: { operationId: context.operationId, sessionId: LOCAL_IDS.session },
          strategy: 'serialize_then_reconcile',
        },
        projectId: LOCAL_IDS.project,
        sessionId: LOCAL_IDS.session,
        specification: specification as never,
      } as never,
    )
    expect(result.sandbox.specification.requested.image).toEqual({
      kind: 'image',
      reference: 'node-24',
    })
    expect(result.sandbox.specification.requested.region).toBe('eu')
    expect(result.sandbox.specification.effective).not.toBeNull()
    expect(result.sandbox.specification.effective?.image).toEqual({
      kind: 'image',
      reference: 'node-24',
    })
    expect(result.sandbox.specification.effective?.region).toBe('eu')
    expect(result.sandbox.specification.effectiveObservedAt).toBe('2026-09-12T10:02:00.000Z')

    const fetched = await provider.get(
      { issuedAt: context.issuedAt, requestId: context.requestId } as never,
      { sandboxId: result.sandbox.id } as never,
    )
    expect(fetched?.specification.requested.image).toEqual({
      kind: 'image',
      reference: 'node-24',
    })
    expect(fetched?.specification.requested.region).toBe('eu')
    expect(fetched?.specification.effective?.image).toEqual({
      kind: 'image',
      reference: 'node-24',
    })
    expect(fetched?.specification.effective?.region).toBe('eu')

    const redacted = redactForOutput({
      capabilities: { secretExposureModes: ['unsupported'] },
      specification: fetched?.specification,
    })
    expect(redacted).toMatchObject({
      capabilities: { secretExposureModes: ['unsupported'] },
      specification: {
        requested: {
          environment: { secretReferenceIds: ['ocbox:project/reference'] },
          image: { kind: 'image', reference: 'node-24' },
          region: 'eu',
        },
      },
    })
    expect(
      redactForOutput({
        secretReferenceIds: ['ocbox:project/reference', 'sk-abcdefghijklmnop'],
      }),
    ).toEqual({
      secretReferenceIds: ['ocbox:project/reference', REDACTED_VALUE],
    })
  })

  it('leaves an absent or unparseable hosted effectiveSpec unobserved and never promotes requested', async () => {
    const { api } = await seededApi((input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith(`/projects/${HOSTED_PROJECT}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(projectFixture()))
      }
      if (url.endsWith(`/projects/${HOSTED_PROJECT}/sessions`) && method === 'POST') {
        return Promise.resolve(jsonResponse(hostedOperationFixture({}), 202))
      }
      if (url.includes('/operations/') && method === 'GET') {
        return Promise.resolve(jsonResponse(hostedOperationFixture({})))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}`) && method === 'GET') {
        return Promise.resolve(
          jsonResponse(
            hostedSessionFixture({
              requestedSpec: {},
              effectiveSpec: { operatingSystem: 'linux' },
            }),
          ),
        )
      }
      return Promise.resolve(jsonResponse({}))
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      now: () => '2026-09-12T10:02:00.000Z',
    })
    const context = operationContext()
    const result = await provider.create(
      context as never,
      {
        adoption: {
          metadata: { operationId: context.operationId, sessionId: LOCAL_IDS.session },
          strategy: 'serialize_then_reconcile',
        },
        projectId: LOCAL_IDS.project,
        sessionId: LOCAL_IDS.session,
        specification: testSpec() as never,
      } as never,
    )
    expect(result.sandbox.specification.effective).toBeNull()
    expect(result.sandbox.specification.effectiveObservedAt).toBeNull()
    expect(result.sandbox.specification.requested).toEqual(testSpec())
  })

  it('maps a non-Linux hosted effectiveSpec without substituting the Linux request', async () => {
    const requested = testSpec()
    const effectiveSpec = { ...requested, operatingSystem: 'windows' }
    const { api } = await seededApi((input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith(`/projects/${HOSTED_PROJECT}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(projectFixture()))
      }
      if (url.endsWith(`/projects/${HOSTED_PROJECT}/sessions`) && method === 'POST') {
        return Promise.resolve(jsonResponse(hostedOperationFixture({}), 202))
      }
      if (url.includes('/operations/') && method === 'GET') {
        return Promise.resolve(jsonResponse(hostedOperationFixture({})))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(hostedSessionFixture({ effectiveSpec })))
      }
      return Promise.resolve(jsonResponse({}))
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      now: () => '2026-09-12T10:02:00.000Z',
    })
    const context = operationContext()
    const result = await provider.create(
      context as never,
      {
        adoption: {
          metadata: { operationId: context.operationId, sessionId: LOCAL_IDS.session },
          strategy: 'serialize_then_reconcile',
        },
        projectId: LOCAL_IDS.project,
        sessionId: LOCAL_IDS.session,
        specification: requested as never,
      } as never,
    )
    expect(result.sandbox.specification.effective?.operatingSystem).toBe('windows')
    expect(result.sandbox.specification.requested.operatingSystem).toBe('linux')
  })

  it('rejects incompatible multi-binding servers instead of targeting silently', async () => {
    const { api } = await seededApi(routeFetch('incompatible'))
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    const context = operationContext()
    await expect(
      provider.create(
        context as never,
        {
          adoption: {
            metadata: { operationId: context.operationId, sessionId: LOCAL_IDS.session },
            strategy: 'serialize_then_reconcile',
          },
          projectId: LOCAL_IDS.project,
          sessionId: LOCAL_IDS.session,
          specification: testSpec() as never,
        } as never,
      ),
    ).rejects.toMatchObject({
      code: 'INVALID_STATE',
      providerCode: 'MULTIPLE_ACTIVE_PRIMARY_BINDINGS',
    })
  })

  it('maps a missing hosted project without trusting provider IDs', async () => {
    const { api } = await seededApi(routeFetch('missing-project'))
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    const context = operationContext()
    await expect(
      provider.create(
        context as never,
        {
          adoption: {
            metadata: { operationId: context.operationId, sessionId: LOCAL_IDS.session },
            strategy: 'serialize_then_reconcile',
          },
          projectId: LOCAL_IDS.project,
          sessionId: LOCAL_IDS.session,
          specification: testSpec() as never,
        } as never,
      ),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND' })
  })

  it('keeps a REST 404 code and message instead of a generic lookup text', async () => {
    const { api } = await seededApi(routeFetch('missing-project'))
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    const context = operationContext()

    await expect(
      provider.create(
        context as never,
        {
          adoption: {
            metadata: { operationId: context.operationId, sessionId: LOCAL_IDS.session },
            strategy: 'serialize_then_reconcile',
          },
          projectId: LOCAL_IDS.project,
          sessionId: LOCAL_IDS.session,
          specification: testSpec() as never,
        } as never,
      ),
    ).rejects.toMatchObject({
      code: 'PROJECT_NOT_FOUND',
      providerCode: 'NOT_FOUND',
      message: 'no',
    })
  })

  it('keeps bearer material out of errors and diagnostics', async () => {
    const seen: string[] = []
    const { api } = await seededApi((input, init) => {
      seen.push(new Headers(init?.headers).get('authorization') ?? '')
      return routeFetch('happy')(input, init)
    })
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    const context = operationContext()
    const result = await provider.create(
      context as never,
      {
        adoption: {
          metadata: { operationId: context.operationId, sessionId: LOCAL_IDS.session },
          strategy: 'serialize_then_reconcile',
        },
        projectId: LOCAL_IDS.project,
        sessionId: LOCAL_IDS.session,
        specification: testSpec() as never,
      } as never,
    )
    expect(seen[0]?.startsWith('Bearer ')).toBe(true)
    expect(JSON.stringify(result)).not.toContain(seen[0]?.replace('Bearer ', '') ?? 'a'.repeat(48))
  })

  it('resumes a lifecycle wait from a durable checkpoint after a provider restart', async () => {
    const store = new MemoryOperationCheckpointStore()
    const context = operationContext()
    const request = {
      adoption: {
        metadata: { operationId: context.operationId, sessionId: LOCAL_IDS.session },
        strategy: 'serialize_then_reconcile',
      },
      projectId: LOCAL_IDS.project,
      sessionId: LOCAL_IDS.session,
      specification: testSpec() as never,
    }
    const { api: first } = await seededApi(routeFetch('happy'))
    const providerA = new OcboxSandboxProvider({
      api: first,
      checkpointDurability: 'durable',
      checkpointStore: store,
      hostedProjectId: HOSTED_PROJECT,
    })
    await providerA.create(context as never, request as never)

    let operationsPolls = 0
    const { api: restarted } = await seededApi((input, init) => {
      if (String(input).includes('/operations/')) {
        operationsPolls += 1
        return Promise.reject(new Error('restarted waiter must not poll operations'))
      }
      return routeFetch('happy')(input, init)
    })
    const providerB = new OcboxSandboxProvider({
      api: restarted,
      checkpointDurability: 'durable',
      checkpointStore: store,
      hostedProjectId: HOSTED_PROJECT,
    })
    const result = await providerB.create(context as never, request as never)
    expect(result.sandbox.providerSandboxId).toBe('sbx_hosted_1')
    expect(operationsPolls).toBe(0)
  })

  it('defaults to an explicit ephemeral policy and rejects durable without a store', async () => {
    const { api } = await seededApi(routeFetch('happy'))
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    expect(provider.checkpointDurability).toBe('ephemeral')
    expect(
      () =>
        new OcboxSandboxProvider({
          api,
          checkpointDurability: 'durable',
          hostedProjectId: HOSTED_PROJECT,
        }),
    ).toThrow(TypeError)
  })

  it('binds the execution wait deadline to the requested timeout or advertised maximum', () => {
    expect(executionWaitDeadlineMilliseconds(600_000, 3_600_000)).toBe(630_000)
    expect(executionWaitDeadlineMilliseconds(null, 3_600_000)).toBe(3_630_000)
    expect(executionWaitDeadlineMilliseconds(600_000, 3_600_000)).toBeGreaterThan(600_000)
    expect(executionWaitDeadlineMilliseconds(null, 3_600_000)).toBeGreaterThan(3_600_000)
  })

  it('returns a live execution handle promptly and keeps mid-flight cancel reachable', async () => {
    const HOSTED_EXECUTION = 'exec_hosted_1'
    const STARTED_AT = '2026-09-12T10:00:00.000Z'
    const cancelled: string[] = []
    const { api } = await seededApi((input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith(`/projects/${HOSTED_PROJECT}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(projectFixture()))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(hostedSessionFixture({})))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}/executions`) && method === 'POST') {
        return Promise.resolve(
          jsonResponse(
            {
              createdAt: STARTED_AT,
              id: HOSTED_EXECUTION,
              sandboxId: HOSTED_SANDBOX,
              sessionId: HOSTED_SESSION,
              state: 'running',
            },
            202,
          ),
        )
      }
      if (url.includes(`/executions/${HOSTED_EXECUTION}/events`)) {
        if (!url.includes('cursor=')) {
          return Promise.resolve(
            jsonResponse({
              data: [
                {
                  at: '2026-09-12T10:00:00.000Z',
                  kind: 'started',
                  message: '',
                  sequence: 0,
                  stream: null,
                },
                {
                  at: '2026-09-12T10:00:01.000Z',
                  kind: 'stdout',
                  message: 'hi',
                  sequence: 1,
                  stream: 'stdout',
                },
              ],
              nextCursor: 'cursor_live',
            }),
          )
        }
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal
          const onAbort = (): void =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          if (signal?.aborted === true) onAbort()
          else signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      if (url.includes(`/executions/${HOSTED_EXECUTION}/cancel`) && method === 'POST') {
        cancelled.push('cancel')
        return Promise.resolve(jsonResponse({ id: HOSTED_EXECUTION, state: 'cancelled' }, 202))
      }
      return Promise.resolve(jsonResponse({}))
    })
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    provider.seedForTests({
      hostedSandboxId: HOSTED_SANDBOX,
      hostedSessionId: HOSTED_SESSION,
      localId: LOCAL_IDS.sandbox,
      localProjectId: LOCAL_IDS.project,
      localSessionId: LOCAL_IDS.session,
      spec: testSpec() as never,
    })
    const context = operationContext()
    const handle = await Promise.race([
      provider.exec.execute(
        context as never,
        {
          command: { mode: 'argv', argv: ['sleep', '30'] },
          environment: {},
          sandboxId: LOCAL_IDS.sandbox,
          timeoutMilliseconds: 3_600_000,
          workingDirectory: null,
        } as never,
      ),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error('execute blocked on completion')), 1_000),
      ),
    ])
    expect(handle.execution.status).toBe('running')
    let settled = false
    void handle.result.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    const iterator = handle.events[Symbol.asyncIterator]()
    const started = await iterator.next()
    const stdout = await iterator.next()
    expect(started.value?.type).toBe('started')
    expect(stdout.value?.type).toBe('stdout')
    expect(settled).toBe(false)
    const operation = await provider.exec.cancel(
      context as never,
      {
        executionId: handle.execution.id,
      } as never,
    )
    expect(operation.action).toBe('exec_cancel')
    expect(cancelled).toEqual(['cancel'])
    await expect(handle.result).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' })
  })

  it('releases the parked event poll and transport when the event stream consumer stops', async () => {
    // The refused-cancel path: nobody cancels remotely, the consumer of the
    // event stream simply stops reading. An async generator parked in an
    // `await` does not settle `return()` on Node, so the provider itself must
    // release the parked poll and abort its HTTP wait when its iterator is
    // released. Otherwise one refused cancel leaves a live request (and its
    // socket) for the rest of the process.
    const HOSTED_EXECUTION = 'exec_hosted_1'
    const STARTED_AT = '2026-09-12T10:00:00.000Z'
    let parkedPolls = 0
    let pendingPollSignal: AbortSignal | null | undefined
    const { api } = await seededApi((input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith(`/projects/${HOSTED_PROJECT}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(projectFixture()))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(hostedSessionFixture({})))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}/executions`) && method === 'POST') {
        return Promise.resolve(
          jsonResponse(
            {
              createdAt: STARTED_AT,
              id: HOSTED_EXECUTION,
              sandboxId: HOSTED_SANDBOX,
              sessionId: HOSTED_SESSION,
              state: 'running',
            },
            202,
          ),
        )
      }
      if (url.includes(`/executions/${HOSTED_EXECUTION}/events`)) {
        if (!url.includes('cursor=')) {
          return Promise.resolve(
            jsonResponse({
              data: [
                {
                  at: STARTED_AT,
                  kind: 'started',
                  message: '',
                  sequence: 0,
                  stream: null,
                },
              ],
              nextCursor: 'cursor_live',
            }),
          )
        }
        parkedPolls += 1
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal
          pendingPollSignal = signal
          const onAbort = (): void =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          if (signal?.aborted === true) onAbort()
          else signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      return Promise.resolve(jsonResponse({}))
    })
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    provider.seedForTests({
      hostedSandboxId: HOSTED_SANDBOX,
      hostedSessionId: HOSTED_SESSION,
      localId: LOCAL_IDS.sandbox,
      localProjectId: LOCAL_IDS.project,
      localSessionId: LOCAL_IDS.session,
      spec: testSpec() as never,
    })
    const handle = await provider.exec.execute(
      operationContext() as never,
      {
        command: { mode: 'argv', argv: ['sleep', '30'] },
        environment: {},
        sandboxId: LOCAL_IDS.sandbox,
        timeoutMilliseconds: 3_600_000,
        workingDirectory: null,
      } as never,
    )
    const iterator = handle.events[Symbol.asyncIterator]()
    expect((await iterator.next()).value?.type).toBe('started')
    // The second read parks on the real transport poll the provider opened.
    const parkedRead = iterator.next().then((result) => ({ kind: 'settled', result }))
    for (let turn = 0; turn < 500 && pendingPollSignal === undefined; turn += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 5))
    }
    expect(parkedPolls).toBe(1)
    expect(pendingPollSignal?.aborted).toBe(false)
    // Released the way `for await ... break` releases a stream: the iterator's
    // own return(), not the remote cancel the provider exposes separately. A
    // bounded race keeps a regression a prompt assertion, not a hung suite.
    const released = iterator.return?.(undefined)
    expect(
      await Promise.race([
        released,
        new Promise<'still_parked'>((resolve) =>
          setTimeout(() => resolve('still_parked'), 1_000).unref(),
        ),
      ]),
    ).toEqual({ done: true, value: undefined })
    expect(pendingPollSignal?.aborted).toBe(true)
    expect(
      await Promise.race([
        parkedRead,
        new Promise<'still_parked'>((resolve) =>
          setTimeout(() => resolve('still_parked'), 1_000).unref(),
        ),
      ]),
    ).toEqual({ kind: 'settled', result: { done: true, value: undefined } })
    // Later reads answer `done` at once instead of opening a new wait.
    expect(await iterator.next()).toEqual({ done: true, value: undefined })
    // The released wait settles as a typed cancellation, never a command
    // result or an infinite hang.
    await expect(handle.result).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' })
  })

  it('sends --timeout-seconds 300 and --timeout 300000 as timeoutSeconds 300', async () => {
    const HOSTED_EXECUTION = 'exec_hosted_timeout'
    const STARTED_AT = '2026-09-12T10:00:00.000Z'
    const bodies: Array<{ timeoutSeconds?: unknown }> = []
    const { api } = await seededApi((input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith(`/projects/${HOSTED_PROJECT}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(projectFixture()))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(hostedSessionFixture({})))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}/executions`) && method === 'POST') {
        bodies.push(JSON.parse(String(init?.body)) as { timeoutSeconds?: unknown })
        return Promise.resolve(
          jsonResponse(
            {
              createdAt: STARTED_AT,
              id: HOSTED_EXECUTION,
              sandboxId: HOSTED_SANDBOX,
              sessionId: HOSTED_SESSION,
              state: 'running',
            },
            202,
          ),
        )
      }
      if (url.includes(`/executions/${HOSTED_EXECUTION}/events`)) {
        return Promise.resolve(
          jsonResponse({
            data: [
              { at: STARTED_AT, kind: 'started', message: '', sequence: 0, stream: null },
              { at: STARTED_AT, kind: 'completed', message: '', sequence: 1, stream: null },
            ],
            nextCursor: null,
          }),
        )
      }
      if (url.includes(`/executions/${HOSTED_EXECUTION}/result`)) {
        return Promise.resolve(
          jsonResponse({
            encoding: { stderr: 'utf-8', stdout: 'utf-8' },
            exitCode: 0,
            kind: 'command',
            outputBytes: 0,
            outputLimitBytes: 1048576,
            stderr: '',
            stdout: '',
            truncated: false,
          }),
        )
      }
      return Promise.resolve(jsonResponse({}))
    })
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    provider.seedForTests({
      hostedSandboxId: HOSTED_SANDBOX,
      hostedSessionId: HOSTED_SESSION,
      localId: LOCAL_IDS.sandbox,
      localProjectId: LOCAL_IDS.project,
      localSessionId: LOCAL_IDS.session,
      spec: testSpec() as never,
    })
    for (const argv of [
      ['--timeout-seconds', '300', '--', 'true'],
      ['--timeout', '300000', '--', 'true'],
    ]) {
      const parsed = parseExecArguments(argv)
      const handle = await provider.exec.execute(
        operationContext() as never,
        {
          command: parsed.command,
          environment: parsed.environment,
          sandboxId: LOCAL_IDS.sandbox,
          timeoutMilliseconds: parsed.timeoutMilliseconds,
          workingDirectory: parsed.workingDirectory,
        } as never,
      )
      await handle.result
    }
    expect(bodies.map((body) => body.timeoutSeconds)).toEqual([300, 300])
  })

  it('rejects cwd and environment options the hosted API cannot carry', async () => {
    let calls = 0
    const { api } = await seededApi(() => {
      calls += 1
      return Promise.reject(new Error('unexpected hosted call'))
    })
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    provider.seedForTests({
      hostedSandboxId: HOSTED_SANDBOX,
      hostedSessionId: HOSTED_SESSION,
      localId: LOCAL_IDS.sandbox,
      localProjectId: LOCAL_IDS.project,
      localSessionId: LOCAL_IDS.session,
      spec: testSpec() as never,
    })
    for (const options of [
      { environment: {}, workingDirectory: '/workspace' },
      { environment: { FOO: 'bar' }, workingDirectory: null },
    ]) {
      await expect(
        provider.exec.execute(
          operationContext() as never,
          {
            command: { mode: 'argv', argv: ['pwd'] },
            sandboxId: LOCAL_IDS.sandbox,
            timeoutMilliseconds: null,
            ...options,
          } as never,
        ),
      ).rejects.toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' })
    }
    expect(calls).toBe(0)
  })

  it('sends a structured argv as the allowlist-compatible command string', async () => {
    const HOSTED_EXECUTION = 'exec_hosted_command'
    const STARTED_AT = '2026-09-12T10:00:00.000Z'
    const bodies: Array<{ command?: unknown }> = []
    const { api } = await seededApi((input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith(`/projects/${HOSTED_PROJECT}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(projectFixture()))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(hostedSessionFixture({})))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}/executions`) && method === 'POST') {
        bodies.push(JSON.parse(String(init?.body)) as { command?: unknown })
        return Promise.resolve(
          jsonResponse(
            {
              createdAt: STARTED_AT,
              id: HOSTED_EXECUTION,
              sandboxId: HOSTED_SANDBOX,
              sessionId: HOSTED_SESSION,
              state: 'running',
            },
            202,
          ),
        )
      }
      if (url.includes(`/executions/${HOSTED_EXECUTION}/events`)) {
        return Promise.resolve(
          jsonResponse({
            data: [
              { at: STARTED_AT, kind: 'started', message: '', sequence: 0, stream: null },
              { at: STARTED_AT, kind: 'completed', message: '', sequence: 1, stream: null },
            ],
            nextCursor: null,
          }),
        )
      }
      if (url.includes(`/executions/${HOSTED_EXECUTION}/result`)) {
        return Promise.resolve(
          jsonResponse({
            encoding: { stderr: 'utf-8', stdout: 'utf-8' },
            exitCode: 0,
            kind: 'command',
            outputBytes: 0,
            outputLimitBytes: 1_048_576,
            stderr: '',
            stdout: '',
            truncated: false,
          }),
        )
      }
      return Promise.resolve(jsonResponse({}))
    })
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    provider.seedForTests({
      hostedSandboxId: HOSTED_SANDBOX,
      hostedSessionId: HOSTED_SESSION,
      localId: LOCAL_IDS.sandbox,
      localProjectId: LOCAL_IDS.project,
      localSessionId: LOCAL_IDS.session,
      spec: testSpec() as never,
    })
    for (const argv of [
      ['echo', 'hi'],
      ['printf', '%s\\n', 'two words'],
      ['sh', '-c', 'echo $HOME && ls -la'],
      ['echo', ''],
    ]) {
      const handle = await provider.exec.execute(
        operationContext() as never,
        {
          command: { mode: 'argv', argv },
          environment: {},
          sandboxId: LOCAL_IDS.sandbox,
          timeoutMilliseconds: null,
          workingDirectory: null,
        } as never,
      )
      await handle.result
    }
    // A plain command reads exactly as the deployment allowlist spells it; a
    // word with whitespace or metacharacters is single-quoted so a POSIX shell
    // reads it back as one argument.
    expect(bodies.map((body) => body.command)).toEqual([
      'echo hi',
      "printf '%s\\n' 'two words'",
      "sh -c 'echo $HOME && ls -la'",
      "echo ''",
    ])
  })

  it('treats a post-deletion getSession 404 as a verified destroy', async () => {
    let destroyCalls = 0
    let sessionCalls = 0
    const { api } = await seededApi((input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith(`/projects/${HOSTED_PROJECT}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(projectFixture()))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}/destroy`) && method === 'POST') {
        destroyCalls += 1
        return Promise.resolve(
          jsonResponse(
            hostedOperationFixture({ id: 'op_destroy_1', kind: 'session_destroy' }),
            202,
          ),
        )
      }
      if (url.includes('/operations/op_destroy_1') && method === 'GET') {
        return Promise.resolve(
          jsonResponse(hostedOperationFixture({ id: 'op_destroy_1', kind: 'session_destroy' })),
        )
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}`) && method === 'GET') {
        sessionCalls += 1
        return Promise.resolve(
          destroyCalls === 0
            ? jsonResponse(hostedSessionFixture({}))
            : errorResponse('NOT_FOUND', 404),
        )
      }
      return Promise.resolve(jsonResponse({}))
    })
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    provider.seedForTests({
      hostedSandboxId: HOSTED_SANDBOX,
      hostedSessionId: HOSTED_SESSION,
      localId: LOCAL_IDS.sandbox,
      localProjectId: LOCAL_IDS.project,
      localSessionId: LOCAL_IDS.session,
      spec: testSpec() as never,
    })
    const result = await provider.destroy(
      operationContext() as never,
      {
        sandboxId: LOCAL_IDS.sandbox,
      } as never,
    )
    expect(destroyCalls).toBe(1)
    expect(sessionCalls).toBe(2)
    expect(result.sandbox.lifecycle.normalizedState).toBe('deleted')
    expect(result.operation.action).toBe('destroy')
  })

  it('replays an idempotent destroy after the session is already deleted', async () => {
    const destroyCalls: boolean[] = []
    let sessionCalls = 0
    const { api } = await seededApi((input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith(`/projects/${HOSTED_PROJECT}`) && method === 'GET') {
        return Promise.resolve(jsonResponse(projectFixture()))
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}/destroy`) && method === 'POST') {
        const replay = destroyCalls.length > 0
        destroyCalls.push(replay)
        const headers: Record<string, string> = {
          'x-request-id': '11111111-1111-4111-8111-111111111111',
        }
        if (replay) headers['idempotency-replayed'] = 'true'
        return Promise.resolve(
          new Response(
            JSON.stringify(hostedOperationFixture({ id: 'op_destroy_1', kind: 'session_destroy' })),
            { headers, status: 202 },
          ),
        )
      }
      if (url.includes('/operations/op_destroy_1') && method === 'GET') {
        return Promise.resolve(
          jsonResponse(hostedOperationFixture({ id: 'op_destroy_1', kind: 'session_destroy' })),
        )
      }
      if (url.endsWith(`/sessions/${HOSTED_SESSION}`) && method === 'GET') {
        sessionCalls += 1
        return Promise.resolve(
          destroyCalls.length === 0
            ? jsonResponse(hostedSessionFixture({}))
            : errorResponse('NOT_FOUND', 404),
        )
      }
      return Promise.resolve(jsonResponse({}))
    })
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    provider.seedForTests({
      hostedSandboxId: HOSTED_SANDBOX,
      hostedSessionId: HOSTED_SESSION,
      localId: LOCAL_IDS.sandbox,
      localProjectId: LOCAL_IDS.project,
      localSessionId: LOCAL_IDS.session,
      spec: testSpec() as never,
    })
    const context = operationContext()
    const first = await provider.destroy(
      context as never,
      {
        sandboxId: LOCAL_IDS.sandbox,
      } as never,
    )
    const second = await provider.destroy(
      context as never,
      {
        sandboxId: LOCAL_IDS.sandbox,
      } as never,
    )
    expect(destroyCalls).toEqual([false, true])
    expect(sessionCalls).toBe(3)
    expect(first.operation.idempotencyResolution?.kind).toBe('created')
    expect(second.operation.idempotencyResolution?.kind).toBe('replayed_result')
    expect(second.sandbox.lifecycle.normalizedState).toBe('deleted')
  })
})

describe('hosted create request and admission', () => {
  it('maps only explicit workspace fields to the five closed hosted names', () => {
    expect(requestedSpecFromConfig(DEFAULT_PROJECT_CONFIG)).toEqual({
      cpu: 1,
      memory: 2048,
      image: 'fake-node-24',
      region: 'local',
      runtime: 'container',
    })
    const minimal = DEFAULT_PROJECT_CONFIG.replace(
      'runtimeClass = "container"\nregion = "local"\n',
      '',
    )
      .replace('image = { kind = "template", reference = "fake-node-24" }\n', '')
      .replace(/\[sandbox.resources\]\n[\s\S]*?\n\n/, '')
    expect(requestedSpecFromConfig(minimal)).toEqual({})
    // The configured maximum runtime is the box lifetime, in whole seconds.
    expect(
      requestedSpecFromConfig(
        minimal.replace('[lifecycle]\n', '[lifecycle]\nmaximumRuntimeMilliseconds = 1500\n'),
      ),
    ).toEqual({ lifetimeSeconds: 2 })
    expect(
      requestedSpecFromConfig(minimal.replace('[provider]', '[provider]\nregion = "eu-west"')),
    ).toEqual({ region: 'eu-west' })
  })

  it('sends configured secret reference ids in the create body', async () => {
    const secretReferenceId = 'sec_0123456789abcdef0123456789abcdef'
    const specification = toSandboxSpec(
      parseProjectConfig(
        DEFAULT_PROJECT_CONFIG.replace(
          '[sandbox]\n',
          `[sandbox]\nsecretReferenceIds = ["${secretReferenceId}"]\n`,
        ),
      ),
    )
    let body: unknown
    const route = routeFetch('happy')
    const { api } = await seededApi((input, init) => {
      if (String(input).endsWith('/sessions') && init?.method === 'POST')
        body = JSON.parse(String(init.body))
      return route(input, init)
    })
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    await provider.create(
      operationContext() as never,
      {
        projectId: LOCAL_IDS.project,
        sessionId: LOCAL_IDS.session,
        specification,
      } as never,
    )

    expect(body).toEqual({ secretReferenceIds: [secretReferenceId] })
  })

  it.each([
    undefined,
    {},
    { cpu: 2, memory: 4096, image: 'node:24', region: 'eu-west', runtime: 'container' },
    { image: 'node:24' },
  ])('sends requestedSpec only when explicit (%j)', async (requestedSpec) => {
    let body: unknown
    const route = routeFetch('happy')
    const { api } = await seededApi((input, init) => {
      if (String(input).endsWith('/sessions') && init?.method === 'POST')
        body = JSON.parse(String(init.body))
      return route(input, init)
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      requestedSpec,
    })
    await provider.create(
      operationContext() as never,
      {
        projectId: LOCAL_IDS.project,
        sessionId: LOCAL_IDS.session,
        specification: testSpec(),
      } as never,
    )
    expect(body).toEqual(
      requestedSpec && Object.keys(requestedSpec).length
        ? {
            requestedSpec: {
              ...requestedSpec,
              ...('cpu' in requestedSpec ? { cpu: String(requestedSpec.cpu) } : {}),
              ...('memory' in requestedSpec ? { memory: String(requestedSpec.memory) } : {}),
            },
          }
        : {},
    )
  })

  it.each(Object.entries(ADMISSION_MESSAGES))(
    'explains admission denial from operation polling %s',
    async (code, message) => {
      const route = routeFetch('happy')
      const { api } = await seededApi((input, init) =>
        String(input).includes('/operations/')
          ? Promise.resolve(
              jsonResponse(
                hostedOperationFixture({
                  state: 'failed',
                  error: { code, message: 'opaque denial' },
                }),
              ),
            )
          : route(input, init),
      )
      const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
      await expect(
        provider.create(
          operationContext() as never,
          {
            projectId: LOCAL_IDS.project,
            sessionId: LOCAL_IDS.session,
            specification: testSpec(),
          } as never,
        ),
      ).rejects.toMatchObject({ message, providerCode: code })
    },
  )

  it('turns the size and lifetime flags into hosted request fields', () => {
    expect(requestedSpecFromFlags({ size: 'gpu-small', lifetime: 3600, cpu: 2 })).toEqual({
      cpu: 2,
      sizeId: 'gpu-small',
      lifetimeSeconds: 3600,
    })
    expect(requestedSpecFromFlags({})).toEqual({})
  })

  it('sends the flags memory as whole MiB, the contract unit', () => {
    // 4 GiB is 4096 MiB, and 512 MiB stays 512: the server reads the field as MiB.
    expect(requestedSpecFromFlags({ memory: 4 * 2 ** 30 })).toEqual({ memory: 4096 })
    expect(requestedSpecFromFlags({ memory: 512 * 2 ** 20 })).toEqual({ memory: 512 })
  })

  it('rounds a byte count up to the next whole MiB and never throws', () => {
    // Building the spec never refuses: commands that only read the config
    // (ls, stop, destroy) must work whatever the memory setting is.
    expect(hostedMemoryMib(2 ** 20)).toBe(1)
    expect(hostedMemoryMib(4 * 2 ** 30)).toBe(4096)
    expect(hostedMemoryMib(2 ** 20 + 1)).toBe(2)
    expect(hostedMemoryMib(4096)).toBe(1)
    expect(requestedSpecFromFlags({ memory: 2 ** 20 + 1 })).toEqual({ memory: 2 })
    expect(
      requestedSpecFromConfig(
        DEFAULT_PROJECT_CONFIG.replace('memoryBytes = 2147483648', 'memoryBytes = 4096'),
      ).memory,
    ).toBe(1)
  })

  it('accepts only a whole number of GiB, the hosted create rule', () => {
    for (const mib of [1024, 2048, 4096]) expect(() => assertHostedMemoryMib(mib)).not.toThrow()
    for (const mib of [0, 1, 512, 1023, 1536, 4097])
      expect(() => assertHostedMemoryMib(mib)).toThrow(
        `Requested memory must be a whole number of GiB, at least 1 GiB; got ${mib} MiB.`,
      )
  })

  it('refuses a create with a memory that is not whole GiB before calling the API', async () => {
    let posted = false
    const route = routeFetch('happy')
    const { api } = await seededApi((input, init) => {
      if (String(input).endsWith('/sessions') && init?.method === 'POST') posted = true
      return route(input, init)
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      requestedSpec: requestedSpecFromFlags({ memory: 512 * 2 ** 20 }),
    })
    await expect(
      provider.create(
        operationContext() as never,
        {
          projectId: LOCAL_IDS.project,
          sessionId: LOCAL_IDS.session,
          specification: testSpec(),
        } as never,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_SPEC' })
    expect(posted).toBe(false)
  })

  it('sends the config memory as whole MiB, the contract unit', () => {
    const gib = (amount: number) =>
      DEFAULT_PROJECT_CONFIG.replace(
        'memoryBytes = 2147483648',
        `memoryBytes = ${amount * 2 ** 30}`,
      )
    expect(requestedSpecFromConfig(gib(4)).memory).toBe(4096)
    expect(
      requestedSpecFromConfig(
        DEFAULT_PROJECT_CONFIG.replace(
          'memoryBytes = 2147483648',
          `memoryBytes = ${512 * 2 ** 20}`,
        ),
      ).memory,
    ).toBe(512)
    // The create body carries the MiB value as a string.
    expect(
      requestedSpecFromConfig(
        DEFAULT_PROJECT_CONFIG.replace('memoryBytes = 2147483648', 'memoryBytes = 4294967296'),
      ),
    ).toMatchObject({ cpu: 1, memory: 4096 })
  })

  it('sends a 4 GiB box create the contract value "4096"', async () => {
    let body: unknown
    const route = routeFetch('happy')
    const { api } = await seededApi((input, init) => {
      if (String(input).endsWith('/sessions') && init?.method === 'POST')
        body = JSON.parse(String(init.body))
      return route(input, init)
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      requestedSpec: requestedSpecFromFlags({ memory: 4 * 2 ** 30 }),
    })
    await provider.create(
      operationContext() as never,
      {
        projectId: LOCAL_IDS.project,
        sessionId: LOCAL_IDS.session,
        specification: testSpec(),
      } as never,
    )
    expect(body).toEqual({ requestedSpec: { memory: '4096' } })
  })

  it('sends the size and lifetime the customer asked for', async () => {
    let body: unknown
    const route = routeFetch('happy')
    const { api } = await seededApi((input, init) => {
      if (String(input).endsWith('/sessions') && init?.method === 'POST')
        body = JSON.parse(String(init.body))
      return route(input, init)
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      requestedSpec: { sizeId: 'gpu-small', lifetimeSeconds: 3600 },
    })
    await provider.create(
      operationContext() as never,
      {
        projectId: LOCAL_IDS.project,
        sessionId: LOCAL_IDS.session,
        specification: testSpec(),
      } as never,
    )
    expect(body).toEqual({ requestedSpec: { sizeId: 'gpu-small', lifetimeSeconds: 3600 } })
  })

  it.each(Object.entries(SIZE_REFUSAL_MESSAGES))(
    'names the refusal reason %s and points at the sizes command',
    async (reasonCode, message) => {
      const route = routeFetch('happy')
      const { api } = await seededApi((input, init) =>
        String(input).endsWith('/sessions') && init?.method === 'POST'
          ? Promise.resolve(
              jsonResponse(
                {
                  error: { code: 'VALIDATION_ERROR', message: 'refused', reasonCode },
                  requestId: '11111111-1111-4111-8111-111111111111',
                },
                422,
              ),
            )
          : route(input, init),
      )
      const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
      const refused = provider.create(
        operationContext() as never,
        {
          projectId: LOCAL_IDS.project,
          sessionId: LOCAL_IDS.session,
          specification: testSpec(),
        } as never,
      )
      await expect(refused).rejects.toMatchObject({ message, providerCode: reasonCode })
      expect(message).toContain('ocbox sizes')
    },
  )

  it('keeps the limit and next step the server put on a size refusal', async () => {
    // The size refusals are catalogue codes without a named limit today; a
    // refusal that carries one must still reach the caller with it.
    const route = routeFetch('happy')
    const { api } = await seededApi((input, init) =>
      String(input).endsWith('/sessions') && init?.method === 'POST'
        ? Promise.resolve(
            jsonResponse(
              {
                error: {
                  code: 'VALIDATION_ERROR',
                  message: 'The requested box lifetime is longer than your plan allows',
                  reasonCode: 'lifetime_over_limit',
                  nextStep:
                    'Ask for a lifetime at most the maxLifetimeSeconds of the size you chose, then retry.',
                  limitName: 'lifetime_seconds',
                  limitValue: 43200,
                },
                requestId: '11111111-1111-4111-8111-111111111111',
              },
              422,
            ),
          )
        : route(input, init),
    )
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    const refused = provider.create(
      operationContext() as never,
      {
        projectId: LOCAL_IDS.project,
        sessionId: LOCAL_IDS.session,
        specification: testSpec(),
      } as never,
    )
    const failure = await refused.then(
      () => null,
      (error: unknown) => error as OcboxError,
    )
    expect(failure).toMatchObject({
      code: 'INVALID_SPEC',
      providerCode: 'lifetime_over_limit',
    })
    expect(failure?.message).toContain(SIZE_REFUSAL_MESSAGES['lifetime_over_limit'])
    expect(failure?.message).toContain('The lifetime_seconds limit is 43200.')
    expect(failure?.details).toMatchObject({
      reasonCode: 'lifetime_over_limit',
      nextStep:
        'Ask for a lifetime at most the maxLifetimeSeconds of the size you chose, then retry.',
      limitName: 'lifetime_seconds',
      limitValue: 43200,
    })
  })

  it.each(Object.entries(ADMISSION_MESSAGES))(
    'explains admission denial %s',
    async (code, message) => {
      const route = routeFetch('happy')
      const { api } = await seededApi((input, init) =>
        String(input).endsWith('/sessions') && init?.method === 'POST'
          ? Promise.resolve(errorResponse(code, 403))
          : route(input, init),
      )
      const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
      await expect(
        provider.create(
          operationContext() as never,
          {
            projectId: LOCAL_IDS.project,
            sessionId: LOCAL_IDS.session,
            specification: testSpec(),
          } as never,
        ),
      ).rejects.toMatchObject({ message, providerCode: code })
    },
  )
})

describe('hosted ocbox provider route surface', () => {
  const seededProvider = async (): Promise<{
    provider: OcboxSandboxProvider
    requests: string[]
  }> => {
    const requests: string[] = []
    let hostedOperationId = 'op_hosted_1'
    const { api } = await seededApi((input, init) => {
      const url = new URL(String(input))
      requests.push(`${(init?.method ?? 'GET').toUpperCase()} ${url.pathname}`)
      if (url.pathname === `/v1/projects/${HOSTED_PROJECT}`)
        return Promise.resolve(jsonResponse(projectFixture()))
      const verb = /\/sessions\/[^/]+\/(start|stop)$/.exec(url.pathname)?.[1]
      if (verb !== undefined) {
        hostedOperationId = `op_${verb}_1`
        return Promise.resolve(
          jsonResponse(
            hostedOperationFixture({ id: hostedOperationId, kind: `session_${verb}` }),
            202,
          ),
        )
      }
      if (url.pathname.includes('/operations/'))
        return Promise.resolve(jsonResponse(hostedOperationFixture({ id: hostedOperationId })))
      if (url.pathname.endsWith(`/sessions/${HOSTED_SESSION}`))
        return Promise.resolve(jsonResponse(hostedSessionFixture()))
      return Promise.resolve(jsonResponse({}))
    })
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    provider.seedForTests({
      hostedSandboxId: HOSTED_SANDBOX,
      hostedSessionId: HOSTED_SESSION,
      localId: LOCAL_IDS.sandbox,
      localProjectId: LOCAL_IDS.project,
      localSessionId: LOCAL_IDS.session,
      spec: testSpec() as never,
    })
    return { provider, requests }
  }

  it('never sends pauseSession, createPreview or deletePreview', async () => {
    // Guard the whole reachable surface: the pause port, both preview ports,
    // and every lifecycle verb. A route the hosted service stopped publishing
    // must not reappear because a call site was added.
    const { provider, requests } = await seededProvider()
    const context = operationContext()
    const request = { sandboxId: LOCAL_IDS.sandbox }

    for (const verb of ['start', 'pause', 'resume', 'stop'] as const) {
      await provider[verb](context as never, request as never)
    }
    const previewRequest = {
      expiresInMilliseconds: 60_000,
      port: 3_000,
      protocol: 'http',
      sandboxId: LOCAL_IDS.sandbox,
    }
    await expect(
      provider.previews.create(context as never, previewRequest as never),
    ).rejects.toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' })
    await expect(
      provider.previews.revoke(
        context as never,
        {
          sandboxId: LOCAL_IDS.sandbox,
          url: 'https://preview.example.test/',
        } as never,
      ),
    ).rejects.toMatchObject({ code: 'CAPABILITY_UNSUPPORTED' })

    expect(requests.filter((route) => /pause|preview/i.test(route))).toEqual([])
    for (const verb of ['start', 'stop']) {
      expect(requests).toContain(`POST /v1/sessions/${HOSTED_SESSION}/${verb}`)
    }
  })

  it('maps pause onto the stop operation', async () => {
    const { provider, requests } = await seededProvider()
    const result = await provider.pause(
      operationContext() as never,
      {
        sandboxId: LOCAL_IDS.sandbox,
      } as never,
    )
    expect(result.sandbox.lifecycle.normalizedState).toBe('stopped')
    expect(requests).toContain(`POST /v1/sessions/${HOSTED_SESSION}/stop`)
    expect(requests.filter((route) => route.includes('/pause'))).toEqual([])
  })

  it('advertises no preview capability', async () => {
    const { provider } = await seededProvider()
    const capabilities = await provider.capabilities({
      issuedAt: operationContext().issuedAt,
      requestId: operationContext().requestId,
    } as never)
    expect(capabilities.previews).toEqual({
      authenticated: false,
      http: false,
      supported: false,
      websocket: false,
    })
  })
})

describe('hosted create evidence', () => {
  /**
   * The Session the server stores after a create, in the public shape the
   * product repo's `objectSessionViews.ts` projects: `requestedSpec` keeps the
   * size and lifetime the create named, and `effectiveSpec` derives `cpu` in
   * cores, `memory` in MiB, `region`, `runtime`, `lifetimeSeconds` and `sizeId`
   * from the accepted birth. The image is never public. The box a lost create
   * response left behind is the one Session this login does not map.
   */
  const SYNTHETIC_SESSION = 'ses_a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'

  function evidenceApi(
    sessions: readonly Record<string, unknown>[],
  ): (input: unknown, init?: RequestInit) => Promise<Response> {
    return (input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith(`/projects/${HOSTED_PROJECT}`) && method === 'GET')
        return Promise.resolve(jsonResponse(projectFixture()))
      if (url.endsWith(`/projects/${HOSTED_PROJECT}/sessions`) && method === 'GET')
        return Promise.resolve(jsonResponse({ data: sessions, nextCursor: null }))
      return Promise.resolve(jsonResponse({}))
    }
  }

  interface StoredBox {
    readonly requestedSpec?: Record<string, unknown>
    readonly effectiveSpec?: Record<string, unknown>
  }

  /** The server-made box a lost create left, as the public view answers it. */
  function serverBox(stored: StoredBox): Record<string, unknown> {
    return hostedSessionFixture({
      id: SYNTHETIC_SESSION,
      projectId: HOSTED_PROJECT,
      primarySandboxId: 'sbx_server_made',
      requestedSpec: stored.requestedSpec ?? {},
      effectiveSpec: stored.effectiveSpec ?? {},
      sandboxes: [
        {
          active: true,
          boundAt: '2026-09-12T10:00:00.000Z',
          ordinal: 0,
          releasedAt: null,
          role: 'primary',
          sandboxId: 'sbx_server_made',
          state: 'running',
        },
      ],
    })
  }

  async function evidenceFor(
    stored: StoredBox,
    requested: Record<string, unknown>,
  ): Promise<'session-exists' | 'none' | 'unknown'> {
    const { api } = await seededApi(evidenceApi([serverBox(stored)]))
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      requestedSpec: requested,
    })
    return provider.hostedCreateEvidence()
  }

  it.each([
    ['cpu only', { cpu: 2 }, { cpu: 2, memory: 2048 }],
    ['memory only', { memory: 4096 }, { cpu: 1, memory: 4096 }],
    ['image only', { image: 'opencloudbox/node:24' }, { cpu: 1, memory: 2048 }],
    [
      'cpu, memory and image',
      { cpu: 2, memory: 4096, image: 'opencloudbox/node:24' },
      { cpu: 2, memory: 4096 },
    ],
  ] as const)('recognises a lost create that set %s', async (_label, requested, effectiveSpec) => {
    await expect(evidenceFor({ effectiveSpec }, requested)).resolves.toBe('session-exists')
  })

  it('compares memory in MiB even past the byte-count cutoff', async () => {
    // A 192 GiB GPU box answers 196608 MiB, above the "this must be bytes"
    // cutoff; the create asked for the same number of MiB.
    await expect(
      evidenceFor({ effectiveSpec: { cpu: 16, memory: 196_608 } }, { cpu: 16, memory: 196_608 }),
    ).resolves.toBe('session-exists')
  })

  it('recognises a create whose pre-MiB request carried bytes and whose Session answers MiB', async () => {
    // The K12 report, in the pre-MiB request form: the request names a byte
    // count and the server answers the same box in MiB. A string comparison of
    // the two never matched. The byte reading is kept as a defensive fallback.
    await expect(
      evidenceFor(
        { requestedSpec: { memory: '4096' }, effectiveSpec: { memory: 4096 } },
        { memory: 4 * 1024 ** 3 },
      ),
    ).resolves.toBe('session-exists')
  })

  it('recognises a create that named a size as the stored requested spec', async () => {
    await expect(
      evidenceFor(
        {
          requestedSpec: { sizeId: 'cpu-2c4g', lifetimeSeconds: 3600 },
          effectiveSpec: { cpu: 2, memory: 4096, sizeId: 'cpu-2c4g', lifetimeSeconds: 3600 },
        },
        { cpu: 2, memory: 4096, sizeId: 'cpu-2c4g', lifetimeSeconds: 3600 },
      ),
    ).resolves.toBe('session-exists')
  })

  it('does not claim a box whose stored cpu differs from the one asked for', async () => {
    await expect(
      evidenceFor({ effectiveSpec: { cpu: 4, memory: 4096 } }, { cpu: 2, memory: 4096 }),
    ).resolves.toBe('none')
  })

  it('does not claim a box whose stored memory differs from the one asked for', async () => {
    await expect(
      evidenceFor({ effectiveSpec: { cpu: 2, memory: 8192 } }, { cpu: 2, memory: 4096 }),
    ).resolves.toBe('none')
  })

  it('does not claim a box whose stored size or lifetime differs from the one asked for', async () => {
    await expect(
      evidenceFor(
        {
          requestedSpec: { sizeId: 'cpu-2c4g', lifetimeSeconds: 3600 },
          effectiveSpec: { cpu: 2, memory: 4096 },
        },
        { cpu: 2, sizeId: 'cpu-1c2g' },
      ),
    ).resolves.toBe('none')
    await expect(
      evidenceFor(
        {
          requestedSpec: { sizeId: 'cpu-2c4g', lifetimeSeconds: 7200 },
          effectiveSpec: { cpu: 2, memory: 4096 },
        },
        { cpu: 2, sizeId: 'cpu-2c4g', lifetimeSeconds: 3600 },
      ),
    ).resolves.toBe('none')
  })

  it('still recognises a box the server placed in its own region or default runtime', async () => {
    // A v2 box is born in the v2 region and the deployment's default fills the
    // runtime; neither echoes the request, so neither is evidence against the
    // box being ours.
    await expect(
      evidenceFor(
        {
          effectiveSpec: {
            cpu: 2,
            memory: 4096,
            region: 'us-east-ash-1',
            runtime: 'node-python',
          },
        },
        { cpu: 2, memory: 4096, region: 'eu', runtime: 'container' },
      ),
    ).resolves.toBe('session-exists')
  })

  it('never claims a Session this login already maps', async () => {
    const { api } = await seededApi(
      evidenceApi([serverBox({ effectiveSpec: { cpu: 2, memory: 4096 } })]),
    )
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      requestedSpec: { cpu: 2, memory: 4096 },
    })
    provider.seedForTests({
      hostedSandboxId: 'sbx_server_made',
      hostedSessionId: SYNTHETIC_SESSION,
      localId: LOCAL_IDS.sandbox,
      localProjectId: LOCAL_IDS.project,
      localSessionId: LOCAL_IDS.session,
      spec: testSpec() as never,
    })
    await expect(provider.hostedCreateEvidence()).resolves.toBe('none')
  })

  it('never claims a Session of another project', async () => {
    const foreign = hostedSessionFixture({
      id: SYNTHETIC_SESSION,
      projectId: 'proj_other',
      effectiveSpec: { cpu: 2, memory: 4096 },
    })
    const { api } = await seededApi(evidenceApi([foreign]))
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      requestedSpec: { cpu: 2, memory: 4096 },
    })
    await expect(provider.hostedCreateEvidence()).resolves.toBe('none')
  })
})

describe('OcboxSandboxProvider source sync', () => {
  it('uses source sync v2 for a box whatever its Session ID looks like', async () => {
    const hostedSessionId = 'ses_2a08186210f9c89b7879e6d6d1c90d'
    const { api } = await seededApi((input: unknown) =>
      Promise.resolve(
        String(input).includes(`/sessions/${hostedSessionId}`)
          ? jsonResponse(hostedSessionFixture({ id: hostedSessionId }))
          : jsonResponse({}),
      ),
    )
    const provider = new OcboxSandboxProvider({ api, hostedProjectId: HOSTED_PROJECT })
    provider.seedForTests({
      hostedSandboxId: HOSTED_SANDBOX,
      hostedSessionId,
      localId: LOCAL_IDS.sandbox,
      localProjectId: LOCAL_IDS.project,
      localSessionId: LOCAL_IDS.session,
      spec: testSpec() as never,
    })
    await expect(provider.sourceCasTransport(LOCAL_IDS.sandbox)).resolves.toMatchObject({
      sessionId: hostedSessionId,
    })
  })
})
