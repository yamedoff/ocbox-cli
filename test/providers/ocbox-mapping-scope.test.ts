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
  jsonResponse,
  operationContext,
  testSpec,
} from '../providers/doubles.js'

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

async function seedLogin(
  root: string,
  options: { readonly subject?: string | null } = {},
): Promise<void> {
  const environment = environmentFor(root)
  const endpoints = protocolEndpointsFromIssuer(ISSUER)
  const identity = defaultCredentialKey()
  const now = Date.now()
  const credential = credentialFromTokenPair(
    { ...tokenPair('a'), scope: endpoints.scopes.join(' ') },
    now,
  )
  await createCredentialStore(environment).set(identity, credential)
  const subject = options.subject === undefined ? 'user-alice' : options.subject
  const metadata = AuthMetadataSchema.parse({
    clientId: endpoints.clientId,
    expiresAt: new Date(now + 3_600_000).toISOString(),
    identity,
    issuer: endpoints.issuer,
    schemaVersion: 1,
    scopes: [...endpoints.scopes],
    ...(subject === null ? {} : { subject }),
    updatedAt: new Date(now).toISOString(),
  })
  await new AuthMetadataStore(join(root, 'auth.json')).save(metadata)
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
  const { createHash } = await import('node:crypto')
  const metadata = await new AuthMetadataStore(join(root, 'auth.json')).load()
  if (metadata === null) throw new Error('the seeded login metadata is missing')
  if (metadata.subject === undefined) throw new Error('the seeded login has no subject')
  const scope = createHash('sha256')
    .update(JSON.stringify([ISSUER, metadata.identity, metadata.subject, HOSTED_PROJECT]))
    .digest('hex')
  const store = new LifecycleStore(root, ProjectIdSchema.parse(LOCAL_IDS.project))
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
      calls.push(new URL(String(input)).pathname)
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
    await expect(provider.hostedSessionIdForLocalSession(LOCAL_IDS.session)).resolves.toBe(
      HOSTED_SESSION,
    )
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
    await new AuthMetadataStore(join(directory, 'auth.json')).clear()
    await expect(
      provider.list(operationContext() as never, { projectId: null, sessionId: null }),
    ).rejects.toMatchObject({ code: 'AUTH_FORBIDDEN' })
    expect(calls).toHaveLength(1)
  })

  it('isolates two accounts that share the fixed production credential identity', async () => {
    if (directory === undefined) throw new Error('missing test directory')
    const environment = environmentFor(directory)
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
    await expect(provider.hostedSessionIdForLocalSession(LOCAL_IDS.session)).rejects.toMatchObject({
      code: 'AUTH_FORBIDDEN',
    })
  })
})
