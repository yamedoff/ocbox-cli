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
import { tokenPair } from '../auth/doubles.js'
import {
  HOSTED_PROJECT,
  HOSTED_SANDBOX,
  HOSTED_SESSION,
  LOCAL_IDS,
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

async function seedLogin(
  root: string,
  options: { readonly subject?: string | null; readonly now?: number } = {},
): Promise<{ expiresAt: string; updatedAt: string }> {
  const environment = environmentFor(root)
  const endpoints = protocolEndpointsFromIssuer(ISSUER)
  const identity = defaultCredentialKey()
  const now = options.now ?? Date.now()
  const credential = credentialFromTokenPair(
    { ...tokenPair('a'), scope: endpoints.scopes.join(' ') },
    now,
  )
  await createCredentialStore(environment).set(identity, credential)
  // `null` seeds a login that never confirmed its subject; an omitted option
  // seeds the default account.
  const subject = options.subject === undefined ? SUBJECT : options.subject
  const metadata = AuthMetadataSchema.parse({
    clientId: endpoints.clientId,
    expiresAt: credential.expiresAt,
    identity,
    issuer: endpoints.issuer,
    schemaVersion: 1,
    scopes: [...endpoints.scopes],
    ...(subject === null ? {} : { subject }),
    updatedAt: new Date(now).toISOString(),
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

function stubApi(): { calls: string[] } {
  const calls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      const url = new URL(String(input))
      calls.push(url.pathname)
      if (url.pathname.endsWith(`/sessions/${HOSTED_SESSION}`))
        return jsonResponse(hostedSessionFixture())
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
    // moves it into the stable scope, so the box is reachable and the old
    // bucket is gone.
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

  it('never merges another account or project through the legacy key', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
    // A legacy bucket written by another account (or another project) must not
    // be reachable through this login's legacy key: the key names the issuer,
    // identity, project and generation, so a different subject or project
    // computes a different key and the bucket stays isolated.
    // Distinct login generations: the legacy key hashes the timestamps, so
    // Bob's login must not reproduce Alice's key. Explicit times keep the test
    // independent of how fast the two logins run.
    const aliceAt = Date.now() - 120_000
    await seedLogin(directory, { subject: 'user-alice', now: aliceAt })
    await seedLegacyMapping(directory)
    const aliceLegacy = await legacyScope(directory)
    stubApi()
    const store = new LifecycleStore(directory, ProjectIdSchema.parse(LOCAL_IDS.project))
    await seedLogin(directory, { subject: 'user-bob', now: aliceAt + 60_000 })
    const bob = createOcboxProvider({
      apiUrl: ISSUER,
      environment,
      projectId: HOSTED_PROJECT,
      stateDirectory: directory,
    })
    bob.bindLifecycleStore(store)
    await expect(bob.hostedSessionIdForLocalSession(LOCAL_IDS.session)).resolves.toBeUndefined()
    // Bob's read did not consume Alice's legacy bucket.
    const state = await store.load()
    expect(Object.keys(state.hostedMappings)).toContain(aliceLegacy)
  })
})
