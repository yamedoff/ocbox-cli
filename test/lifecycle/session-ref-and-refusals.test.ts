import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_PROJECT_CONFIG } from '../../src/cli/runtime.js'
import { parseProjectConfig, toSandboxSpec } from '../../src/config/index.js'
import {
  type LifecycleMutationRequest,
  OperationContextSchema,
  ProjectIdSchema,
  SessionIdSchema,
} from '../../src/contracts.js'
import { LifecycleService, LifecycleStore } from '../../src/lifecycle/index.js'
import { FakeSandboxProvider } from '../../src/providers/fake/index.js'
import { ProviderRegistry } from '../../src/providers/index.js'
import { OcboxSandboxProvider } from '../../src/providers/ocbox/provider.js'
import { parseExecArguments } from '../../src/execution/cli-arguments.js'
import { rawSessionReference, withoutSessionReference } from '../../src/commands/exec.js'
import {
  errorResponse,
  HOSTED_PROJECT,
  HOSTED_SANDBOX,
  hostedSessionFixture,
  jsonResponse,
  seededApi,
} from '../providers/doubles.js'
import { TEST_NOW } from '../auth/doubles.js'

/** The mapping timestamps are ISO strings; TEST_NOW is an epoch number. */
const MAPPING_AT = new Date(TEST_NOW).toISOString()

const PROJECT_ID = ProjectIdSchema.parse('11111111-1111-4111-8111-111111111111')
const HOSTED_CONFIG = parseProjectConfig(
  DEFAULT_PROJECT_CONFIG.replace(
    'name = "fake"\nruntimeClass = "container"\nregion = "local"',
    'name = "ocbox"',
  ),
)
const LOCAL_SESSION = SessionIdSchema.parse('66666666-6666-4666-8666-666666666666')
const BOX_ID = 'bnd_0123456789abcdef0123456789abcd'
const SES_ID = 'ses_0123456789abcdef0123456789abcd'
const HOSTED_SANDBOX_ID = '88888888-8888-4888-8888-888888888888'
const OPERATION_ID = LOCAL_SESSION

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'ocbox-p2-'))
  directories.push(directory)
  return directory
}

/** A fake-provider service for one state directory. */
function fakeService(
  directory: string,
  overrides: {
    readonly provider?: FakeSandboxProvider
    readonly registry?: ProviderRegistry
  } = {},
): LifecycleService {
  const registry = new ProviderRegistry().register(
    'fake',
    () => overrides.provider ?? new FakeSandboxProvider(directory),
  )
  return new LifecycleService({
    config: parseProjectConfig(DEFAULT_PROJECT_CONFIG),
    projectId: PROJECT_ID,
    store: new LifecycleStore(directory, PROJECT_ID),
    registry,
  })
}

describe('A3: one resolver accepts local, ses_ and bnd_ ids', () => {
  it('rejects an unknown local shape with the message naming every accepted form', async () => {
    const directory = await temporaryDirectory()
    await expect(fakeService(directory).status('not-a-session')).rejects.toMatchObject({
      code: 'INVALID_SPEC',
      message: expect.stringContaining('bnd_'),
    })
  })

  it('resolves a hosted ses_ id this login maps to the mapped local Session', async () => {
    const directory = await temporaryDirectory()
    const store = new LifecycleStore(directory, PROJECT_ID)
    const session = await fakeService(directory).start()
    await store.update((current) => ({
      ...current,
      hostedMappings: {
        'login-scope': {
          [HOSTED_SANDBOX_ID]: {
            createdAt: MAPPING_AT,
            deleted: false,
            hostedSandboxId: 'sbx-mapped-box',
            hostedSessionId: SES_ID,
            localId: HOSTED_SANDBOX_ID,
            localProjectId: PROJECT_ID,
            localSessionId: session.session.id,
            spec: toSandboxSpec(parseProjectConfig(DEFAULT_PROJECT_CONFIG)),
            stale: false,
            updatedAt: MAPPING_AT,
          },
        },
      },
    }))

    // `status` now takes the hosted id of a box it already maps, without a
    // network call, and returns the mapped local Session.
    const inspected = await fakeService(directory).status(SES_ID)
    expect(inspected.session.id).toBe(session.session.id)
  })

  it('resolves a bnd_ box id to its owning Session through the hosted list', async () => {
    const directory = await temporaryDirectory()
    const requests: string[] = []
    const { api } = await seededApi((input) => {
      const url = new URL(String(input))
      requests.push(`${url.pathname}${url.search}`)
      if (url.pathname === `/v1/sessions/${SES_ID}`)
        return Promise.resolve(
          jsonResponse(
            hostedSessionFixture({
              id: SES_ID,
              primarySandboxId: BOX_ID,
              projectId: HOSTED_PROJECT,
              sandboxes: [
                {
                  active: true,
                  boundAt: '2026-09-12T10:00:00.000Z',
                  ordinal: 0,
                  releasedAt: null,
                  role: 'primary',
                  sandboxId: BOX_ID,
                  state: 'running',
                },
              ],
            }),
          ),
        )
      if (url.pathname === '/v1/projects/proj_hosted_1/sessions')
        return Promise.resolve(
          jsonResponse({
            data: [
              hostedSessionFixture({
                id: SES_ID,
                primarySandboxId: BOX_ID,
                sandboxes: [
                  {
                    active: true,
                    boundAt: '2026-09-12T10:00:00.000Z',
                    ordinal: 0,
                    releasedAt: null,
                    role: 'primary',
                    sandboxId: BOX_ID,
                    state: 'running',
                  },
                ],
                projectId: HOSTED_PROJECT,
              }),
            ],
            nextCursor: null,
          }),
        )
      return Promise.resolve(jsonResponse({ id: HOSTED_PROJECT }))
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      mappingScope: () => Promise.resolve('login-scope'),
    })
    const registry = new ProviderRegistry().register('ocbox', () => provider)
    const service = new LifecycleService({
      config: HOSTED_CONFIG,
      projectId: PROJECT_ID,
      store: new LifecycleStore(directory, PROJECT_ID),
      registry,
    })

    const view = await service.status(BOX_ID)

    // The box resolves to the Session whose primary binding it is, adopted
    // into local state; the API never sees the box id as a Session id.
    expect(view.session.state).toBe('active')
    expect(requests.every((path) => !path.includes(BOX_ID))).toBe(true)
    const state = await new LifecycleStore(directory, PROJECT_ID).load()
    expect(Object.values(state.sessions)).toHaveLength(1)
  })

  it('never creates a Session for a bnd_ id the server does not own', async () => {
    const directory = await temporaryDirectory()
    let creates = 0
    const { api } = await seededApi((input) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/projects/proj_hosted_1/sessions')
        return Promise.resolve(jsonResponse({ data: [], nextCursor: null }))
      if (url.pathname === `/v1/sessions/${SES_ID}`)
        return Promise.resolve(
          jsonResponse(
            hostedSessionFixture({
              id: SES_ID,
              primarySandboxId: BOX_ID,
              projectId: HOSTED_PROJECT,
              sandboxes: [
                {
                  active: true,
                  boundAt: '2026-09-12T10:00:00.000Z',
                  ordinal: 0,
                  releasedAt: null,
                  role: 'primary',
                  sandboxId: BOX_ID,
                  state: 'running',
                },
              ],
            }),
          ),
        )
      if (url.pathname === '/v1/projects/proj_hosted_1')
        return Promise.resolve(jsonResponse({ id: HOSTED_PROJECT }))
      creates += 1
      return Promise.resolve(jsonResponse({}, 404))
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      mappingScope: () => Promise.resolve('login-scope'),
    })
    const service = new LifecycleService({
      config: HOSTED_CONFIG,
      projectId: PROJECT_ID,
      store: new LifecycleStore(directory, PROJECT_ID),
      registry: new ProviderRegistry().register('ocbox', () => provider),
    })

    await expect(service.status(BOX_ID)).rejects.toMatchObject({ code: 'SANDBOX_NOT_FOUND' })
    expect(creates).toBe(0)
    const state = await new LifecycleStore(directory, PROJECT_ID).load()
    expect(Object.keys(state.sessions)).toHaveLength(0)
  })

  it('accepts a hosted ses_ id through exec by resolving it first', () => {
    const tokens = ['--json', '--session', SES_ID, '--', 'tool']
    expect(rawSessionReference(tokens)).toBe(SES_ID)
    // The grammar rejects the hosted id itself...
    expect(() => parseExecArguments(tokens)).toThrow()
    // ...so the command pre-resolves it from the token stream and gives the
    // grammar the selection removed, not a placeholder ID: the runner's own
    // target/session identity check must not compare a value the user never
    // typed against the Session that was resolved.
    const stripped = withoutSessionReference(tokens)
    expect(parseExecArguments(stripped).sessionId).toBeNull()
    expect(parseExecArguments(stripped).command).toEqual({ mode: 'argv', argv: ['tool'] })
  })

  it('removes --session in both spellings and leaves remote argv untouched', () => {
    expect(withoutSessionReference(['--session', SES_ID, '--json', '--', 'tool'])).toEqual([
      '--json',
      '--',
      'tool',
    ])
    expect(withoutSessionReference(['--session=ses_x', '--', 'tool'])).toEqual(['--', 'tool'])
    // A missing value is left in place so the grammar reports it, and a value
    // after `--` is remote argv, never a selection.
    expect(withoutSessionReference(['--session', '--', 'tool'])).toEqual([
      '--session',
      '--',
      'tool',
    ])
    expect(withoutSessionReference(['--session'])).toEqual(['--session'])
    expect(withoutSessionReference(['--json', '--', '--session', SES_ID])).toEqual([
      '--json',
      '--',
      '--session',
      SES_ID,
    ])
  })
})

describe('A3: resolving a box never changes the selected box', () => {
  /** A hosted service whose API owns one running box, `SES_ID`. */
  async function hostedWithOneBox(directory: string): Promise<LifecycleService> {
    const { api } = await seededApi((input) => {
      const url = new URL(String(input))
      if (url.pathname === `/v1/sessions/${SES_ID}`)
        return Promise.resolve(
          jsonResponse(
            hostedSessionFixture({
              id: SES_ID,
              primarySandboxId: BOX_ID,
              projectId: HOSTED_PROJECT,
              sandboxes: [
                {
                  active: true,
                  boundAt: '2026-09-12T10:00:00.000Z',
                  ordinal: 0,
                  releasedAt: null,
                  role: 'primary',
                  sandboxId: BOX_ID,
                  state: 'running',
                },
              ],
            }),
          ),
        )
      if (url.pathname === '/v1/projects/proj_hosted_1/sessions')
        return Promise.resolve(
          jsonResponse({
            data: [
              hostedSessionFixture({
                id: SES_ID,
                primarySandboxId: BOX_ID,
                projectId: HOSTED_PROJECT,
                sandboxes: [
                  {
                    active: true,
                    boundAt: '2026-09-12T10:00:00.000Z',
                    ordinal: 0,
                    releasedAt: null,
                    role: 'primary',
                    sandboxId: BOX_ID,
                    state: 'running',
                  },
                ],
              }),
            ],
            nextCursor: null,
          }),
        )
      return Promise.resolve(jsonResponse({ id: HOSTED_PROJECT }))
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      mappingScope: () => Promise.resolve('login-scope'),
    })
    return new LifecycleService({
      config: HOSTED_CONFIG,
      projectId: PROJECT_ID,
      store: new LifecycleStore(directory, PROJECT_ID),
      registry: new ProviderRegistry().register('ocbox', () => provider),
    })
  }

  /** Seed box A as the selected local Session, and return its id. */
  async function selectedBoxA(directory: string): Promise<string> {
    const store = new LifecycleStore(directory, PROJECT_ID)
    const now = new Date().toISOString()
    const boxA = '99999999-9999-4999-8999-999999999999'
    await store.update((current) => ({
      ...current,
      activeSessionId: SessionIdSchema.parse(boxA),
      sessions: {
        [boxA]: {
          bindings: [],
          createdAt: now,
          currentOperationId: null,
          id: SessionIdSchema.parse(boxA),
          projectId: PROJECT_ID,
          providerVerifiedAt: now,
          sandboxDeletionVerifiedAt: now,
          state: 'destroyed',
          updatedAt: now,
        },
      },
    }))
    return boxA
  }

  it('keeps the selected box when status adopts an unknown ses_ box', async () => {
    const directory = await temporaryDirectory()
    const boxA = await selectedBoxA(directory)

    const inspected = await (await hostedWithOneBox(directory)).status(SES_ID)
    // Box B was read from the API and linked locally...
    expect(inspected.session.id).not.toBe(boxA)
    // ...but the selection still points at box A.
    const state = await new LifecycleStore(directory, PROJECT_ID).load()
    expect(state.activeSessionId).toBe(boxA)
  })

  it('keeps the selected box when status adopts an unknown bnd_ box', async () => {
    const directory = await temporaryDirectory()
    const boxA = await selectedBoxA(directory)

    const inspected = await (await hostedWithOneBox(directory)).status(BOX_ID)
    expect(inspected.session.id).not.toBe(boxA)
    const state = await new LifecycleStore(directory, PROJECT_ID).load()
    expect(state.activeSessionId).toBe(boxA)
  })

  it('still selects the adopted box through use', async () => {
    const directory = await temporaryDirectory()

    const used = await (await hostedWithOneBox(directory)).use(SES_ID)

    const state = await new LifecycleStore(directory, PROJECT_ID).load()
    expect(state.activeSessionId).toBe(used.session.id)
    expect(used.selected).toBe(true)
  })
})

describe('A5: a refused create that the server kept stays in local state', () => {
  async function hostedService(
    directory: string,
    scenario: 'kept' | 'empty' | 'unreachable',
  ): Promise<LifecycleService> {
    const { api } = await seededApi((input, init) => {
      const url = new URL(String(input))
      const method = init?.method ?? 'GET'
      if (url.pathname === '/v1/projects/proj_hosted_1/sessions' && method === 'POST') {
        // The admission refusal the API answers a create with; no Session is
        // created, yet the scenario may hold one the login never mapped.
        return Promise.resolve(
          jsonResponse(
            {
              error: {
                code: 'USAGE_LIMIT',
                message: 'You have reached your active session limit',
                reason: 'user_active_limit',
              },
              requestId: 'request-1',
            },
            409,
          ),
        )
      }
      if (url.pathname === '/v1/projects/proj_hosted_1/sessions') {
        if (scenario === 'unreachable') return Promise.resolve(errorResponse('INTERNAL', 500))
        return Promise.resolve(
          jsonResponse({
            data:
              scenario === 'kept'
                ? [
                    hostedSessionFixture({
                      id: SES_ID,
                      projectId: HOSTED_PROJECT,
                      requestedSpec: {},
                    }),
                  ]
                : [],
            nextCursor: null,
          }),
        )
      }
      return Promise.resolve(jsonResponse({ id: HOSTED_PROJECT }))
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      mappingScope: () => Promise.resolve('login-scope'),
    })
    return new LifecycleService({
      config: HOSTED_CONFIG,
      projectId: PROJECT_ID,
      store: new LifecycleStore(directory, PROJECT_ID),
      registry: new ProviderRegistry().register('ocbox', () => provider),
      createId: sequenceOfIds(),
    })
    function sequenceOfIds(): () => string {
      let counter = 0
      return () => `aaaaaaaa-aaaa-4aaa-8aaa-${String(++counter).padStart(12, '0')}`
    }
  }

  it('keeps the Session in state error when the server still holds an unmapped box', async () => {
    const directory = await temporaryDirectory()
    const service = await hostedService(directory, 'kept')

    await expect(service.start()).rejects.toMatchObject({ code: 'USAGE_LIMIT' })

    const state = await new LifecycleStore(directory, PROJECT_ID).load()
    const sessions = Object.values(state.sessions)
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.state).toBe('error')
    expect(state.activeSessionId).toBe(sessions[0]?.id)
  })

  it('deletes the Session only when the server proves it holds no such box', async () => {
    const directory = await temporaryDirectory()
    const service = await hostedService(directory, 'empty')

    await expect(service.start()).rejects.toMatchObject({ code: 'USAGE_LIMIT' })

    const state = await new LifecycleStore(directory, PROJECT_ID).load()
    expect(Object.keys(state.sessions)).toHaveLength(0)
    expect(state.activeSessionId).toBeNull()
  })

  it('keeps the Session in state error when the server check itself fails', async () => {
    const directory = await temporaryDirectory()
    const service = await hostedService(directory, 'unreachable')

    await expect(service.start()).rejects.toBeDefined()

    const state = await new LifecycleStore(directory, PROJECT_ID).load()
    const sessions = Object.values(state.sessions)
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.state).toBe('error')
  })
})

describe('A1b: destroy pre-wait calls are bounded', () => {
  it('fails with OPERATION_TIMEOUT when the project check never answers', async () => {
    const directory = await temporaryDirectory()
    let hang = true
    const { api } = await seededApi((input) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/projects/proj_hosted_1' && hang) {
        return new Promise<Response>(() => undefined)
      }
      return Promise.resolve(jsonResponse({ id: HOSTED_PROJECT }))
    })
    const provider = new OcboxSandboxProvider({
      api,
      hostedProjectId: HOSTED_PROJECT,
      mappingScope: () => Promise.resolve('login-scope'),
      waitOptions: { deadlineMilliseconds: 100, now: () => Date.now() },
    })
    const store = new LifecycleStore(directory, PROJECT_ID)
    const now = new Date().toISOString()
    await store.update((current) => ({
      ...current,
      hostedMappings: {
        'login-scope': {
          [HOSTED_SANDBOX_ID]: {
            createdAt: now,
            deleted: false,
            hostedSandboxId: HOSTED_SANDBOX,
            hostedSessionId: SES_ID,
            localId: HOSTED_SANDBOX_ID,
            localProjectId: PROJECT_ID,
            localSessionId: LOCAL_SESSION,
            spec: toSandboxSpec(parseProjectConfig(DEFAULT_PROJECT_CONFIG)),
            stale: false,
            updatedAt: now,
          },
        },
      },
    }))
    provider.bindLifecycleStore(store)

    const started = Date.now()
    await expect(
      provider.destroy(
        OperationContextSchema.parse({
          attempt: 1,
          idempotencyKey: 'destroy-bounded-key-123456',
          issuedAt: now,
          operationId: OPERATION_ID,
          requestId: '44444444-4444-4444-8444-444444444444',
        }),
        { sandboxId: HOSTED_SANDBOX_ID } as LifecycleMutationRequest,
      ),
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' })
    // The call returned at its deadline instead of waiting for the hung read.
    expect(Date.now() - started).toBeLessThan(5_000)
    hang = false
  })
})
