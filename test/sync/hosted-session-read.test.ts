import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { protocolEndpointsFromIssuer } from '../../src/auth/config.js'
import { AuthMetadataSchema, AuthMetadataStore } from '../../src/auth/metadata.js'
import { createCredentialStore, defaultCredentialKey } from '../../src/auth/runtime.js'
import { credentialFromTokenPair } from '../../src/auth/token-manager.js'
import { DEFAULT_PROJECT_CONFIG } from '../../src/cli/runtime.js'
import { parseProjectConfig, toSandboxSpec } from '../../src/config/index.js'
import {
  BindingIdSchema,
  ProviderSandboxIdSchema,
  SandboxIdSchema,
  SessionIdSchema,
} from '../../src/domain/ids.js'
import { UtcTimestampSchema } from '../../src/domain/timestamps.js'
import { LifecycleStore, projectIdForPath } from '../../src/lifecycle/index.js'
import { resolveSyncContext } from '../../src/sync/command.js'
import {
  HOSTED_PROJECT,
  HOSTED_SANDBOX,
  hostedSessionFixture,
  jsonResponse,
} from '../providers/doubles.js'

/** A loopback API base, the only cleartext origin the endpoints accept. */
const API_ORIGIN = 'http://127.0.0.1:9'

/**
 * A hosted sync resolves its Session from local lifecycle state, then reads
 * the hosted Session once through the source transport. Reading it through
 * `LifecycleService.status` first cost a second `GET /v1/sessions/{id}` per
 * command; these tests count the requests a real `resolveSyncContext` makes.
 */

const LOCAL_SESSION = SessionIdSchema.parse('66666666-6666-4666-8666-666666666666')
const LOCAL_SANDBOX = SandboxIdSchema.parse('55555555-5555-4555-8555-555555555555')
/** The `/v1/me` subject the cached metadata names for this fixture's account. */
const HOSTED_SUBJECT = 'user-from-login'
/** The `ses_` form `LifecycleService` accepts as a Session reference. */
const HOSTED_SESSION_ID = `ses_${'1'.repeat(30)}`
const HOSTED_CONFIG_SOURCE = DEFAULT_PROJECT_CONFIG.replace(
  'schemaVersion = 1\n',
  `schemaVersion = 1\nprojectId = "${HOSTED_PROJECT}"\n`,
).replace('name = "fake"\nruntimeClass = "container"\nregion = "local"', 'name = "ocbox"')
const HOSTED_CONFIG = parseProjectConfig(HOSTED_CONFIG_SOURCE)
const originalEnvironment = { ...process.env }
const roots: string[] = []
let root: string
let configPath: string
let stateDirectory: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ocbox-sync-session-read-'))
  roots.push(root)
  for (const [name, value] of [
    ['HOME', join(root, 'home')],
    ['XDG_CONFIG_HOME', join(root, 'config')],
    ['XDG_STATE_HOME', join(root, 'state-home')],
    ['OCBOX_API_URL', API_ORIGIN],
  ] as const) {
    process.env[name] = value
  }
  delete process.env['OCBOX_PROJECT_ID']
  configPath = join(root, 'opencloudbox.toml')
  await writeFile(configPath, HOSTED_CONFIG_SOURCE)
  stateDirectory = join(root, 'state-home', 'ocbox')
  // The lifecycle store is keyed by the working directory the config lives in.
  vi.spyOn(process, 'cwd').mockReturnValue(root)
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const name of Object.keys(process.env)) {
    if (!(name in originalEnvironment)) delete process.env[name]
  }
  Object.assign(process.env, originalEnvironment)
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

/** A logged-in fixture whose one Session maps to a running hosted box. */
async function seedHostedSession(options: { readonly stale?: boolean } = {}): Promise<void> {
  const endpoints = protocolEndpointsFromIssuer(API_ORIGIN)
  const now = Date.now()
  const credential = credentialFromTokenPair(
    {
      accessToken: 'a'.repeat(48),
      expiresIn: 3_600,
      refreshToken: 'R'.repeat(48),
      scope: endpoints.scopes.join(' '),
      tokenType: 'Bearer',
    },
    now,
  )
  await createCredentialStore(process.env).set(defaultCredentialKey(), credential)
  const updatedAt = UtcTimestampSchema.parse(new Date(now - 60_000).toISOString())
  await new AuthMetadataStore(join(stateDirectory, 'auth.json')).save(
    AuthMetadataSchema.parse({
      clientId: endpoints.clientId,
      expiresAt: credential.expiresAt,
      identity: defaultCredentialKey(),
      issuer: endpoints.issuer,
      schemaVersion: 1 as const,
      scopes: [...endpoints.scopes],
      // The cached `/v1/me` subject names the account, so the resolver picks
      // the account directory without an identity read. Without it the
      // resolver would have to reach `/v1/me`, and a run that cannot confirm
      // the account fails closed (OCB-K16) rather than touching the shared
      // root. The subject is also part of the provider's mapping scope: it is
      // the only per-user discriminator behind the fixed credential identity.
      subject: HOSTED_SUBJECT,
      updatedAt,
    }),
  )
  const spec = toSandboxSpec(HOSTED_CONFIG)
  // `createLifecycleService` keys its store by the working-directory project,
  // so the fixture must live in the same store for the command to see it.
  const localProject = projectIdForPath(root)
  const store = new LifecycleStore(stateDirectory, localProject)
  // The provider factory derives its mapping scope from the account boundary:
  // the issuer, the credential identity, the verified account subject and the
  // selected hosted project. The volatile metadata timestamps are deliberately
  // excluded, so a token refresh never moves a running box's mapping. The
  // stored metadata — not the literal passed in — is authoritative: the schema
  // reorders `identity`, and the hash is over that serialized order.
  const metadata = await new AuthMetadataStore(join(stateDirectory, 'auth.json')).load()
  const scope = createHash('sha256')
    .update(
      JSON.stringify([endpoints.issuer, metadata?.identity, metadata?.subject, HOSTED_PROJECT]),
    )
    .digest('hex')
  await store.update((current) => ({
    ...current,
    activeSessionId: LOCAL_SESSION,
    hostedMappings: {
      [scope]: {
        [LOCAL_SANDBOX]: {
          createdAt: updatedAt,
          deleted: false,
          hostedSandboxId: HOSTED_SANDBOX,
          hostedSessionId: HOSTED_SESSION_ID,
          localId: LOCAL_SANDBOX,
          localProjectId: localProject,
          localSessionId: LOCAL_SESSION,
          spec,
          stale: options.stale ?? false,
          updatedAt,
        },
      },
    },
    sessions: {
      [LOCAL_SESSION]: {
        bindings: [
          {
            boundAt: updatedAt,
            id: BindingIdSchema.parse('77777777-7777-4777-8777-777777777777'),
            ordinal: 0,
            releasedAt: null,
            role: 'primary',
            sandboxId: LOCAL_SANDBOX,
            sessionId: LOCAL_SESSION,
          },
        ],
        createdAt: updatedAt,
        currentOperationId: null,
        id: LOCAL_SESSION,
        projectId: localProject,
        providerVerifiedAt: updatedAt,
        sandboxDeletionVerifiedAt: null,
        state: 'active',
        updatedAt,
      },
    },
    sandboxes: {
      [LOCAL_SANDBOX]: {
        createdAt: updatedAt,
        id: LOCAL_SANDBOX,
        lifecycle: {
          desiredState: 'running',
          lifecycleTimestamps: {
            creationStartedAt: updatedAt,
            deletionStartedAt: null,
            deletedAt: null,
            errorAt: null,
            lastTransitionAt: updatedAt,
            pauseStartedAt: null,
            pausedAt: null,
            runningAt: updatedAt,
            stopStartedAt: null,
            stoppedAt: null,
          },
          normalizedState: 'running',
          observedAt: updatedAt,
          rawState: 'running',
          reason: null,
        },
        projectId: localProject,
        provider: 'ocbox',
        providerSandboxId: ProviderSandboxIdSchema.parse(HOSTED_SANDBOX),
        specification: { effective: spec, effectiveObservedAt: updatedAt, requested: spec },
        updatedAt,
      },
    },
    operations: {},
  }))
}

function flags(session?: string): {
  config: string
  session?: string
  'state-dir': string
} {
  return {
    config: configPath,
    'state-dir': stateDirectory,
    ...(session === undefined ? {} : { session }),
  }
}

/** Counts every request the real command path makes through global fetch. */
function countRequests(paths: string[]): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname
    paths.push(path)
    if (path === `/v1/sessions/${HOSTED_SESSION_ID}`)
      return jsonResponse(hostedSessionFixture({ id: HOSTED_SESSION_ID }))
    return jsonResponse({})
  })
}

const sessionReads = (paths: readonly string[]): number =>
  paths.filter((path) => path === `/v1/sessions/${HOSTED_SESSION_ID}`).length

describe('hosted sync Session reads', () => {
  it('reads the hosted Session once for the selected Session', async () => {
    await seedHostedSession()
    const paths: string[] = []
    countRequests(paths)

    const context = await resolveSyncContext(flags())

    expect(sessionReads(paths)).toBe(1)
    expect(context.sessionId).toBe(LOCAL_SESSION)
    expect(context.providerName).toBe('ocbox')
    expect(context.casTransport).toBeDefined()
  })

  it('reads the hosted Session once for an explicit ses_ reference', async () => {
    await seedHostedSession()
    const paths: string[] = []
    countRequests(paths)

    const context = await resolveSyncContext(flags(HOSTED_SESSION_ID))

    expect(sessionReads(paths)).toBe(1)
    expect(context.sessionId).toBe(LOCAL_SESSION)
  })

  it('keeps the stale-mapping refusal before the transport is built', async () => {
    await seedHostedSession({ stale: true })
    const paths: string[] = []
    countRequests(paths)

    await expect(resolveSyncContext(flags())).rejects.toMatchObject({
      code: 'SANDBOX_NOT_FOUND',
      providerCode: 'HOSTED_MAPPING_STALE',
    })
    expect(sessionReads(paths)).toBe(0)
  })

  it('keeps the no-selection error when nothing is selected', async () => {
    await seedHostedSession()
    await new LifecycleStore(stateDirectory, projectIdForPath(root)).update((state) => ({
      ...state,
      activeSessionId: null,
    }))
    const paths: string[] = []
    countRequests(paths)

    await expect(resolveSyncContext(flags())).rejects.toMatchObject({
      code: 'ENVIRONMENT_NOT_FOUND',
    })
    // The account-directory resolution may read `/v1/me` first; no Session
    // is read for a command that cannot name one.
    expect(sessionReads(paths)).toBe(0)
  })
})
