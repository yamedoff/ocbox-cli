import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_PROJECT_CONFIG } from '../../src/cli/runtime.js'
import { parseProjectConfig } from '../../src/config/index.js'
import {
  type CreateSandboxRequest,
  type HostedCreateReplay,
  type OperationContext,
  OperationIdSchema,
  OperationSchema,
  ProjectIdSchema,
  type SandboxMutationResult,
  SessionIdSchema,
  SessionSchema,
} from '../../src/contracts.js'
import { toSandboxSpec } from '../../src/config/index.js'
import { LifecycleService, LifecycleStore } from '../../src/lifecycle/index.js'
import type { LifecycleProjectState } from '../../src/lifecycle/schema.js'
import { OcboxError } from '../../src/errors/index.js'
import { OcboxSandboxProvider } from '../../src/providers/ocbox/provider.js'
import { ProviderRegistry } from '../../src/providers/index.js'
import { TEST_NOW } from '../auth/doubles.js'
import { errorResponse, HOSTED_PROJECT, jsonResponse, seededApi } from '../providers/doubles.js'

const PROJECT_ID = ProjectIdSchema.parse('11111111-1111-4111-8111-111111111111')
const HOSTED_CONFIG = parseProjectConfig(
  DEFAULT_PROJECT_CONFIG.replace(
    'name = "fake"\nruntimeClass = "container"\nregion = "local"',
    'name = "ocbox"',
  ),
)
const HOSTED_SESSION_ID = 'ses_a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'
const MAPPING_AT = new Date(TEST_NOW).toISOString()
const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ocbox-a95-'))
  directories.push(directory)
  return directory
}

interface StubScript {
  /** One answer per received create POST, in order. The last answer repeats. */
  readonly creates: readonly StubAnswer[]
  /** Sessions the server holds by id. */
  readonly sessions?: Readonly<Record<string, Record<string, unknown>>>
}

type StubAnswer =
  | { readonly kind: 'accepted'; readonly sessionId: string }
  | { readonly kind: 'refused'; readonly code: string; readonly reasonCode: string }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'server-error'; readonly status: number }

function sessionBody(sessionId: string): Record<string, unknown> {
  return {
    createdAt: MAPPING_AT,
    effectiveSpec: {},
    id: sessionId,
    normalizedState: 'running',
    primarySandboxId: 'sbx_replayed_1',
    projectId: HOSTED_PROJECT,
    rawState: 'running',
    requestedSpec: {},
    sandboxes: [
      {
        active: true,
        boundAt: MAPPING_AT,
        ordinal: 0,
        releasedAt: null,
        role: 'primary',
        sandboxId: 'sbx_replayed_1',
        state: 'running',
      },
    ],
    updatedAt: MAPPING_AT,
  }
}

/** A loopback-free stub of the hosted create journal, in its answer shapes. */
async function stubApi(script: StubScript): Promise<{
  posted: { idempotencyKey: string; body: string }[]
  sessions: Map<string, Record<string, unknown>>
  api: Awaited<ReturnType<typeof seededApi>>['api']
}> {
  const posted: { idempotencyKey: string; body: string }[] = []
  const sessions = new Map(Object.entries(script.sessions ?? {}))
  const { api } = await seededApi((input, init) => {
    const url = new URL(String(input))
    const method = (init?.method ?? 'GET').toUpperCase()
    if (url.pathname === `/v1/projects/${HOSTED_PROJECT}` && method === 'GET')
      return Promise.resolve(jsonResponse({ id: HOSTED_PROJECT }))
    if (url.pathname === `/v1/projects/${HOSTED_PROJECT}/sessions` && method === 'POST') {
      const headers = new Headers(init?.headers)
      posted.push({
        idempotencyKey: headers.get('idempotency-key') ?? '',
        body: String(init?.body),
      })
      const answer = script.creates[Math.min(posted.length - 1, script.creates.length - 1)]
      if (answer === undefined) return Promise.resolve(jsonResponse({}, 500))
      if (answer.kind === 'server-error')
        return Promise.resolve(errorResponse('SERVICE_UNAVAILABLE', answer.status))
      if (answer.kind === 'conflict')
        return Promise.resolve(
          jsonResponse(
            {
              error: {
                code: 'IDEMPOTENCY_CONFLICT',
                message: 'This Idempotency-Key was already used for a different request',
                reasonCode: 'api_idempotency_conflict',
              },
              requestId: '11111111-1111-4111-8111-111111111111',
            },
            409,
          ),
        )
      if (answer.kind === 'refused')
        return Promise.resolve(
          jsonResponse(
            {
              error: {
                code: answer.code,
                message: 'You have reached your active session limit',
                reason: answer.reasonCode,
                reasonCode: answer.reasonCode,
              },
              requestId: '11111111-1111-4111-8111-111111111111',
            },
            409,
          ),
        )
      sessions.set(answer.sessionId, sessionBody(answer.sessionId))
      return Promise.resolve(
        jsonResponse(
          {
            createdAt: MAPPING_AT,
            id: `opc_${answer.sessionId}`,
            kind: 'session_create',
            progress: 100,
            projectId: HOSTED_PROJECT,
            requestId: answer.sessionId,
            session: sessionBody(answer.sessionId),
            sessionId: answer.sessionId,
            state: 'succeeded',
            updatedAt: MAPPING_AT,
          },
          202,
        ),
      )
    }
    const operation = /^\/v1\/operations\/([^/]+)$/.exec(url.pathname)
    if (operation !== null && method === 'GET') {
      const operationId = operation[1] ?? ''
      const sessionId = operationId.replace(/^opc_/, '')
      return Promise.resolve(
        jsonResponse({
          createdAt: MAPPING_AT,
          error: null,
          id: operationId,
          kind: 'session_create',
          progress: 100,
          projectId: HOSTED_PROJECT,
          requestId: sessionId,
          resource: null,
          sessionId,
          state: 'succeeded',
          updatedAt: MAPPING_AT,
        }),
      )
    }
    const matched = /^\/v1\/sessions\/([^/]+)$/.exec(url.pathname)
    if (matched !== null && method === 'GET') {
      const session = sessions.get(matched[1] ?? '')
      return Promise.resolve(
        session === undefined
          ? jsonResponse({ error: { code: 'NOT_FOUND', message: 'missing' } }, 404)
          : jsonResponse(session),
      )
    }
    if (url.pathname === `/v1/projects/${HOSTED_PROJECT}/sessions` && method === 'GET')
      return Promise.resolve(jsonResponse({ data: [...sessions.values()], nextCursor: null }))
    return Promise.resolve(jsonResponse({}))
  })
  return { posted, sessions, api }
}

type Api = Awaited<ReturnType<typeof stubApi>>['api']

/**
 * The hosted provider with one lost answer: the first create reaches the stub
 * (which journals the key and the box), and the answer is dropped before the
 * CLI can read it, exactly as a timeout after the server committed would.
 */
class LostAnswerProvider extends OcboxSandboxProvider {
  #remainingLost: number
  readonly #mode: 'after-mapping' | 'before-mapping'
  readonly #api: Api
  readonly #hostedProject = HOSTED_PROJECT
  constructor(options: {
    api: Api
    lostAnswers: number
    mode?: 'after-mapping' | 'before-mapping'
  }) {
    // The login-scoped mapping is what a resumed create writes its hosted id
    // into, so the test opts into the same scope the CLI uses.
    super({
      api: options.api,
      hostedProjectId: HOSTED_PROJECT,
      mappingScope: () => Promise.resolve('login-scope'),
    })
    this.#api = options.api
    this.#remainingLost = options.lostAnswers
    this.#mode = options.mode ?? 'after-mapping'
  }

  override async create(
    context: OperationContext,
    request: CreateSandboxRequest,
    replay?: HostedCreateReplay,
  ): Promise<SandboxMutationResult> {
    const lost = this.#remainingLost > 0
    if (!lost) return super.create(context, request, replay)
    this.#remainingLost -= 1
    // Both modes reach the stub, which journals the box under the key. The
    // difference is how much of the answer the CLI saw: `after-mapping` got
    // the 202 and wrote the mapping before the poll timed out, `before-mapping`
    // got nothing at all (the A95 incident).
    if (this.#mode === 'before-mapping') {
      // The POST reaches the server under the key; no answer, no mapping. This
      // is the incident: the box exists, and nothing local names it.
      await this.#api.generated.createSession({
        path: { projectId: this.#hostedProject },
        // The stub journals any body; the worker under test is the replay, not
        // the bytes of this deliberately unrecorded first send.
        body: {},
        idempotencyKey: context.idempotencyKey,
      })
    } else {
      await super.create(context, request, replay).catch(() => undefined)
    }
    throw new OcboxError({
      code: 'PROVIDER_TIMEOUT',
      message: 'The hosted box did not start in time',
      requestId: context.requestId,
    })
  }
}

function lostAnswerService(
  directory: string,
  api: Api,
  options: { lost?: number; mode?: 'after-mapping' | 'before-mapping' } = {},
): LifecycleService {
  // The dropped answer belongs to the first send only: the provider instance
  // is shared so the second create the same service makes is answered.
  const provider = new LostAnswerProvider({
    api,
    lostAnswers: options.lost ?? 1,
    ...(options.mode === undefined ? {} : { mode: options.mode }),
  })
  return new LifecycleService({
    config: HOSTED_CONFIG,
    projectId: PROJECT_ID,
    store: new LifecycleStore(directory, PROJECT_ID),
    registry: new ProviderRegistry().register('ocbox', () => provider),
    createId: sequenceOfIds(),
    now: () => new Date(TEST_NOW),
  })
}

function sequenceOfIds(): () => string {
  let counter = 0
  return () => `aaaaaaaa-aaaa-4aaa-8aaa-${String(++counter).padStart(12, '0')}`
}

async function lifecycleState(directory: string): Promise<LifecycleProjectState> {
  return new LifecycleStore(directory, PROJECT_ID).load()
}

describe('A95: a lost create is found by replaying its own Idempotency-Key', () => {
  it('replays the key and adopts the first send’s box when no answer arrived', async () => {
    const directory = await temporaryDirectory()
    const stub = await stubApi({ creates: [{ kind: 'accepted', sessionId: HOSTED_SESSION_ID }] })
    const service = lostAnswerService(directory, stub.api, { mode: 'before-mapping' })

    await expect(service.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
    const creating = await lifecycleState(directory)
    expect(creating.activeSessionId).not.toBeNull()
    expect(Object.values(creating.hostedMappings).flatMap((r) => Object.values(r))).toHaveLength(0)
    expect(Object.values(creating.pendingCreateBodies)[0]?.sends).toBe(1)

    const recovered = await service.start()
    expect(recovered.session.state).toBe('active')
    // One key, two POSTs: the lost send and its replay. One box: the replay
    // answered with the first send's session id.
    expect(stub.posted).toHaveLength(2)
    expect(stub.posted[1]?.idempotencyKey).toBe(stub.posted[0]?.idempotencyKey)
    expect(stub.posted[1]?.body).toBe(stub.posted[0]?.body)
    expect([...stub.sessions.keys()]).toEqual([HOSTED_SESSION_ID])
    const state = await lifecycleState(directory)
    expect(
      Object.values(state.hostedMappings)
        .flatMap((records) => Object.values(records))
        .map((record) => record.hostedSessionId),
    ).toEqual([HOSTED_SESSION_ID])
    expect(Object.values(state.operations)[0]?.status).toBe('succeeded')
  })

  it('adopts the mapping without asking again when the answer arrived after the mapping', async () => {
    const directory = await temporaryDirectory()
    const stub = await stubApi({ creates: [{ kind: 'accepted', sessionId: HOSTED_SESSION_ID }] })
    const service = lostAnswerService(directory, stub.api, { mode: 'after-mapping' })

    await expect(service.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
    const creating = await lifecycleState(directory)
    expect(Object.values(creating.hostedMappings).flatMap((r) => Object.values(r))).toHaveLength(1)

    const recovered = await service.start()
    expect(recovered.session.state).toBe('active')
    // The mapping was already the key's box, so the resume adopts it. No
    // second POST and no second local record for the same hosted Session.
    expect(stub.posted).toHaveLength(1)
    const state = await lifecycleState(directory)
    expect(
      Object.values(state.hostedMappings)
        .flatMap((records) => Object.values(records))
        .map((record) => record.hostedSessionId),
    ).toEqual([HOSTED_SESSION_ID])
  })

  it('replays the exact bytes of the first send after the config changed', async () => {
    const directory = await temporaryDirectory()
    const stub = await stubApi({ creates: [{ kind: 'accepted', sessionId: HOSTED_SESSION_ID }] })
    const first = lostAnswerService(directory, stub.api, { mode: 'before-mapping' })
    await expect(first.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })

    // The second command is built from a config that names a different region
    // and lifetime. A resumed create must not rebuild the request from it.
    const changed = parseProjectConfig(
      DEFAULT_PROJECT_CONFIG.replace(
        'name = "fake"\nruntimeClass = "container"\nregion = "local"',
        'name = "ocbox"\nruntimeClass = "container"\nregion = "eu"',
      ),
    )
    const second = new LifecycleService({
      config: changed,
      projectId: PROJECT_ID,
      store: new LifecycleStore(directory, PROJECT_ID),
      registry: new ProviderRegistry().register(
        'ocbox',
        () =>
          new OcboxSandboxProvider({
            api: stub.api,
            hostedProjectId: HOSTED_PROJECT,
            mappingScope: () => Promise.resolve('login-scope'),
            requestedSpec: { region: 'eu', lifetimeSeconds: 7200 },
          }),
      ),
      createId: sequenceOfIds(),
      now: () => new Date(TEST_NOW),
    })
    const recovered = await second.start()
    expect(recovered.session.state).toBe('active')
    expect(stub.posted).toHaveLength(2)
    expect(stub.posted[1]?.idempotencyKey).toBe(stub.posted[0]?.idempotencyKey)
    // Byte for byte: the replay body is the stored first send, not the body
    // the changed config would build.
    expect(stub.posted[1]?.body).toBe(stub.posted[0]?.body)
    expect(stub.posted[1]?.body).not.toContain('eu')
    expect([...stub.sessions.keys()]).toEqual([HOSTED_SESSION_ID])
  })

  it('keeps the key unchanged across three resumes and never adopts a second box', async () => {
    const directory = await temporaryDirectory()
    // Every answer after the lost one is a 5xx: the key must stay the same
    // across each resume, and no second box may be adopted.
    const stub = await stubApi({
      creates: [
        { kind: 'accepted', sessionId: HOSTED_SESSION_ID },
        { kind: 'server-error', status: 503 },
      ],
    })
    const service = lostAnswerService(directory, stub.api, { mode: 'before-mapping' })
    await expect(service.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
    for (let resume = 0; resume < 3; resume += 1) {
      // A 5xx is an unknown outcome for a create: `PROVIDER_UNAVAILABLE`.
      await expect(service.start()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
    }
    expect(stub.posted).toHaveLength(4)
    expect(new Set(stub.posted.map((post) => post.idempotencyKey)).size).toBe(1)
    expect(new Set(stub.posted.map((post) => post.body)).size).toBe(1)
    // No box was adopted for the key from the 5xx resumes.
    const state = await lifecycleState(directory)
    expect(Object.values(state.hostedMappings).flatMap((r) => Object.values(r))).toHaveLength(0)
  })

  it('reports the stored body diverged when the server answers IDEMPOTENCY_CONFLICT', async () => {
    const directory = await temporaryDirectory()
    const stub = await stubApi({
      creates: [
        { kind: 'accepted', sessionId: HOSTED_SESSION_ID },
        { kind: 'server-error', status: 503 },
        { kind: 'conflict' },
      ],
    })
    const service = lostAnswerService(directory, stub.api, { mode: 'before-mapping' })
    await expect(service.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
    await expect(service.start()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
    const conflict = await service.start().catch((error: unknown) => error)
    expect(conflict).toMatchObject({
      code: 'OPERATION_CONFLICT',
      providerCode: 'IDEMPOTENCY_CONFLICT',
      details: { nextStep: 'ocbox use ses_...' },
    })
    // The Session is kept: a box may exist under the key, and only the user
    // can adopt it by its server id.
    const state = await lifecycleState(directory)
    expect(Object.values(state.sessions)[0]?.state).toBe('error')
  })

  it('removes the reserved intent when the replay itself is refused', async () => {
    const directory = await temporaryDirectory()
    // The key made no box (the server refused the first send), and its answer
    // was lost. The replay is refused with the same key, which proves it.
    const stub = await stubApi({
      creates: [{ kind: 'refused', code: 'USAGE_LIMIT', reasonCode: 'user_active_limit' }],
    })
    const service = lostAnswerService(directory, stub.api, { mode: 'before-mapping' })
    await expect(service.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })

    await expect(service.start()).rejects.toMatchObject({ code: 'USAGE_LIMIT' })
    const state = await lifecycleState(directory)
    expect(Object.keys(state.sessions)).toHaveLength(0)
    expect(state.activeSessionId).toBeNull()
    expect(stub.sessions.size).toBe(0)
    expect(stub.posted[0]?.idempotencyKey).toBe(stub.posted[1]?.idempotencyKey)
    expect(stub.posted[0]?.body).toBe(stub.posted[1]?.body)
  })

  it('falls back to the spec match for a record written before the body was stored', async () => {
    const directory = await temporaryDirectory()
    const store = new LifecycleStore(directory, PROJECT_ID)
    const localSession = SessionIdSchema.parse('66666666-6666-4666-8666-666666666666')
    const localOperation = OperationIdSchema.parse('22222222-2222-4222-8222-222222222222')
    // A pre-A95 record: a creating Session, a running create Operation and a
    // pending spec, but no persisted body. The older spec evidence is the only
    // recovery such a record has.
    await store.update((state) => {
      state.sessions[localSession] = SessionSchema.parse({
        id: localSession,
        projectId: PROJECT_ID,
        state: 'creating',
        bindings: [],
        currentOperationId: localOperation,
        providerVerifiedAt: null,
        sandboxDeletionVerifiedAt: null,
        createdAt: MAPPING_AT,
        updatedAt: MAPPING_AT,
      })
      state.operations[localOperation] = OperationSchema.parse({
        id: localOperation,
        requestId: '44444444-4444-4434-8434-444444444444',
        sessionId: localSession,
        sandboxId: null,
        action: 'create',
        status: 'running',
        idempotencyKey: `create:${localSession}:${localOperation}`,
        idempotencyResolution: null,
        providerVerifiedAt: null,
        createdAt: MAPPING_AT,
        startedAt: MAPPING_AT,
        completedAt: null,
      })
      state.operationAttempts[localOperation] = 1
      state.pendingCreateSpecs[localOperation] = toSandboxSpec(HOSTED_CONFIG)
      state.activeSessionId = localSession
      return state
    })

    // The server holds an unmapped Session with the requested spec, which is
    // exactly what a lost create leaves; the older spec match recognises it.
    const stub = await stubApi({
      creates: [{ kind: 'refused', code: 'USAGE_LIMIT', reasonCode: 'user_active_limit' }],
      sessions: { [HOSTED_SESSION_ID]: sessionBody(HOSTED_SESSION_ID) },
    })
    const service = new LifecycleService({
      config: HOSTED_CONFIG,
      projectId: PROJECT_ID,
      store: new LifecycleStore(directory, PROJECT_ID),
      registry: new ProviderRegistry().register(
        'ocbox',
        () =>
          new OcboxSandboxProvider({
            api: stub.api,
            hostedProjectId: HOSTED_PROJECT,
            mappingScope: () => Promise.resolve('login-scope'),
          }),
      ),
      createId: sequenceOfIds(),
      now: () => new Date(TEST_NOW),
    })

    await expect(service.start()).rejects.toMatchObject({ code: 'USAGE_LIMIT' })
    const state = await lifecycleState(directory)
    // A box may exist for the key, so the record is kept in state error.
    expect(state.sessions[localSession]?.state).toBe('error')
    expect(state.activeSessionId).toBe(localSession)
    // The record has no stored body, so nothing was replayed: the stub saw the
    // one refused create and the spec-match read only.
    expect(stub.posted).toHaveLength(1)
  })

  it('keeps today’s behaviour for a first-send refusal with no box behind it', async () => {
    const directory = await temporaryDirectory()
    // The very first send is refused and nothing exists for the key, so the
    // older spec evidence proves absence and the reserved intent is removed.
    // Removing the record is today's behaviour; a later start is a new intent
    // and mints a new key, which the hosted service treats as a new create.
    const stub = await stubApi({
      creates: [
        { kind: 'refused', code: 'USAGE_LIMIT', reasonCode: 'user_active_limit' },
        { kind: 'accepted', sessionId: HOSTED_SESSION_ID },
      ],
    })
    const service = lostAnswerService(directory, stub.api, { lost: 0 })
    await expect(service.start()).rejects.toMatchObject({ code: 'USAGE_LIMIT' })
    const refusedState = await lifecycleState(directory)
    expect(Object.keys(refusedState.sessions)).toHaveLength(0)
    expect(Object.keys(refusedState.pendingCreateBodies)).toHaveLength(0)

    const created = await service.start()
    expect(created.session.state).toBe('active')
    expect(stub.posted).toHaveLength(2)
    expect(stub.posted[1]?.idempotencyKey).not.toBe(stub.posted[0]?.idempotencyKey)
  })
})
