import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectIdSchema, SandboxIdSchema } from '../../src/domain/ids.js'
import { LifecycleStore } from '../../src/lifecycle/store.js'
import { OcboxSandboxProvider } from '../../src/providers/ocbox/provider.js'
import { ADMISSION_MESSAGES } from '../../src/providers/ocbox/requested-spec.js'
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

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

const scope = 'scope'
const admissionCode = 'admission_closed'

const createRequest = {
  projectId: LOCAL_IDS.project,
  sessionId: LOCAL_IDS.session,
  specification: testSpec(),
}
const provisioningSession = () =>
  hostedSessionFixture({
    normalizedState: 'provisioning',
    rawState: 'provisioning',
  })
function fakeWait(deadlineMilliseconds = 1000) {
  let elapsed = 0
  const sleeps: number[] = []
  return {
    sleeps,
    options: {
      deadlineMilliseconds,
      now: () => elapsed,
      random: () => 0,
      sleep: async (milliseconds: number) => {
        sleeps.push(milliseconds)
        elapsed += milliseconds
      },
    },
  }
}
function providerFor(api: Awaited<ReturnType<typeof seededApi>>['api'], wait = fakeWait()) {
  const provider = new OcboxSandboxProvider({
    api,
    hostedProjectId: HOSTED_PROJECT,
    createId: () => LOCAL_IDS.sandbox,
    waitOptions: wait.options,
  })
  return { provider, wait }
}
function seed(provider: OcboxSandboxProvider) {
  provider.seedForTests({
    hostedSessionId: HOSTED_SESSION,
    hostedSandboxId: HOSTED_SANDBOX,
    localId: LOCAL_IDS.sandbox,
    localProjectId: LOCAL_IDS.project,
    localSessionId: LOCAL_IDS.session,
    spec: testSpec() as never,
  })
}

describe('hosted asynchronous lifecycle', () => {
  it.each([200, 201, 202])(
    'accepts create status %i and waits until the sandbox runs',
    async (status) => {
      let operationPolls = 0
      let sessionPolls = 0
      const { api } = await seededApi(async (input, init) => {
        const url = String(input)
        if (init?.method === 'POST')
          return jsonResponse(
            hostedOperationFixture({
              state: 'pending',
              session: provisioningSession(),
            }),
            status,
          )
        if (url.includes('/operations/'))
          return jsonResponse(
            hostedOperationFixture({
              state: ++operationPolls === 1 ? 'running' : 'succeeded',
            }),
          )
        if (url.includes('/sessions/'))
          return jsonResponse(++sessionPolls === 1 ? provisioningSession() : hostedSessionFixture())
        return jsonResponse({ id: HOSTED_PROJECT })
      })
      const { provider, wait } = providerFor(api)
      const created = await provider.create(operationContext() as never, createRequest as never)
      expect(created.sandbox.lifecycle.normalizedState).toBe('running')
      expect(operationPolls).toBe(2)
      expect(sessionPolls).toBe(2)
      // One wait in the Operation waiter, one in the Session waiter; each
      // starts its own cadence, so both are the base.
      expect(wait.sleeps).toEqual([125, 125])
    },
  )

  it('polls a slow-to-boot box quickly at first and then at the cap', async () => {
    let sessionPolls = 0
    const { api } = await seededApi(async (input, init) => {
      const url = String(input)
      if (init?.method === 'POST')
        return jsonResponse(
          hostedOperationFixture({ state: 'pending', session: provisioningSession() }),
          202,
        )
      if (url.includes('/operations/'))
        return jsonResponse(hostedOperationFixture({ state: 'succeeded' }))
      if (url.includes('/sessions/'))
        return jsonResponse(++sessionPolls <= 5 ? provisioningSession() : hostedSessionFixture())
      return jsonResponse({ id: HOSTED_PROJECT })
    })
    const { provider, wait } = providerFor(api, fakeWait(10_000))
    await provider.create(operationContext() as never, createRequest as never)
    // The first question is asked at 125 ms and each clean answer grows the
    // wait, capped near a second. A fixed 250 ms cadence (and, before it, a
    // doubling one that slept 250, 500, 1000, 2000, 4000) meant a box ready at
    // ~2 s was only seen much later.
    expect(wait.sleeps).toEqual([125, 200, 320, 512, 819])
    expect(wait.sleeps.reduce((total, milliseconds) => total + milliseconds, 0)).toBeLessThan(2_000)
  })

  it('persists the mapping before the first operation poll, including failed admission', async () => {
    const directory = await mkdtemp(`${tmpdir()}/ocbox-provisioning-`)
    directories.push(directory)
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    const { api } = await seededApi(async (input, init) => {
      if (init?.method === 'POST')
        return jsonResponse(
          hostedOperationFixture({
            state: 'pending',
            session: provisioningSession(),
          }),
          202,
        )
      if (String(input).includes('/operations/')) {
        expect(
          (await store.load()).hostedMappings[scope]?.[SandboxIdSchema.parse(LOCAL_IDS.sandbox)],
        ).toMatchObject({
          hostedSandboxId: HOSTED_SANDBOX,
          hostedSessionId: HOSTED_SESSION,
          deleted: false,
        })
        return jsonResponse(
          hostedOperationFixture({
            state: 'failed',
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: 'Box admission was refused',
              retryable: false,
              reason: admissionCode,
            },
          }),
        )
      }
      return jsonResponse({ id: HOSTED_PROJECT })
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      mappingScope: async () => 'scope',
      createId: () => LOCAL_IDS.sandbox,
    })
    provider.bindLifecycleStore(store)
    await expect(
      provider.create(operationContext() as never, createRequest as never),
    ).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      message: ADMISSION_MESSAGES[admissionCode],
      providerCode: admissionCode,
    })
    expect(
      (await store.load()).hostedMappings[scope]?.[SandboxIdSchema.parse(LOCAL_IDS.sandbox)],
    ).toBeDefined()
  })

  it('reports the measured refused create operation as the admission denial', async () => {
    const { api } = await seededApi(async (input, init) => {
      if (init?.method === 'POST')
        return jsonResponse(
          hostedOperationFixture({ state: 'pending', session: provisioningSession() }),
          202,
        )
      if (String(input).includes('/operations/'))
        return jsonResponse(
          hostedOperationFixture({
            kind: 'session.create',
            state: 'failed',
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: 'Box admission was refused',
              retryable: false,
              reason: 'user_active_limit',
              limitName: 'boxes_per_account',
              limitValue: 1,
            },
          }),
        )
      return jsonResponse({ id: HOSTED_PROJECT })
    })
    const { provider } = providerFor(api)
    await expect(
      provider.create(operationContext() as never, createRequest as never),
    ).rejects.toMatchObject({
      code: 'USAGE_LIMIT',
      message: `${ADMISSION_MESSAGES['user_active_limit']} The boxes_per_account limit is 1.`,
      providerCode: 'user_active_limit',
      details: { limitName: 'boxes_per_account', limitValue: 1 },
    })
  })

  it('bounds provisioning even when the operation already succeeded', async () => {
    const { api } = await seededApi(async (input, init) => {
      if (init?.method === 'POST')
        return jsonResponse(
          hostedOperationFixture({
            session: provisioningSession(),
          }),
          202,
        )
      if (String(input).includes('/operations/')) return jsonResponse(hostedOperationFixture())
      if (String(input).includes('/sessions/')) return jsonResponse(provisioningSession())
      return jsonResponse({ id: HOSTED_PROJECT })
    })
    const { provider, wait } = providerFor(api)
    await expect(
      provider.create(operationContext() as never, createRequest as never),
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' })
    expect(wait.sleeps.reduce((sum, value) => sum + value, 0)).toBe(1000)
  })

  it('persists the hosted Session before a binding so a timed-out create is destroyable', async () => {
    const directory = await mkdtemp(`${tmpdir()}/ocbox-provisioning-`)
    directories.push(directory)
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    let destroyRequested = false
    const { api } = await seededApi(async (input, init) => {
      const url = String(input)
      if (init?.method === 'POST' && url.endsWith('/destroy')) {
        destroyRequested = true
        return jsonResponse(hostedOperationFixture({ kind: 'session_destroy' }), 202)
      }
      if (init?.method === 'POST')
        return jsonResponse(
          hostedOperationFixture({
            session: hostedSessionFixture({ primarySandboxId: null, sandboxes: [] }),
          }),
          202,
        )
      if (url.includes('/operations/')) return jsonResponse(hostedOperationFixture())
      if (url.includes('/sessions/'))
        return jsonResponse(
          destroyRequested
            ? hostedSessionFixture({
                normalizedState: 'destroyed',
                rawState: 'destroyed',
                primarySandboxId: null,
                sandboxes: [],
              })
            : hostedSessionFixture({
                normalizedState: 'provisioning',
                rawState: 'provisioning',
                primarySandboxId: null,
                sandboxes: [],
              }),
        )
      return jsonResponse({ id: HOSTED_PROJECT })
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      mappingScope: async () => 'scope',
      createId: () => LOCAL_IDS.sandbox,
      waitOptions: fakeWait(50).options,
    })
    provider.bindLifecycleStore(store)
    await expect(
      provider.create(operationContext() as never, createRequest as never),
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' })

    const mapping = (await store.load()).hostedMappings[scope]?.[
      SandboxIdSchema.parse(LOCAL_IDS.sandbox)
    ]
    expect(mapping).toMatchObject({ hostedSessionId: HOSTED_SESSION })
    expect(mapping?.hostedSandboxId).toBeUndefined()

    const destroyed = await provider.destroy(
      operationContext() as never,
      { sandboxId: LOCAL_IDS.sandbox } as never,
    )
    expect(destroyed.sandbox.lifecycle.normalizedState).toBe('deleted')
  })

  it('persists the hosted Session id from the create operation across a restart', async () => {
    const directory = await mkdtemp(`${tmpdir()}/ocbox-provisioning-`)
    directories.push(directory)
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    let destroyRequested = false
    const { api } = await seededApi(async (input, init) => {
      const url = String(input)
      if (init?.method === 'POST' && url.endsWith('/destroy')) {
        destroyRequested = true
        return jsonResponse(hostedOperationFixture({ kind: 'session_destroy' }), 202)
      }
      if (init?.method === 'POST')
        return jsonResponse(hostedOperationFixture({ sessionId: HOSTED_SESSION }), 202)
      if (url.includes('/operations/'))
        return jsonResponse(
          hostedOperationFixture({
            kind: destroyRequested ? 'session_destroy' : 'session_create',
            progress: destroyRequested ? 100 : 0,
            state: destroyRequested ? 'succeeded' : 'running',
          }),
        )
      if (url.includes('/sessions/'))
        return jsonResponse(
          destroyRequested
            ? hostedSessionFixture({
                normalizedState: 'destroyed',
                rawState: 'destroyed',
                primarySandboxId: null,
                sandboxes: [],
              })
            : hostedSessionFixture({
                normalizedState: 'provisioning',
                rawState: 'provisioning',
                primarySandboxId: null,
                sandboxes: [],
              }),
        )
      return jsonResponse({ id: HOSTED_PROJECT })
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      mappingScope: async () => 'scope',
      createId: () => LOCAL_IDS.sandbox,
      waitOptions: fakeWait(50).options,
    })
    provider.bindLifecycleStore(store)
    await expect(
      provider.create(operationContext() as never, createRequest as never),
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' })

    const mapping = (await store.load()).hostedMappings[scope]?.[
      SandboxIdSchema.parse(LOCAL_IDS.sandbox)
    ]
    expect(mapping).toMatchObject({ hostedSessionId: HOSTED_SESSION })
    expect(mapping?.hostedSandboxId).toBeUndefined()

    const restarted = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      mappingScope: async () => 'scope',
    })
    restarted.bindLifecycleStore(store)
    const destroyed = await restarted.destroy(
      operationContext() as never,
      { sandboxId: LOCAL_IDS.sandbox } as never,
    )
    expect(destroyed.sandbox.lifecycle.normalizedState).toBe('deleted')
  })

  it('surfaces a header-only create rate limit with Retry-After', async () => {
    const { api } = await seededApi(async (_input, init) =>
      init?.method === 'POST'
        ? new Response(
            JSON.stringify({
              error: { code: 'RATE_LIMITED', message: 'Try later' },
              requestId: LOCAL_IDS.request,
            }),
            {
              status: 429,
              headers: { 'retry-after': '7', 'x-request-id': LOCAL_IDS.request },
            },
          )
        : jsonResponse({ id: HOSTED_PROJECT }),
    )
    const { provider } = providerFor(api)
    await expect(
      provider.create(operationContext() as never, createRequest as never),
    ).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMIT', details: { retryAfterSeconds: 7 } })
  })

  it('settles destroy promptly for a terminal admission-denied Session', async () => {
    const { api } = await seededApi(async (input, init) => {
      const url = String(input)
      if (init?.method === 'POST')
        return jsonResponse(hostedOperationFixture({ kind: 'session_destroy' }), 202)
      if (url.includes('/operations/'))
        return jsonResponse(hostedOperationFixture({ kind: 'session_destroy' }))
      if (url.includes('/sessions/'))
        return jsonResponse(
          hostedSessionFixture({
            normalizedState: 'failed',
            rawState: 'admission_denied',
            primarySandboxId: null,
            sandboxes: [],
          }),
        )
      return jsonResponse({ id: HOSTED_PROJECT })
    })
    const { provider, wait } = providerFor(api)
    seed(provider)

    const destroyed = await provider.destroy(
      operationContext() as never,
      { sandboxId: LOCAL_IDS.sandbox } as never,
    )

    expect(destroyed.sandbox.lifecycle.normalizedState).toBe('deleted')
    expect(wait.sleeps).toEqual([])
  })

  it.each([202, 503])('waits for delayed deletion after destroy status %i', async (status) => {
    let requested = false
    let confirmationPolls = 0
    const { api } = await seededApi(async (input, init) => {
      const url = String(input)
      if (init?.method === 'POST') {
        requested = true
        return status === 202
          ? jsonResponse(hostedOperationFixture({ kind: 'session_destroy' }), status)
          : errorResponse('SERVICE_UNAVAILABLE', status)
      }
      if (url.includes('/operations/'))
        return jsonResponse(hostedOperationFixture({ kind: 'session_destroy' }))
      if (url.includes('/sessions/')) {
        if (!requested) return jsonResponse(hostedSessionFixture())
        return jsonResponse(
          ++confirmationPolls < 3
            ? hostedSessionFixture({ normalizedState: 'destroying', rawState: 'destroying' })
            : hostedSessionFixture({
                normalizedState: 'destroyed',
                rawState: 'destroyed',
                primarySandboxId: null,
                sandboxes: [],
              }),
        )
      }
      return jsonResponse({ id: HOSTED_PROJECT })
    })
    const { provider } = providerFor(api)
    seed(provider)
    const destroyed = await provider.destroy(
      operationContext() as never,
      { sandboxId: LOCAL_IDS.sandbox } as never,
    )
    expect(destroyed.sandbox.lifecycle.normalizedState).toBe('deleted')
    expect(confirmationPolls).toBe(3)
  })

  it('bounds delayed deletion without marking the mapping deleted', async () => {
    let requested = false
    const { api } = await seededApi(async (input, init) => {
      if (init?.method === 'POST') {
        requested = true
        return jsonResponse(hostedOperationFixture({ kind: 'session_destroy' }), 202)
      }
      if (String(input).includes('/operations/')) return jsonResponse(hostedOperationFixture())
      if (String(input).includes('/sessions/'))
        return jsonResponse(
          hostedSessionFixture({
            normalizedState: requested ? 'destroying' : 'running',
          }),
        )
      return jsonResponse({ id: HOSTED_PROJECT })
    })
    const { provider } = providerFor(api)
    seed(provider)
    await expect(
      provider.destroy(operationContext() as never, { sandboxId: LOCAL_IDS.sandbox } as never),
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' })
    expect(
      await provider.get(operationContext() as never, { sandboxId: LOCAL_IDS.sandbox } as never),
    ).not.toBeNull()
  })
})
