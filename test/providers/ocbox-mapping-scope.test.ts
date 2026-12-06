import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { protocolEndpointsFromIssuer } from '../../src/auth/config.js'
import { AuthMetadataSchema, AuthMetadataStore } from '../../src/auth/metadata.js'
import { createCredentialStore, defaultCredentialKey } from '../../src/auth/runtime.js'
import { credentialFromTokenPair } from '../../src/auth/token-manager.js'
import { ProjectIdSchema, SandboxIdSchema } from '../../src/contracts.js'
import { LifecycleStore } from '../../src/lifecycle/store.js'
import { createOcboxProvider } from '../../src/providers/ocbox/factory.js'
import { ExclusiveFileLock } from '../../src/state/exclusive-file-lock.js'
import { deferred, tokenPair } from '../auth/doubles.js'
import {
  HOSTED_PROJECT,
  HOSTED_SANDBOX,
  HOSTED_SESSION,
  LOCAL_IDS,
  errorResponse,
  hostedSessionFixture,
  jsonResponse,
  operationContext,
  testSpec,
} from '../providers/doubles.js'

/**
 * The hosted mapping scope is the account boundary, not the credential
 * generation. These tests drive the production factory (real credential store,
 * real metadata store, real file locks) with only `fetch` answered locally, and
 * prove that a token refresh or a re-login of the same account keeps a running
 * box's mapping reachable while a genuinely different account isolates it.
 */
let directory: string | undefined

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ocbox-mapping-scope-'))
})

afterEach(async () => {
  vi.unstubAllGlobals()
  if (directory) await rm(directory, { recursive: true, force: true })
})

const ISSUER = 'https://api.test'

function environmentFor(root: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    APPDATA: root,
    HOME: root,
    LOCALAPPDATA: root,
    USERPROFILE: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_STATE_HOME: join(root, 'state'),
  }
}

const SUBJECT = 'user-alice'
/** The access token `tokenPair('a')` mints, which the default login carries. */
const DEFAULT_TOKEN = 'a'.repeat(48)
/**
 * The generation timestamps every seeded login shares by default. They are
 * what origin/main hashed into the legacy key, so two accounts seeded with the
 * same value deliberately produce the SAME legacy key — the condition the
 * ownership gate must survive.
 */
const GENERATION_AT = Date.parse('2026-12-01T00:00:00.000Z')

async function seedLogin(
  root: string,
  options: {
    readonly subject?: string | null
    /** The generation time the metadata records; the legacy key hashes it. */
    readonly now?: number
    /** The access token the seeded credential carries; the stub keys on it. */
    readonly token?: string
  } = {},
): Promise<{ expiresAt: string; updatedAt: string }> {
  const environment = environmentFor(root)
  const endpoints = protocolEndpointsFromIssuer(ISSUER)
  const identity = defaultCredentialKey()
  const generationAt = options.now ?? GENERATION_AT
  // The credential itself is minted now, so it is valid and no refresh runs;
  // only the metadata's generation facts are pinned, because those are what
  // the legacy key hashes.
  const credential = credentialFromTokenPair(
    {
      ...tokenPair('a'),
      ...(options.token === undefined ? {} : { accessToken: options.token }),
      scope: endpoints.scopes.join(' '),
    },
    Date.now(),
  )
  await createCredentialStore(environment).set(identity, credential)
  // `null` seeds a login that never confirmed its subject; an omitted option
  // seeds the default account.
  const subject = options.subject === undefined ? SUBJECT : options.subject
  const metadata = AuthMetadataSchema.parse({
    clientId: endpoints.clientId,
    expiresAt: new Date(generationAt + 900_000).toISOString(),
    identity,
    issuer: endpoints.issuer,
    schemaVersion: 1,
    scopes: [...endpoints.scopes],
    ...(subject === null ? {} : { subject }),
    updatedAt: new Date(generationAt).toISOString(),
  })
  await new AuthMetadataStore(join(root, 'auth.json')).save(metadata)
  return { expiresAt: metadata.expiresAt ?? '', updatedAt: metadata.updatedAt }
}

/** The stable scope the factory computes: issuer, identity, subject, project. */
async function stableScope(root: string): Promise<string> {
  const { createHash } = await import('node:crypto')
  const metadata = await new AuthMetadataStore(join(root, 'auth.json')).load()
  if (metadata === null) throw new Error('the seeded login metadata is missing')
  if (metadata.subject === undefined) throw new Error('the seeded login has no subject')
  return createHash('sha256')
    .update(JSON.stringify([ISSUER, metadata.identity, metadata.subject, HOSTED_PROJECT]))
    .digest('hex')
}

/** The origin/main scope: issuer, identity, timestamps, project. */
async function legacyScope(root: string): Promise<string> {
  const { createHash } = await import('node:crypto')
  const metadata = await new AuthMetadataStore(join(root, 'auth.json')).load()
  if (metadata === null) throw new Error('the seeded login metadata is missing')
  return createHash('sha256')
    .update(
      JSON.stringify([
        ISSUER,
        metadata.identity,
        metadata.updatedAt,
        metadata.expiresAt,
        HOSTED_PROJECT,
      ]),
    )
    .digest('hex')
}

function mappingRecord(state: { projectId: string }): Record<string, unknown> {
  const sandboxId = SandboxIdSchema.parse(LOCAL_IDS.sandbox)
  return {
    [sandboxId]: {
      createdAt: new Date().toISOString(),
      deleted: false,
      hostedSandboxId: HOSTED_SANDBOX,
      hostedSessionId: HOSTED_SESSION,
      localId: sandboxId,
      localProjectId: state.projectId,
      localSessionId: LOCAL_IDS.session as never,
      spec: testSpec() as never,
      stale: false,
      updatedAt: new Date().toISOString(),
    },
  }
}

async function seedMapping(root: string): Promise<void> {
  const store = new LifecycleStore(root, ProjectIdSchema.parse(LOCAL_IDS.project))
  const scope = await stableScope(root)
  await store.update((state) => {
    state.hostedMappings[scope] = mappingRecord(state) as never
    return state
  })
}

/** Seeds a mapping under the origin/main scope, as an upgrade would find it. */
async function seedLegacyMapping(root: string): Promise<void> {
  const store = new LifecycleStore(root, ProjectIdSchema.parse(LOCAL_IDS.project))
  const scope = await legacyScope(root)
  await store.update((state) => {
    state.hostedMappings[scope] = mappingRecord(state) as never
    return state
  })
}

/**
 * A stub hosted API. `sessions` maps a hosted Session id to the accounts whose
 * token may read it; a token that is not listed gets the server's own 403, the
 * same refusal a real account switch produces. `failWith` makes every session
 * read answer that status instead, to model an unhealthy service. `respond`
 * replaces the session answer entirely, for adversarial bodies and for holding
 * a response open while another writer races the migration.
 */
function stubApi(
  options: {
    readonly sessions?: Readonly<Record<string, readonly string[]>>
    readonly failWith?: number
    readonly respond?: (
      input: unknown,
      init: RequestInit | undefined,
    ) => Promise<Response> | undefined
  } = {},
): { calls: string[] } {
  const calls: string[] = []
  // The default login's token is the one `tokenPair('a')` mints.
  const sessions = options.sessions ?? { [HOSTED_SESSION]: [DEFAULT_TOKEN] }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input))
      calls.push(url.pathname)
      const authorization = new Headers(init?.headers).get('authorization') ?? ''
      const token = authorization.replace(/^Bearer /, '')
      if (url.pathname.endsWith(`/sessions/${HOSTED_SESSION}`)) {
        const custom = options.respond?.(input, init)
        if (custom !== undefined) return custom
        if (options.failWith !== undefined)
          return errorResponse('SERVICE_UNAVAILABLE', options.failWith)
        const allowed = sessions[HOSTED_SESSION] ?? []
        if (!allowed.includes(token)) return errorResponse('FORBIDDEN', 403)
        return jsonResponse(hostedSessionFixture())
      }
      return jsonResponse({ data: [], nextCursor: null })
    }),
  )
  return { calls }
}

describe('hosted mapping scope', () => {
  it('keeps a running box reachable after a token refresh rewrites the volatile metadata', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
    await seedLogin(directory)
    await seedMapping(directory)
    const { calls } = stubApi()
    const provider = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    provider.bindLifecycleStore(store)
    // The mapping is visible before the refresh.
    await expect(provider.hostedSessionIdForLocalSession(LOCAL_IDS.session)).resolves.toBe(
      HOSTED_SESSION,
    )
    // A refresh (or `auth status` on an expired access token) rewrites the
    // generation facts. The account boundary is unchanged, so the box stays.
    const metadataStore = new AuthMetadataStore(join(directory, 'auth.json'))
    const metadata = await metadataStore.load()
    if (metadata === null) throw new Error('the seeded login metadata is missing')
    await metadataStore.save(
      AuthMetadataSchema.parse({
        ...metadata,
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        updatedAt: new Date(Date.now() + 5_000).toISOString(),
      }),
    )
    const refreshed = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    refreshed.bindLifecycleStore(store)
    await expect(refreshed.hostedSessionIdForLocalSession(LOCAL_IDS.session)).resolves.toBe(
      HOSTED_SESSION,
    )
    expect(calls).toEqual([])
  })

  it('keeps a running box reachable after a re-login of the same account', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
    await seedLogin(directory)
    await seedMapping(directory)
    stubApi()
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    // A fresh login of the same account replaces the credential generation and
    // the metadata timestamps; the identity is the same, so the box stays.
    await seedLogin(directory)
    const provider = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    provider.bindLifecycleStore(store)
    await expect(provider.hostedSessionIdForLocalSession(LOCAL_IDS.session)).resolves.toBe(
      HOSTED_SESSION,
    )
  })

  it('isolates the mappings of a different hosted project', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
    await seedLogin(directory)
    await seedMapping(directory)
    stubApi()
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    // The same account against another hosted project is a different mapping
    // scope: the first project's box must not be visible to it.
    const provider = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: 'proj_other',
      stateDirectory: directory,
    })
    provider.bindLifecycleStore(store)
    await expect(
      provider.hostedSessionIdForLocalSession(LOCAL_IDS.session),
    ).resolves.toBeUndefined()
  })

  it('refuses a second dispatch when the login is removed mid-operation', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
    await seedLogin(directory)
    await seedMapping(directory)
    const { calls } = stubApi()
    const provider = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    provider.bindLifecycleStore(store)
    await provider.list(operationContext() as never, { projectId: null, sessionId: null })
    // A logout between two requests removes the login metadata: the pinned
    // scope can no longer be proven, so the second dispatch is refused.
    await new AuthMetadataStore(join(directory, 'auth.json')).clear()
    await expect(
      provider.list(operationContext() as never, { projectId: null, sessionId: null }),
    ).rejects.toMatchObject({ code: 'AUTH_FORBIDDEN' })
    expect(calls).toHaveLength(1)
  })

  it('isolates two accounts that share the fixed production credential identity', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
    // Production always uses the fixed `hosted-oauth|ocbox|default` identity,
    // so the subject is the only per-user discriminator. Alice's box is mapped
    // under her subject; Bob signs in on the same machine with the same
    // identity and a different subject, and must not see it.
    await seedLogin(directory, { subject: 'user-alice' })
    await seedMapping(directory)
    stubApi()
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    await seedLogin(directory, { subject: 'user-bob' })
    const provider = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    provider.bindLifecycleStore(store)
    await expect(
      provider.hostedSessionIdForLocalSession(LOCAL_IDS.session),
    ).resolves.toBeUndefined()
    // Alice signing back in sees her own box again.
    await seedLogin(directory, { subject: 'user-alice' })
    const alice = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    alice.bindLifecycleStore(store)
    await expect(alice.hostedSessionIdForLocalSession(LOCAL_IDS.session)).resolves.toBe(
      HOSTED_SESSION,
    )
  })

  it('refuses a login that never confirmed its account subject', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
    await seedLogin(directory, { subject: null })
    stubApi()
    const provider = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    provider.bindLifecycleStore(
      new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project)),
    )
    // Without a subject the scope would be shared by every account on this
    // machine, so the provider refuses instead of guessing.
    await expect(provider.hostedSessionIdForLocalSession(LOCAL_IDS.session)).rejects.toMatchObject({
      code: 'AUTH_FORBIDDEN',
    })
  })

  it('migrates an origin/main mapping into the stable scope on upgrade', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
    // A CLI upgraded from origin/main finds its running box under the old
    // scope, which hashed the volatile metadata timestamps. The first read
    // proves ownership through the hosted Session and moves it into the
    // stable scope, so the box is reachable and the old bucket is gone.
    await seedLogin(directory)
    await seedLegacyMapping(directory)
    stubApi()
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    const provider = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    provider.bindLifecycleStore(store)
    await expect(provider.hostedSessionIdForLocalSession(LOCAL_IDS.session)).resolves.toBe(
      HOSTED_SESSION,
    )
    const state = await store.load()
    expect(Object.keys(state.hostedMappings)).toEqual([await stableScope(directory)])
    expect(
      Object.values(state.hostedMappings[await stableScope(directory)] ?? {}).map(
        (record) => record.hostedSessionId,
      ),
    ).toEqual([HOSTED_SESSION])
  })

  it('keeps a migrated box reachable after a refresh rewrites the legacy timestamps', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
    await seedLogin(directory)
    await seedLegacyMapping(directory)
    stubApi()
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    const provider = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    provider.bindLifecycleStore(store)
    await expect(provider.hostedSessionIdForLocalSession(LOCAL_IDS.session)).resolves.toBe(
      HOSTED_SESSION,
    )
    // The upgrade's own refresh (or a later `auth status`) rewrites the
    // timestamps the legacy key hashed. The migrated mapping lives in the
    // stable scope, so the box stays reachable.
    const metadataStore = new AuthMetadataStore(join(directory, 'auth.json'))
    const metadata = await metadataStore.load()
    if (metadata === null) throw new Error('the seeded login metadata is missing')
    await metadataStore.save(
      AuthMetadataSchema.parse({
        ...metadata,
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        updatedAt: new Date(Date.now() + 5_000).toISOString(),
      }),
    )
    const refreshed = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    refreshed.bindLifecycleStore(store)
    await expect(refreshed.hostedSessionIdForLocalSession(LOCAL_IDS.session)).resolves.toBe(
      HOSTED_SESSION,
    )
  })

  it('does not hand a legacy mapping to a different account with the same legacy key', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
    // The reviewer's exact case. Production uses one fixed credential identity
    // and the legacy key hashes only issuer, identity, generation and project,
    // so Alice and Bob — same machine, same project, same generation — compute
    // the SAME legacy key. The key therefore proves nothing about ownership;
    // only the hosted read can.
    await seedLogin(directory, { subject: 'user-alice', token: 'a'.repeat(48) })
    await seedLegacyMapping(directory)
    const aliceLegacy = await legacyScope(directory)
    const aliceStable = await stableScope(directory)
    // The stub lets only Alice's token read her Session.
    stubApi({ sessions: { [HOSTED_SESSION]: ['a'.repeat(48)] } })
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    // Bob signs in with the same generation timestamps and a different token.
    await seedLogin(directory, { subject: 'user-bob', token: 'b'.repeat(48) })
    const bobStable = await stableScope(directory)
    // The two accounts really do share the legacy key — the condition under
    // test — while their stable scopes differ.
    expect(await legacyScope(directory)).toBe(aliceLegacy)
    expect(bobStable).not.toBe(aliceStable)
    const bob = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    bob.bindLifecycleStore(store)
    await expect(bob.hostedSessionIdForLocalSession(LOCAL_IDS.session)).resolves.toBeUndefined()
    // Bob's read neither copied nor deleted Alice's legacy bucket.
    const afterBob = await store.load()
    expect(afterBob.hostedMappings[aliceLegacy]).toBeDefined()
    expect(afterBob.hostedMappings[bobStable]).toBeUndefined()
    // Alice signs back in and still migrates her own box.
    await seedLogin(directory, { subject: 'user-alice', token: 'a'.repeat(48) })
    const alice = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    alice.bindLifecycleStore(store)
    await expect(alice.hostedSessionIdForLocalSession(LOCAL_IDS.session)).resolves.toBe(
      HOSTED_SESSION,
    )
    const afterAlice = await store.load()
    expect(afterAlice.hostedMappings[aliceStable]).toBeDefined()
    expect(afterAlice.hostedMappings[aliceLegacy]).toBeUndefined()
  })

  it('fails closed when ownership cannot be established', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
    await seedLogin(directory)
    await seedLegacyMapping(directory)
    const aliceLegacy = await legacyScope(directory)
    // An unhealthy service proves nothing about ownership: the read must fail
    // rather than import or drop the record.
    stubApi({ failWith: 503 })
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    const provider = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    provider.bindLifecycleStore(store)
    await expect(provider.hostedSessionIdForLocalSession(LOCAL_IDS.session)).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    })
    const state = await store.load()
    expect(state.hostedMappings[aliceLegacy]).toBeDefined()
    expect(Object.keys(state.hostedMappings)).toEqual([aliceLegacy])
  })

  it('leaves a legacy record whose hosted Session is gone for its rightful account', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
    await seedLogin(directory)
    await seedLegacyMapping(directory)
    const aliceLegacy = await legacyScope(directory)
    // A 404 is a definitive "not this login's box": the record stays put and
    // the read simply sees no mapping, rather than deleting evidence.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith(`/sessions/${HOSTED_SESSION}`))
          return errorResponse('NOT_FOUND', 404)
        return jsonResponse({ data: [], nextCursor: null })
      }),
    )
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    const provider = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    provider.bindLifecycleStore(store)
    await expect(
      provider.hostedSessionIdForLocalSession(LOCAL_IDS.session),
    ).resolves.toBeUndefined()
    const state = await store.load()
    expect(state.hostedMappings[aliceLegacy]).toBeDefined()
  })

  it('keeps a stable-scope record when a legacy record shares its local id', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
    await seedLogin(directory)
    await seedLegacyMapping(directory)
    // A newer record already in the stable scope wins; the legacy copy is not
    // allowed to overwrite it, and the bucket is left for its owner.
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    const stable = await stableScope(directory)
    const sandboxId = SandboxIdSchema.parse(LOCAL_IDS.sandbox)
    await store.update((state) => {
      state.hostedMappings[stable] = {
        [sandboxId]: {
          ...(mappingRecord(state)[sandboxId] as Record<string, unknown>),
          hostedSessionId: 'sess_newer_1',
        },
      } as never
      return state
    })
    stubApi({ sessions: { [HOSTED_SESSION]: [SUBJECT] } })
    const provider = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    provider.bindLifecycleStore(store)
    await expect(provider.hostedSessionIdForLocalSession(LOCAL_IDS.session)).resolves.toBe(
      'sess_newer_1',
    )
  })

  it('does not import or delete a replacement written while the ownership read was in flight', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
    await seedLogin(directory)
    await seedLegacyMapping(directory)
    const aliceLegacy = await legacyScope(directory)
    const stable = await stableScope(directory)
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    const sandboxId = SandboxIdSchema.parse(LOCAL_IDS.sandbox)
    // Hold the ownership response open, then replace the same-keyed record
    // with a newer generation before releasing it. The migration verified the
    // old snapshot; it must not import that snapshot or delete the replacement.
    const held = deferred<void>()
    const released = deferred<void>()
    stubApi({
      respond: async () => {
        held.resolve()
        await released.promise
        return jsonResponse(hostedSessionFixture())
      },
    })
    const provider = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    provider.bindLifecycleStore(store)
    const lookup = provider.hostedSessionIdForLocalSession(LOCAL_IDS.session)
    await held.promise
    await store.update((state) => {
      const bucket = state.hostedMappings[aliceLegacy]
      if (bucket === undefined) throw new Error('the legacy bucket is missing')
      bucket[sandboxId] = {
        ...bucket[sandboxId],
        hostedSandboxId: 'sbx_replacement',
        hostedSessionId: 'sess_replacement',
        updatedAt: new Date(Date.now() + 60_000).toISOString(),
      } as never
      return state
    })
    released.resolve()
    await lookup
    const state = await store.load()
    // The replacement is still in the legacy bucket, untouched.
    expect(state.hostedMappings[aliceLegacy]?.[sandboxId]?.hostedSessionId).toBe('sess_replacement')
    // The stale snapshot was not imported into the stable scope.
    expect(state.hostedMappings[stable]?.[sandboxId]).toBeUndefined()
  })

  it('refuses a session response that names a different id', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
    await seedLogin(directory)
    await seedLegacyMapping(directory)
    const aliceLegacy = await legacyScope(directory)
    // A schema-valid 200 for another Session with the same project and primary
    // sandbox proves nothing about the requested record.
    stubApi({
      respond: async () => jsonResponse(hostedSessionFixture({ id: 'sess_somebody_else' })),
    })
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    const provider = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    provider.bindLifecycleStore(store)
    await expect(
      provider.hostedSessionIdForLocalSession(LOCAL_IDS.session),
    ).resolves.toBeUndefined()
    const state = await store.load()
    expect(state.hostedMappings[aliceLegacy]).toBeDefined()
  })

  it('aborts when the account switches during the final ownership read', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
    await seedLogin(directory, { subject: 'user-alice', token: DEFAULT_TOKEN })
    await seedLegacyMapping(directory)
    const aliceLegacy = await legacyScope(directory)
    const aliceStable = await stableScope(directory)
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    // Hold Alice's ownership response open, switch the real metadata and
    // credential stores to Bob, then release it. The migration must not write
    // or return Alice's mapping under either account.
    const held = deferred<void>()
    const released = deferred<void>()
    stubApi({
      respond: async () => {
        held.resolve()
        await released.promise
        return jsonResponse(hostedSessionFixture())
      },
    })
    const provider = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    provider.bindLifecycleStore(store)
    const lookup = provider.hostedSessionIdForLocalSession(LOCAL_IDS.session)
    await held.promise
    await seedLogin(directory, { subject: 'user-bob', token: 'b'.repeat(48) })
    const bobStable = await stableScope(directory)
    released.resolve()
    await expect(lookup).rejects.toMatchObject({ code: 'AUTH_FORBIDDEN' })
    const state = await store.load()
    // Nothing was written for either account, and Alice's legacy bucket stays.
    expect(state.hostedMappings[aliceStable]).toBeUndefined()
    expect(state.hostedMappings[bobStable]).toBeUndefined()
    expect(state.hostedMappings[aliceLegacy]).toBeDefined()
  })

  it('aborts when the account switches while the commit waits for the lifecycle lock', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const root = directory
    const environment = environmentFor(root)
    await seedLogin(root, { subject: 'user-alice', token: DEFAULT_TOKEN })
    await seedLegacyMapping(root)
    const aliceLegacy = await legacyScope(root)
    const aliceStable = await stableScope(root)
    const store = new LifecycleStore(root, ProjectIdSchema.parse(LOCAL_IDS.project))
    // Hold the ownership response so the migration's initial state load has
    // finished before the test takes the real lifecycle lock; the commit then
    // blocks inside LifecycleStore.updateGuarded, after the ownership read.
    const held = deferred<void>()
    const released = deferred<void>()
    stubApi({
      respond: async () => {
        held.resolve()
        await released.promise
        return jsonResponse(hostedSessionFixture())
      },
    })
    const lockPath = join(root, 'lifecycle', `${LOCAL_IDS.project}.json.lock`)
    const lock = new ExclusiveFileLock({
      createCancelledError: () => new Error('cancelled'),
      createTimeoutError: () => new Error('timeout'),
    })
    const releaseLock = deferred<void>()
    const commitEntered = deferred<void>()
    const originalGuarded = store.updateGuarded.bind(store)
    vi.spyOn(store, 'updateGuarded').mockImplementation((guard, mutate, signal) => {
      commitEntered.resolve()
      return originalGuarded(guard, mutate, signal)
    })
    const provider = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: root,
    })
    provider.bindLifecycleStore(store)
    const lookup = provider.hostedSessionIdForLocalSession(LOCAL_IDS.session)
    // The migration has loaded state and is now awaiting the held response.
    await held.promise
    // Take the real lock, then let the ownership read finish so the commit
    // reaches the lock wait this test owns.
    const holder = lock.withLock(lockPath, undefined, async () => {
      await releaseLock.promise
    })
    released.resolve()
    await commitEntered.promise
    // Switch to Bob while the commit is blocked on the lock, then release it.
    // The guard runs only after the lock is acquired, so it must see Bob.
    await seedLogin(root, { subject: 'user-bob', token: 'b'.repeat(48) })
    const bobStable = await stableScope(root)
    releaseLock.resolve()
    await holder
    await expect(lookup).rejects.toMatchObject({ code: 'AUTH_FORBIDDEN' })
    const state = await store.load()
    // The guard ran under the lock and saw Bob: nothing was imported for
    // either account and Alice's legacy bucket was not deleted.
    expect(state.hostedMappings[aliceStable]).toBeUndefined()
    expect(state.hostedMappings[bobStable]).toBeUndefined()
    expect(state.hostedMappings[aliceLegacy]).toBeDefined()
  })

  it('refuses to return a migrated mapping after the account switches post-commit', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const root = directory
    const environment = environmentFor(root)
    await seedLogin(root, { subject: 'user-alice', token: DEFAULT_TOKEN })
    await seedLegacyMapping(root)
    const aliceStable = await stableScope(root)
    // The migration itself succeeds; the switch happens after the commit is
    // visible but before the records are returned, so the lookup must not
    // answer with Alice's mapping under Bob's login.
    const store = new LifecycleStore(root, ProjectIdSchema.parse(LOCAL_IDS.project))
    const originalLoad = store.load.bind(store)
    let switched = false
    vi.spyOn(store, 'load').mockImplementation(async () => {
      const state = await originalLoad()
      // Switch only once the commit is on disk: the load that observes the
      // migrated stable scope is the one whose await the return path guards.
      if (!switched && state.hostedMappings[aliceStable] !== undefined) {
        switched = true
        await seedLogin(root, { subject: 'user-bob', token: 'b'.repeat(48) })
      }
      return state
    })
    stubApi()
    const provider = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: root,
    })
    provider.bindLifecycleStore(store)
    await expect(provider.hostedSessionIdForLocalSession(LOCAL_IDS.session)).rejects.toMatchObject({
      code: 'AUTH_FORBIDDEN',
    })
    const state = await originalLoad()
    // The commit happened (Alice's box migrated), but the lookup refused.
    expect(state.hostedMappings[aliceStable]).toBeDefined()
  })
})
