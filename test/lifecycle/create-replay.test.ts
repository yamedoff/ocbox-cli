import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_PROJECT_CONFIG } from '../../src/cli/runtime.js'
import { parseProjectConfig, toSandboxSpec } from '../../src/config/index.js'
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
import { OcboxError } from '../../src/errors/index.js'
import { LifecycleService, LifecycleStore } from '../../src/lifecycle/index.js'
import type { LifecycleProjectState } from '../../src/lifecycle/schema.js'
import { ProviderRegistry } from '../../src/providers/index.js'
import type { OcboxProviderOptions } from '../../src/providers/ocbox/provider.js'
import { OcboxSandboxProvider } from '../../src/providers/ocbox/provider.js'
import {
  assertHostedMemoryMib,
  requestedSpecFromFlags,
} from '../../src/providers/ocbox/requested-spec.js'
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
  /**
   * Answers for the first N reads of one Session before it settles into the
   * final `sessions` entry, so a create that is still provisionging can be
   * observed exactly as a resume would find it.
   */
  readonly sessionPolls?: Readonly<Record<string, readonly Record<string, unknown>[]>>
  /** Session ids the server journals but never brings up, so they stay provisioning. */
  readonly startingSessions?: readonly string[]
}

type StubAnswer =
  | { readonly kind: 'accepted'; readonly sessionId: string }
  | { readonly kind: 'refused'; readonly code: string; readonly reasonCode: string }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'in-progress' }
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

/** A Session the server still holds before its primary binding exists. */
function startingSessionBody(sessionId: string): Record<string, unknown> {
  return {
    ...sessionBody(sessionId),
    normalizedState: 'provisioning',
    primarySandboxId: null,
    rawState: 'provisioning',
    sandboxes: [],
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
  const polls: Record<string, readonly Record<string, unknown>[]> = { ...script.sessionPolls }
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
      if (answer.kind === 'in-progress')
        return Promise.resolve(
          jsonResponse(
            {
              error: {
                code: 'IDEMPOTENCY_IN_PROGRESS',
                message: 'This Idempotency-Key is still being processed',
                reasonCode: 'api_idempotency_in_progress',
              },
              requestId: '11111111-1111-4111-8111-111111111111',
            },
            409,
          ),
        )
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
      sessions.set(
        answer.sessionId,
        script.startingSessions?.includes(answer.sessionId) === true
          ? startingSessionBody(answer.sessionId)
          : sessionBody(answer.sessionId),
      )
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
      const id = matched[1] ?? ''
      const pending = polls[id]
      if (pending !== undefined && pending.length > 0) {
        const [first, ...rest] = pending
        polls[id] = rest
        const session = first ?? sessions.get(id)
        return Promise.resolve(
          session === undefined
            ? jsonResponse({ error: { code: 'NOT_FOUND', message: 'missing' } }, 404)
            : jsonResponse(session),
        )
      }
      const session = sessions.get(id)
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
  constructor(
    options: {
      api: Api
      lostAnswers: number
      mode?: 'after-mapping' | 'before-mapping'
    } & Pick<OcboxProviderOptions, 'requestedSpec' | 'waitOptions'>,
  ) {
    // The login-scoped mapping is what a resumed create writes its hosted id
    // into, so the test opts into the same scope the CLI uses.
    super({
      api: options.api,
      hostedProjectId: HOSTED_PROJECT,
      mappingScope: () => Promise.resolve('login-scope'),
      ...(options.requestedSpec === undefined ? {} : { requestedSpec: options.requestedSpec }),
      ...(options.waitOptions === undefined ? {} : { waitOptions: options.waitOptions }),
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

type ServiceOptions = {
  lost?: number
  mode?: 'after-mapping' | 'before-mapping'
  waitOptions?: OcboxProviderOptions['waitOptions']
  now?: () => Date
}

function lostAnswerService(
  directory: string,
  api: Api,
  options: ServiceOptions = {},
): LifecycleService {
  // The dropped answer belongs to the first send only: the provider instance
  // is shared so the second create the same service makes is answered.
  const provider = new LostAnswerProvider({
    api,
    lostAnswers: options.lost ?? 1,
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    ...(options.waitOptions === undefined ? {} : { waitOptions: options.waitOptions }),
  })
  return new LifecycleService({
    config: HOSTED_CONFIG,
    projectId: PROJECT_ID,
    store: new LifecycleStore(directory, PROJECT_ID),
    registry: new ProviderRegistry().register('ocbox', () => provider),
    createId: sequenceOfIds(),
    now: options.now ?? (() => new Date(TEST_NOW)),
  })
}

/**
 * The hosted provider configured to request `memory` bytes, so the CLI's own
 * memory rule can refuse the spec before any POST, exactly as `--memory` does.
 */
function lostAnswerServiceWithMemory(
  directory: string,
  api: Api,
  memory: number,
): LifecycleService {
  const provider = new LostAnswerProvider({
    api,
    lostAnswers: 0,
    requestedSpec: requestedSpecFromFlags({ memory }),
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
    // A lost create is listed by the lifecycle command the exhaustion message
    // already names, not the hosted-session one: the box this key may have
    // made is a local Session once adopted, and `ocbox ls` lists it.
    expect(String((conflict as Error).message)).toContain('`ocbox ls`')
    expect(String((conflict as Error).message)).not.toContain('`ocbox session list`')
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

describe('review round: a local refusal never proves a hosted key made no box', () => {
  it('never saves an intent it would refuse locally, so no key is spent', async () => {
    const directory = await temporaryDirectory()
    const stub = await stubApi({ creates: [{ kind: 'accepted', sessionId: HOSTED_SESSION_ID }] })
    // The CLI refuses the memory before anything is sent. Validating before
    // the intent is saved means no key is ever reserved for a request the
    // CLI itself would never send, so nothing can later be deleted as a
    // "refused" create and no orphan can be left behind.
    const service = lostAnswerServiceWithMemory(directory, stub.api, 512 * 2 ** 20)
    const refusal = await service.start(true).catch((error: unknown) => error)
    expect(refusal).toMatchObject({
      code: 'INVALID_SPEC',
      message: expect.stringContaining('whole number of GiB'),
    })
    expect(stub.posted).toHaveLength(0)
    const state = await lifecycleState(directory)
    expect(Object.keys(state.sessions)).toHaveLength(0)
    expect(Object.keys(state.operations)).toHaveLength(0)
    expect(Object.keys(state.pendingCreateBodies)).toHaveLength(0)
    expect(state.activeSessionId).toBeNull()
  })

  it('replays the stored body on a resume even when today’s config would refuse', async () => {
    const directory = await temporaryDirectory()
    const stub = await stubApi({ creates: [{ kind: 'accepted', sessionId: HOSTED_SESSION_ID }] })
    // A first send is lost under one key. The next command is configured with
    // a memory the CLI refuses locally. A resume sends the stored body, not a
    // rebuilt one, so today's invalid config must neither refuse nor delete
    // the intent: the replay still finds the first send's box.
    const first = lostAnswerService(directory, stub.api, { mode: 'before-mapping' })
    await expect(first.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
    const before = await lifecycleState(directory)
    const storedBody = Object.values(before.pendingCreateBodies)[0]?.body
    expect(storedBody).toBeDefined()

    const recovered = await lostAnswerServiceWithMemory(directory, stub.api, 512 * 2 ** 20).start()
    expect(recovered.session.state).toBe('active')
    expect(stub.posted).toHaveLength(2)
    expect(stub.posted[1]?.body).toBe(stub.posted[0]?.body)
    const state = await lifecycleState(directory)
    expect(Object.keys(state.pendingCreateBodies)).toHaveLength(0)
  })
})

describe('review round: a resume whose mapped box is not running yet', () => {
  it('waits for the starting box instead of crashing or reading it as stopped', async () => {
    const directory = await temporaryDirectory()
    // The first send's answer is lost after the mapping was written, and the
    // box is still provisioning: no primary binding exists yet. A resume must
    // keep polling until the binding appears, then report the one box.
    const stub = await stubApi({
      creates: [{ kind: 'accepted', sessionId: HOSTED_SESSION_ID }],
      sessions: { [HOSTED_SESSION_ID]: sessionBody(HOSTED_SESSION_ID) },
      sessionPolls: {
        [HOSTED_SESSION_ID]: [
          startingSessionBody(HOSTED_SESSION_ID),
          startingSessionBody(HOSTED_SESSION_ID),
        ],
      },
    })
    const service = lostAnswerService(directory, stub.api, {
      mode: 'after-mapping',
      waitOptions: { healthyPollMilliseconds: 1, healthyPollMaxMilliseconds: 1 },
    })
    await expect(service.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
    const recovered = await service.start()
    expect(recovered.session.state).toBe('active')
    // The resume adopted the mapping: no second POST, one local record.
    expect(stub.posted).toHaveLength(1)
    const state = await lifecycleState(directory)
    expect(
      Object.values(state.hostedMappings)
        .flatMap((records) => Object.values(records))
        .map((record) => record.hostedSessionId),
    ).toEqual([HOSTED_SESSION_ID])
    expect(Object.values(state.operations)[0]?.status).toBe('succeeded')
  })

  it('reports a clear pending state when the starting box never binds in time', async () => {
    const directory = await temporaryDirectory()
    // The mapped box never leaves provisioning inside the wait window. The
    // resume must say the create is still pending, not throw a TypeError or
    // claim a stopped box.
    let polls = 0
    const stub = await stubApi({
      creates: [{ kind: 'accepted', sessionId: HOSTED_SESSION_ID }],
      sessions: { [HOSTED_SESSION_ID]: sessionBody(HOSTED_SESSION_ID) },
    })
    // Serve provisioning until the resume's wait window closes, then settle.
    const original = stub.api.generated.getSession.bind(stub.api.generated)
    stub.api.generated.getSession = (async (args: Parameters<typeof original>[0]) => {
      polls += 1
      if (polls > 4 && args.path.sessionId === HOSTED_SESSION_ID) {
        return original(args)
      }
      if (args.path.sessionId === HOSTED_SESSION_ID) {
        return {
          body: startingSessionBody(HOSTED_SESSION_ID),
          replay: false,
          requestId: 'r',
          status: 200,
        }
      }
      return original(args)
    }) as typeof original
    const service = lostAnswerService(directory, stub.api, {
      mode: 'after-mapping',
      waitOptions: {
        healthyPollMilliseconds: 1,
        healthyPollMaxMilliseconds: 1,
        deadlineMilliseconds: 5,
        now: () => Date.now(),
      },
    })
    await expect(service.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
    const pending = await service.start().catch((error: unknown) => error)
    expect(pending).toMatchObject({
      code: 'SANDBOX_NOT_READY',
      providerCode: 'CREATE_PENDING',
      details: { nextStep: 'ocbox start' },
    })
    // The message names which resume this was, so the user sees how close the
    // create is to the ceiling after which it is no longer resumed. The first
    // send is lost and this is the first replay, so it is send 2 of 5.
    expect(String((pending as Error).message)).toContain('resume 2 of 5')
    // The intent and its mapping survive for the next resume.
    const state = await lifecycleState(directory)
    expect(Object.values(state.sessions)[0]?.state).toBe('creating')
    expect(Object.values(state.hostedMappings).flatMap((r) => Object.values(r))).toHaveLength(1)
  })

  it('advances the resume count in each pending message', async () => {
    const directory = await temporaryDirectory()
    // The mapped box never binds, so every start is another resume of the same
    // create. Each pending message must name a higher count: a message stuck
    // on "resume 2 of 5" would hide that the ceiling is getting closer.
    const stub = await stubApi({
      creates: [{ kind: 'accepted', sessionId: HOSTED_SESSION_ID }],
      sessions: { [HOSTED_SESSION_ID]: startingSessionBody(HOSTED_SESSION_ID) },
      startingSessions: [HOSTED_SESSION_ID],
    })
    const service = lostAnswerService(directory, stub.api, {
      mode: 'after-mapping',
      waitOptions: {
        healthyPollMilliseconds: 1,
        healthyPollMaxMilliseconds: 1,
        deadlineMilliseconds: 1,
      },
    })
    await expect(service.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
    const counts: number[] = []
    for (let resume = 0; resume < 3; resume += 1) {
      const pending = await service.start().catch((error: unknown) => error)
      expect(pending).toMatchObject({ code: 'SANDBOX_NOT_READY', providerCode: 'CREATE_PENDING' })
      const match = /resume (\d+) of (\d+)/.exec(String((pending as Error).message))
      expect(match?.[2]).toBe('5')
      counts.push(Number(match?.[1]))
    }
    expect(counts).toEqual([2, 3, 4])
  })
})

describe('review round: an unanswered create stops being resumable', () => {
  it('clears the intent after the resume ceiling and says what to do next', async () => {
    const directory = await temporaryDirectory()
    // The first send is lost and every resume after it is a 5xx: the key can
    // never answer. After the bounded number of resumes the CLI stops replaying
    // it, clears the intent and tells the user how to get a box.
    const stub = await stubApi({
      creates: [
        { kind: 'accepted', sessionId: HOSTED_SESSION_ID },
        { kind: 'server-error', status: 503 },
      ],
    })
    const service = lostAnswerService(directory, stub.api, { mode: 'before-mapping' })
    // The first send is lost and counts as resume 1; each further 5xx spends
    // one more. Once the ceiling is spent, the next start clears the intent.
    await expect(service.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
    const ceiling = (LifecycleService as unknown as { CREATE_RESUME_CEILING: number })
      .CREATE_RESUME_CEILING
    // The lost send already spent one; each 5xx spends one more, and the
    // start that finds the ceiling spent raises the guidance instead of
    // sending again.
    let exhausted: unknown
    for (let resume = 1; resume <= ceiling; resume += 1) {
      exhausted = await service.start().catch((error: unknown) => error)
      expect(exhausted).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
    }
    expect(exhausted).toMatchObject({ details: { nextStep: 'ocbox start --new' } })
    expect(String((exhausted as Error).message)).toContain('no longer retried')
    // The intent is gone, so the next start is a new create under a new key.
    const cleared = await lifecycleState(directory)
    expect(Object.keys(cleared.pendingCreateBodies)).toHaveLength(0)
    expect(Object.keys(cleared.sessions)).toHaveLength(0)
    expect(cleared.activeSessionId).toBeNull()

    const fresh = await service.start(true).catch((error: unknown) => error)
    // The stub still answers 5xx after the scripted first entries; the point
    // is that a fresh create mints a new key and does not resume the old one.
    expect(fresh).toBeDefined()
    const keys = stub.posted.map((post) => post.idempotencyKey)
    expect(keys[keys.length - 1]).not.toBe(keys[0])
  })

  it('names the hosted box in the exhausted message when one was seen', async () => {
    const directory = await temporaryDirectory()
    // The mapping exists (the answer arrived after the mapping was written),
    // but the box never becomes usable and every resume trips the wait. The
    // ceiling eventually clears the intent, naming the box the user may still
    // own.
    const stub = await stubApi({
      creates: [{ kind: 'accepted', sessionId: HOSTED_SESSION_ID }],
      sessions: { [HOSTED_SESSION_ID]: startingSessionBody(HOSTED_SESSION_ID) },
      startingSessions: [HOSTED_SESSION_ID],
    })
    const service = lostAnswerService(directory, stub.api, {
      mode: 'after-mapping',
      waitOptions: {
        healthyPollMilliseconds: 1,
        healthyPollMaxMilliseconds: 1,
        deadlineMilliseconds: 1,
      },
    })
    await expect(service.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
    const ceiling = (LifecycleService as unknown as { CREATE_RESUME_CEILING: number })
      .CREATE_RESUME_CEILING
    // The lost send spent one resume; each pending wait spends one more, and
    // the start that finds the ceiling names the box it will no longer resume.
    let exhausted: OcboxError | undefined
    for (let resume = 0; resume <= ceiling && exhausted === undefined; resume += 1) {
      const error = await service.start().catch((thrown: unknown) => thrown)
      if (error instanceof OcboxError) {
        // biome-ignore lint/complexity/useLiteralKeys: Redacted details are an index signature.
        if (error.details?.['nextStep'] === 'ocbox start --new') exhausted = error
        else expect(error.providerCode).toBe('CREATE_PENDING')
      }
    }
    expect(exhausted).toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      details: { nextStep: 'ocbox start --new' },
    })
    expect(exhausted?.message).toContain(HOSTED_SESSION_ID)
  })

  it('stops resuming an intent older than the TTL even under the resume ceiling', async () => {
    const directory = await temporaryDirectory()
    // A create whose key keeps losing its answer is resumed at most once per
    // day in practice, so the resume count alone would keep an abandoned
    // intent alive forever. The intent records when it was first sent, and an
    // intent older than 24 h is refused and cleared without another send.
    const stub = await stubApi({
      creates: [
        { kind: 'accepted', sessionId: HOSTED_SESSION_ID },
        { kind: 'server-error', status: 503 },
      ],
    })
    let clock = new Date(TEST_NOW)
    const service = lostAnswerService(directory, stub.api, {
      mode: 'before-mapping',
      now: () => clock,
    })
    await expect(service.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
    // One resume spends one of the five, and a second proves the intent stays
    // resumable well before the ceiling.
    await expect(service.start()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
    const before = await lifecycleState(directory)
    expect(Object.values(before.pendingCreateBodies)[0]?.resumes).toBe(2)
    const posts = stub.posted.length

    const ttl = (LifecycleService as unknown as { CREATE_INTENT_TTL_MILLISECONDS: number })
      .CREATE_INTENT_TTL_MILLISECONDS
    // One millisecond short of the TTL still resumes.
    clock = new Date(TEST_NOW + ttl - 1)
    await expect(service.start()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' })
    expect(stub.posted.length).toBe(posts + 1)

    // At the TTL the intent expires: no send is made, and the same guidance a
    // spent ceiling raises is returned.
    clock = new Date(TEST_NOW + ttl)
    const expired = await service.start().catch((error: unknown) => error)
    expect(expired).toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      details: { nextStep: 'ocbox start --new' },
    })
    expect(stub.posted.length).toBe(posts + 1)
    const cleared = await lifecycleState(directory)
    expect(Object.keys(cleared.pendingCreateBodies)).toHaveLength(0)
    expect(Object.keys(cleared.sessions)).toHaveLength(0)
    expect(cleared.activeSessionId).toBeNull()
  })
})

describe('review round: the send that just ran decides the refusal', () => {
  it('treats IDEMPOTENCY_IN_PROGRESS as retryable and keeps the intent resumable', async () => {
    const directory = await temporaryDirectory()
    // The first send's answer is lost. The resume is told the journal entry is
    // still being processed: that is an unknown outcome, not a refusal, so the
    // intent stays and the next start replays the same key and body.
    const stub = await stubApi({
      creates: [
        { kind: 'accepted', sessionId: HOSTED_SESSION_ID },
        { kind: 'in-progress' },
        { kind: 'accepted', sessionId: HOSTED_SESSION_ID },
      ],
    })
    const service = lostAnswerService(directory, stub.api, { mode: 'before-mapping' })
    await expect(service.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
    await expect(service.start()).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      providerCode: 'IDEMPOTENCY_IN_PROGRESS',
    })
    const pending = await lifecycleState(directory)
    // Nothing was deleted, and the key and body survive for the next resume.
    expect(Object.keys(pending.sessions)).toHaveLength(1)
    expect(Object.values(pending.pendingCreateBodies)[0]?.sends).toBe(2)
    expect(Object.keys(pending.operations)).toHaveLength(1)

    const recovered = await service.start()
    expect(recovered.session.state).toBe('active')
    expect(stub.posted).toHaveLength(3)
    expect(stub.posted[2]?.idempotencyKey).toBe(stub.posted[0]?.idempotencyKey)
    expect(stub.posted[2]?.body).toBe(stub.posted[0]?.body)
  })

  it('keeps the intent on a replayed 5xx but takes a replayed refusal as the key’s answer', async () => {
    const directory = await temporaryDirectory()
    // The first send's answer is lost; the resume is answered with a definite
    // refusal. Because that refusal came from a replay of the stored key and
    // body, it proves the key made no box: the intent is removed.
    const stub = await stubApi({
      creates: [
        { kind: 'accepted', sessionId: HOSTED_SESSION_ID },
        { kind: 'refused', code: 'USAGE_LIMIT', reasonCode: 'user_active_limit' },
      ],
    })
    const service = lostAnswerService(directory, stub.api, { mode: 'before-mapping' })
    await expect(service.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
    await expect(service.start()).rejects.toMatchObject({ code: 'USAGE_LIMIT' })
    const state = await lifecycleState(directory)
    expect(Object.keys(state.sessions)).toHaveLength(0)
    expect(Object.keys(state.pendingCreateBodies)).toHaveLength(0)
    // The refusal came from the replay: two sends, one key, one body.
    expect(stub.posted).toHaveLength(2)
    expect(stub.posted[1]?.idempotencyKey).toBe(stub.posted[0]?.idempotencyKey)
  })
})

describe('review round: two resumes cannot map one create twice', () => {
  it('writes one local record when two resumes race to map the same box', async () => {
    const directory = await temporaryDirectory()
    // The first send's answer is lost before any mapping, so each resume is a
    // fresh process with its own randomly minted local id. Both resumes read
    // the same journal box. The first provider's POST is held until the second
    // resume has finished its own create and written its mapping, so the first
    // one's mapping write is the second write for one hosted Session.
    const sessions = new Map<string, Record<string, unknown>>()
    let posts = 0
    let releaseFirst: (() => void) | undefined
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstSeen: (() => void) | undefined
    const firstArrived = new Promise<void>((resolve) => {
      firstSeen = resolve
    })
    const { api } = await seededApi(async (input, init) => {
      const url = new URL(String(input))
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.pathname === `/v1/projects/${HOSTED_PROJECT}` && method === 'GET')
        return jsonResponse({ id: HOSTED_PROJECT })
      if (url.pathname === `/v1/projects/${HOSTED_PROJECT}/sessions` && method === 'POST') {
        posts += 1
        if (posts === 1) {
          firstSeen?.()
          await firstHeld
        }
        sessions.set(HOSTED_SESSION_ID, sessionBody(HOSTED_SESSION_ID))
        return jsonResponse(
          {
            createdAt: MAPPING_AT,
            id: `opc_${HOSTED_SESSION_ID}`,
            kind: 'session_create',
            progress: 100,
            projectId: HOSTED_PROJECT,
            requestId: HOSTED_SESSION_ID,
            session: sessionBody(HOSTED_SESSION_ID),
            sessionId: HOSTED_SESSION_ID,
            state: 'succeeded',
            updatedAt: MAPPING_AT,
          },
          202,
        )
      }
      const operation = /^\/v1\/operations\/([^/]+)$/.exec(url.pathname)
      if (operation !== null && method === 'GET')
        return jsonResponse({
          createdAt: MAPPING_AT,
          error: null,
          id: operation[1],
          kind: 'session_create',
          progress: 100,
          projectId: HOSTED_PROJECT,
          requestId: HOSTED_SESSION_ID,
          resource: null,
          sessionId: HOSTED_SESSION_ID,
          state: 'succeeded',
          updatedAt: MAPPING_AT,
        })
      const matched = /^\/v1\/sessions\/([^/]+)$/.exec(url.pathname)
      if (matched !== null && method === 'GET') {
        const session = sessions.get(matched[1] ?? '')
        return session === undefined
          ? jsonResponse({ error: { code: 'NOT_FOUND', message: 'missing' } }, 404)
          : jsonResponse(session)
      }
      return jsonResponse({})
    })
    const store = new LifecycleStore(directory, PROJECT_ID)
    const localSession = SessionIdSchema.parse('66666666-6666-4666-8666-666666666666')
    const request = {
      projectId: PROJECT_ID,
      sessionId: localSession,
      specification: toSandboxSpec(HOSTED_CONFIG),
      adoption: {
        strategy: 'metadata_search_then_adopt' as const,
        metadata: {
          sessionId: localSession,
          operationId: OperationIdSchema.parse('22222222-2222-4222-8222-222222222222'),
        },
      },
    }
    const context = {
      requestId: '44444444-4444-4434-8434-444444444444',
      issuedAt: MAPPING_AT,
      operationId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey:
        'create:66666666-6666-4666-8666-666666666666:22222222-2222-4222-8222-222222222222',
      attempt: 2,
    } as OperationContext
    const createWith = (localId: string) => {
      const provider = new OcboxSandboxProvider({
        api,
        hostedProjectId: HOSTED_PROJECT,
        mappingScope: () => Promise.resolve('login-scope'),
        createId: () => localId,
      })
      provider.bindLifecycleStore(store)
      return provider.create(context, request as CreateSandboxRequest, {
        body: { requestedSpec: {} },
        attempt: 2,
      })
    }
    const first = createWith('77777777-7777-4777-8777-777777777777')
    await firstArrived
    const second = createWith('88888888-8888-4888-8888-888888888888')
    // Only after the second resume has fully written its mapping may the first
    // one's held POST answer, so the first mapping write is the late one.
    await second.then(() => releaseFirst?.())
    const settled = await Promise.allSettled([first, second])
    expect(settled.filter((result) => result.status === 'fulfilled').length).toBe(2)
    const state = await lifecycleState(directory)
    const records = Object.values(state.hostedMappings).flatMap((scope) => Object.values(scope))
    expect(records).toHaveLength(1)
    expect(records[0]?.hostedSessionId).toBe(HOSTED_SESSION_ID)
  })
})

describe('review round: only the send that just ran decides a refusal', () => {
  it('does not delete the intent when a first send is refused but the body was not replayed', async () => {
    const directory = await temporaryDirectory()
    // A first send is refused by the admission. HEAD's shortcut would read the
    // stored body's send count and — after any earlier resume — treat this
    // refusal as a replay's own answer. The decision must come from the send
    // that just ran: this was a first send, so the older spec evidence decides,
    // and it finds an unmapped box with the requested spec.
    const stub = await stubApi({
      creates: [{ kind: 'refused', code: 'USAGE_LIMIT', reasonCode: 'user_active_limit' }],
      sessions: { [HOSTED_SESSION_ID]: sessionBody(HOSTED_SESSION_ID) },
    })
    const service = lostAnswerService(directory, stub.api, { lost: 0 })
    await expect(service.start(true)).rejects.toMatchObject({ code: 'USAGE_LIMIT' })
    // The spec evidence sees the server's unmapped Session, so the intent is
    // kept in state error rather than deleted.
    const state = await lifecycleState(directory)
    expect(Object.keys(state.sessions)).toHaveLength(1)
    expect(Object.values(state.sessions)[0]?.state).toBe('error')
    expect(stub.posted).toHaveLength(1)
  })

  it('takes a replayed refusal as proof even when the earlier send count is two', async () => {
    const directory = await temporaryDirectory()
    // The first send loses its answer; the resume that replays the stored body
    // is refused. That refusal is the key's own answer, so the intent is
    // removed. The same two-send state with a *first* send (above) would not
    // be enough.
    const stub = await stubApi({
      creates: [
        { kind: 'accepted', sessionId: HOSTED_SESSION_ID },
        { kind: 'refused', code: 'USAGE_LIMIT', reasonCode: 'user_active_limit' },
      ],
    })
    const service = lostAnswerService(directory, stub.api, { mode: 'before-mapping' })
    await expect(service.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
    await expect(service.start()).rejects.toMatchObject({ code: 'USAGE_LIMIT' })
    const state = await lifecycleState(directory)
    expect(Object.keys(state.sessions)).toHaveLength(0)
    expect(Object.keys(state.pendingCreateBodies)).toHaveLength(0)
  })
})

describe('review round: a locally raised error is never a server refusal', () => {
  it('keeps the intent when the replay path raises a local INVALID_SPEC', async () => {
    const directory = await temporaryDirectory()
    // The first send's answer is lost, so the next start is a replay. Before it
    // can send, the CLI's own memory rule refuses the configuration. That local
    // error proves nothing about the key's box, so it must not delete the
    // intent the way a replayed server refusal does.
    const stub = await stubApi({ creates: [{ kind: 'accepted', sessionId: HOSTED_SESSION_ID }] })
    const first = lostAnswerService(directory, stub.api, { mode: 'before-mapping' })
    await expect(first.start(true)).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
    const saved = await lifecycleState(directory)
    const storedBody = Object.values(saved.pendingCreateBodies)[0]?.body
    expect(storedBody).toBeDefined()

    // The provider raises the memory refusal itself, before any request, while
    // still handed the stored replay body (so `sends` is already past one).
    const provider = new LocalRefusalProvider({ api: stub.api })
    const service = new LifecycleService({
      config: HOSTED_CONFIG,
      projectId: PROJECT_ID,
      store: new LifecycleStore(directory, PROJECT_ID),
      registry: new ProviderRegistry().register('ocbox', () => provider),
      createId: sequenceOfIds(),
      now: () => new Date(TEST_NOW),
    })
    const refusal = await service.start().catch((error: unknown) => error)
    expect(refusal).toMatchObject({ code: 'INVALID_SPEC' })
    // The intent survives with its first-send body intact for the next resume.
    const after = await lifecycleState(directory)
    expect(Object.keys(after.sessions)).toHaveLength(1)
    expect(Object.values(after.pendingCreateBodies)[0]?.body).toEqual(storedBody)
  })
})

/** Raises the CLI's own memory refusal on every send, before any request. */
class LocalRefusalProvider extends OcboxSandboxProvider {
  constructor(options: { api: Api }) {
    super({
      api: options.api,
      hostedProjectId: HOSTED_PROJECT,
      mappingScope: () => Promise.resolve('login-scope'),
    })
  }

  override async create(
    _context: OperationContext,
    _request: CreateSandboxRequest,
    _replay?: HostedCreateReplay,
  ): Promise<SandboxMutationResult> {
    assertHostedMemoryMib(512)
    throw new TypeError('unreachable')
  }
}
