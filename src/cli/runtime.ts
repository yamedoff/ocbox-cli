import { createHash } from 'node:crypto'
import { open, readFile, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { Flags } from '@oclif/core'
import { parse, stringify } from 'smol-toml'
import { LoginRequiredError, newRequestId, SAVED_LOGIN_REFUSED_MESSAGE } from '../auth/errors.js'
import { readHostedIdentity } from '../auth/identity.js'
import { AuthMetadataStore } from '../auth/metadata.js'
import { createCredentialStore } from '../auth/runtime.js'
import {
  type ProjectConfig,
  parseProjectConfig,
  resolveConfigurationValue,
} from '../config/index.js'
import { OcboxError } from '../errors/index.js'
import { NOT_LOGGED_IN_MESSAGE } from '../errors/messages.js'
import {
  AccountStateClaimError,
  claimSharedLifecycleState,
  UnconfirmedAccountError,
} from '../lifecycle/account-claim.js'
import { LifecycleService, LifecycleStore, projectIdForPath } from '../lifecycle/index.js'
import {
  createMetadataClient,
  ProjectPageSchema,
  ProjectSchema,
  runMetadataAction,
} from '../metadata/client.js'
import { type OutputMode, OutputWriter } from '../output/index.js'
import { resolveCurrentPlatformPaths } from '../platform/index.js'
import { FakeSandboxProvider } from '../providers/fake/index.js'
import { ProviderRegistry } from '../providers/index.js'
import { DEFAULT_API_URL } from '../providers/ocbox/defaults.js'
import { createOcboxProvider } from '../providers/ocbox/factory.js'
import {
  requestedSpecFromConfig,
  requestedSpecFromFlags,
} from '../providers/ocbox/requested-spec.js'
import { createWarmSessionCache, warmSessionsEnabled } from '../warm/client.js'
import { toConfigError } from './config-error.js'
import { trace } from './trace.js'

export const DEFAULT_PROJECT_CONFIG = `schemaVersion = 1

[provider]
name = "fake"
runtimeClass = "container"
region = "local"

[sandbox]
operatingSystem = "linux"
architecture = "x86_64"
environmentName = "development"
image = { kind = "template", reference = "fake-node-24" }

[sandbox.resources]
cpuMillicores = 1000
memoryBytes = 2147483648
diskBytes = 10737418240

[network]
egress = "open"
allowedHosts = []
directInbound = "blocked"
previews = "authenticated_only"

# This CLI sends no telemetry. The only background work it can start is an
# optional local warm-session daemon; set background = false to start none.
# DO_NOT_TRACK=1 or OCBOX_TELEMETRY=0 in the environment turns it off too, and
# a variable that says "on" wins over this table.
[privacy]
# background = true

# A hosted box stops after 15 minutes with no command running; the service
# sets that. Without a maximum runtime a box lives as long as its size allows
# (\`ocbox sizes\`). Set one to ask for a shorter lifetime; it is sent when the
# box is created, \`--lifetime\` overrides it, and it must not exceed the size
# maximum.
[lifecycle]
# maximumRuntimeMilliseconds = 3600000

[source]
kind = "none"

[env]
`

export interface RuntimeFlags {
  readonly 'api-url'?: string | undefined
  readonly project?: string | undefined
  readonly provider?: string | undefined
  readonly cpu?: number | undefined
  readonly memory?: number | undefined
  readonly image?: string | undefined
  readonly region?: string | undefined
  readonly runtime?: string | undefined
  readonly size?: string | undefined
  readonly lifetime?: number | undefined
  readonly config?: string | undefined
  readonly json?: boolean | undefined
  readonly jsonl?: boolean | undefined
  readonly 'no-color'?: boolean | undefined
  readonly 'state-dir'?: string | undefined
}

export const hostedRuntimeFlags = {
  'api-url': Flags.string({ description: 'Hosted API base URL (overrides OCBOX_API_URL)' }),
  project: Flags.string({
    description: 'Hosted project ID (overrides OCBOX_PROJECT_ID and workspace)',
  }),
  cpu: Flags.integer({ min: 1, description: 'Requested CPU cores' }),
  memory: Flags.integer({ min: 1, description: 'Requested memory in bytes' }),
  image: Flags.string({ description: 'Requested hosted image reference' }),
  region: Flags.string({ description: 'Requested hosted region' }),
  runtime: Flags.string({ description: 'Requested hosted runtime' }),
  size: Flags.string({
    description: 'Box size id from `ocbox sizes`; omit for the default size of your plan',
  }),
  lifetime: Flags.integer({
    min: 1,
    description: 'Box lifetime in seconds; at most the size maximum shown by `ocbox sizes`',
  }),
}

export interface CliIo {
  readonly stdout: NodeJS.WriteStream
  readonly stderr: NodeJS.WriteStream
}

export function outputMode(flags: RuntimeFlags): OutputMode {
  if (flags.json === true && flags.jsonl === true) {
    throw new TypeError('--json and --jsonl cannot be used together')
  }
  return flags.json === true ? 'json' : flags.jsonl === true ? 'jsonl' : 'human'
}

export function createOutputWriter(flags: RuntimeFlags, io: CliIo): OutputWriter {
  return new OutputWriter({
    mode: outputMode(flags),
    stdout: io.stdout,
    stderr: io.stderr,
    ...(flags['no-color'] === undefined ? {} : { noColor: flags['no-color'] }),
  })
}

export function resolveConfigPath(flags: RuntimeFlags, cwd = process.cwd()): string {
  return resolve(cwd, flags.config ?? 'opencloudbox.toml')
}

export function resolveStateDirectory(
  flags: RuntimeFlags,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  // CLI flag > environment > platform default, resolved through the single
  // documented precedence helper so runtime and config resolution cannot drift.
  // The project file has no state-directory field, so that layer is absent.
  const resolved = resolveConfigurationValue({
    flag: flags['state-dir'],
    // Environment is an index signature; bracket access is required by TypeScript.
    // biome-ignore lint/complexity/useLiteralKeys: see explanation above
    environment: environment['OCBOX_STATE_DIR'],
    defaultValue: resolveCurrentPlatformPaths(environment).stateDirectory,
    parseEnvironment: (value) => value,
    environmentName: 'OCBOX_STATE_DIR',
  })
  return resolve(resolved.value)
}

/**
 * Times one workspace config read and parse for the `config` phase. When
 * tracing is off it only awaits the read; it never changes the result or the
 * error.
 */
async function traceConfigRead<Result>(read: () => Promise<Result>): Promise<Result> {
  const started = trace.enabled ? performance.now() : undefined
  try {
    return await read()
  } finally {
    if (started !== undefined) {
      trace.phase('config', { durationMs: performance.now() - started })
    }
  }
}

export async function loadProjectConfig(flags: RuntimeFlags): Promise<ProjectConfig> {
  try {
    return await traceConfigRead(async () =>
      parseProjectConfig(await readFile(resolveConfigPath(flags), 'utf8')),
    )
  } catch (error) {
    // A missing file and a file that fails validation share the same typed
    // boundary, whether the first or a later requested-spec read encounters it.
    throw toConfigError(error)
  }
}

/**
 * Reads and validates the workspace file for a command that also needs the
 * raw text (`requestedSpecFromConfig` re-reads it for the fields the schema
 * fills in). A file that changed between the two reads still leaves the same
 * typed error.
 */
async function loadRequestedSpec(flags: RuntimeFlags) {
  try {
    return await traceConfigRead(async () =>
      requestedSpecFromConfig(await readFile(resolveConfigPath(flags), 'utf8')),
    )
  } catch (error) {
    throw toConfigError(error)
  }
}

export function createRegistry(
  stateDirectory: string,
  signal?: AbortSignal,
  environment: NodeJS.ProcessEnv = process.env,
  hostedOptions: Omit<
    Parameters<typeof createOcboxProvider>[0],
    'stateDirectory' | 'environment'
  > = {},
): ProviderRegistry {
  return new ProviderRegistry()
    .register(
      'fake',
      () => new FakeSandboxProvider(stateDirectory, signal === undefined ? {} : { signal }),
    )
    .register('ocbox', () => createOcboxProvider({ environment, stateDirectory, ...hostedOptions }))
}

function accountKey(subject: string): string {
  return createHash('sha256').update(subject).digest('hex').slice(0, 32)
}

function accountDirectory(stateDirectory: string, subject: string): string {
  return join(stateDirectory, 'accounts', accountKey(subject))
}

/**
 * Local session state is per account, keyed by the token's subject. The auth
 * metadata and credential stay at the shared state root so login is unchanged.
 *
 * Before the identity read worked, every hosted command failed it and fell
 * back to the shared root, so real users' sessions live in
 * `<state>/lifecycle/<projectId>.json`. The first account that resolves after
 * the fix claims that shared state once; see `claimSharedLifecycleState` for
 * every entry that moves and every entry that stays shared.
 *
 * Once an account is known, the resolved directory is the only one a command
 * may read or write. A claim that cannot complete therefore fails closed with
 * {@link AccountStateClaimError} instead of redirecting to the shared root: a
 * run that wrote there would strand the new box list outside every account
 * directory (the account's `lifecycle/` exists, so no later claim would move
 * it), and a partial claim can leave the shared root without the sessions.
 *
 * When the subject is unknown (no cached subject and `/v1/me` unreachable), the
 * run fails closed with {@link UnconfirmedAccountError} and never falls back to
 * the shared root, with or without a claim marker. Returning the shared root on
 * a first-ever login would let an offline command write a box record there
 * before any account has claimed the folder, and the next account to sign in
 * would then claim the folder whole and inherit that record. Refusing the run
 * is the one rule that closes that window for reads and writes alike without
 * every command having to declare which it is; the next step names the two
 * actions that can confirm the account, a reconnect and retry or a fresh login.
 *
 * `AUTH_REQUIRED` is not an unknown subject: nobody is signed in, or the saved
 * login was presented and refused, and the refusal then names a fresh login.
 */
/**
 * Whether this workspace routes through the hosted provider, so its local
 * session state is account-scoped. A missing or unreadable project file is not
 * hosted; the command that needs the config reports that itself.
 */
export async function isHostedProject(flags: RuntimeFlags): Promise<boolean> {
  try {
    return (await loadProjectConfig(flags)).provider.name === 'ocbox'
  } catch {
    return false
  }
}

export async function resolveAccountStateDirectory(
  flags: RuntimeFlags,
  stateDirectory: string,
  hosted: boolean,
  signal?: AbortSignal,
): Promise<string> {
  if (!hosted) return stateDirectory
  const started = trace.enabled ? performance.now() : undefined
  try {
    const metadataStore = new AuthMetadataStore(join(stateDirectory, 'auth.json'))
    const metadata = await metadataStore.load(signal)
    let subject = metadata?.subject
    if (subject === undefined) {
      try {
        const identity = await readHostedIdentity(flags, process.env, signal)
        subject = identity.subject
        if (metadata !== null)
          await metadataStore.save({ ...metadata, subject }, signal).catch(() => {})
      } catch (error) {
        // A failed identity read says nothing about which account is signed
        // in. There is no directory this run could attribute to the caller: the
        // shared root may already belong to an account, and even before any
        // account resolved there a box record written to it would be inherited
        // by the next account that claims the folder. Refuse both reads and
        // writes rather than open that window. Nobody is signed in
        // (`AUTH_REQUIRED`) is not an unknown subject.
        if (error instanceof OcboxError && error.code === 'AUTH_REQUIRED') {
          // A 401 here means the stored bearer was presented and refused after
          // the transport's one refresh-and-retry: this saved login is dead
          // (expired, revoked, or its session ended), which is not the same as
          // nobody being signed in. It keeps `AUTH_REQUIRED`, and the
          // transport's compare-and-delete of the refused generation stands;
          // only the wording says what actually happened. With no saved login
          // on this machine nothing was presented, so the generic sign-in
          // guidance is already exact and passes through unchanged.
          if (metadata !== null)
            throw new LoginRequiredError(error.requestId, SAVED_LOGIN_REFUSED_MESSAGE)
          throw error
        }
        const reason = error instanceof OcboxError ? error.code : 'identity unavailable'
        trace.phase('account-state', { claim: 'unconfirmed', reason })
        throw new UnconfirmedAccountError()
      }
    }
    const directory = accountDirectory(stateDirectory, subject)
    const outcome = await claimSharedLifecycleState({
      stateDirectory,
      accountDirectory: directory,
      owner: accountKey(subject),
    })
    trace.phase('account-state', {
      claim: outcome.kind,
      ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
    })
    // A skip is the normal case (already claimed or the account has state).
    // A failure means the account directory could not be made to hold this
    // account's sessions; this run must not fall back to the shared root. The
    // outcome's reason is already in the trace line above; the error carries
    // its own fixed reasonCode.
    if (outcome.kind === 'failed') throw new AccountStateClaimError()
    return directory
  } finally {
    if (started !== undefined) {
      trace.phase('credentials', { durationMs: performance.now() - started })
    }
  }
}

export interface CreateLifecycleServiceOptions {
  /**
   * Opt this command into the optional warm-session daemon. The daemon only
   * serves the execution path; lifecycle mutations always read the API.
   */
  readonly warmSessions?: boolean | undefined
}

export async function createLifecycleService(
  flags: RuntimeFlags,
  signal?: AbortSignal,
  lifecycleStateDirectory?: string,
  options: CreateLifecycleServiceOptions = {},
): Promise<LifecycleService> {
  const config = await loadProjectConfig(flags)
  const stateDirectory = resolveStateDirectory(flags)
  const projectId = projectIdForPath(resolve(process.cwd()))
  const hostedProjectId = flags.project ?? process.env['OCBOX_PROJECT_ID'] ?? config.projectId
  const lifecycleStateRoot =
    lifecycleStateDirectory ??
    (await resolveAccountStateDirectory(
      flags,
      stateDirectory,
      config.provider.name === 'ocbox',
      signal,
    ))
  const sessionCache =
    options.warmSessions === true &&
    config.provider.name === 'ocbox' &&
    hostedProjectId !== undefined &&
    warmSessionsEnabled(process.env, config.privacy)
      ? createWarmSessionCache({
          // Environment is an index signature; bracket access is required by TypeScript.
          // biome-ignore lint/complexity/useLiteralKeys: see explanation above
          apiUrl: flags['api-url'] ?? process.env['OCBOX_API_URL'] ?? DEFAULT_API_URL,
          environment: process.env,
          projectId: hostedProjectId,
          privacy: config.privacy,
          stateDirectory,
        })
      : undefined
  const requestedSpec = await loadRequestedSpec(flags)
  return new LifecycleService({
    config,
    projectId,
    store: new LifecycleStore(lifecycleStateRoot, projectId),
    registry: createRegistry(stateDirectory, signal, process.env, {
      apiUrl: flags['api-url'],
      projectId: hostedProjectId,
      requestedSpec: {
        ...requestedSpec,
        ...requestedSpecFromFlags(flags),
      },
      ...(sessionCache === undefined ? {} : { sessionCache }),
    }),
    ...(signal === undefined ? {} : { signal }),
  })
}

/** Project onboarding outcome used to explain exactly what `init` did. */
export interface ProjectInitialization {
  readonly status: 'created' | 'validated'
  readonly provider: string
  readonly projectId?: string | undefined
  readonly projectName?: string | undefined
  readonly projectCreated?: boolean | undefined
  /** True when an existing hosted project was found by its workspace name. */
  readonly projectMatchedByName?: boolean | undefined
}

/** Creates the starter config exclusively, or validates and completes onboarding. */
export async function initializeProject(flags: RuntimeFlags): Promise<ProjectInitialization> {
  const path = resolveConfigPath(flags)
  let source: string
  let exists = true
  try {
    source = await traceConfigRead(() => readFile(path, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    exists = false
    source = DEFAULT_PROJECT_CONFIG
  }
  let existing: ProjectConfig
  try {
    existing = parseProjectConfig(source)
  } catch (error) {
    // `init` validates an existing file too; a file it did not write leaves
    // the same typed error as every other command that reads it.
    throw toConfigError(error)
  }
  if (flags.provider === undefined) {
    const metadata = await new AuthMetadataStore(
      join(resolveStateDirectory(flags), 'auth.json'),
    ).load()
    const loggedIn =
      metadata !== null && (await createCredentialStore().get(metadata.identity)) !== null
    if (!loggedIn) {
      throw new OcboxError({
        code: 'AUTH_REQUIRED',
        message: NOT_LOGGED_IN_MESSAGE,
        requestId: newRequestId(),
      })
    }
  }
  const provider = flags.provider ?? (exists ? existing.provider.name : 'ocbox')
  let projectId = flags.project ?? process.env['OCBOX_PROJECT_ID'] ?? existing.projectId
  let projectName: string | undefined
  let projectCreated = false
  let projectMatchedByName = false
  if (provider === 'ocbox' && !projectId) {
    const api = createMetadataClient(flags)
    const name = basename(process.cwd())
    let cursor: string | undefined
    const seen = new Set<string>()
    do {
      const result = await runMetadataAction(api, 'project.list', { cursor })
      const page = ProjectPageSchema.parse(result.resource)
      const match = page.data.find((project) => project.name === name)
      projectId = match?.id
      projectName = match?.name
      projectMatchedByName = match !== undefined
      cursor = page.nextCursor ?? undefined
      if (cursor && seen.has(cursor)) throw new Error('Hosted project pagination repeated a cursor')
      if (cursor) seen.add(cursor)
    } while (!projectId && cursor)
    if (!projectId) {
      const result = await runMetadataAction(api, 'project.create', { name })
      const created = ProjectSchema.parse(result.resource)
      projectId = created.id
      projectName = created.name
      projectCreated = true
    }
  }
  if (provider === 'ocbox' && projectId !== undefined && !projectCreated && !projectMatchedByName) {
    // A saved project can belong to a different signed-in account; validating
    // only the local file would report success and let `start` fail later.
    try {
      await runMetadataAction(createMetadataClient(flags), 'project.get', { projectId })
    } catch (error) {
      if (error instanceof OcboxError && error.code === 'PROJECT_NOT_FOUND') {
        throw new OcboxError({
          code: 'PROJECT_NOT_FOUND',
          message:
            'The configured hosted project is not visible to the signed-in account. ' +
            'Remove or replace projectId in opencloudbox.toml (or pass --project with a ' +
            'project this account can see), then rerun ocbox init.',
          requestId: error.requestId,
        })
      }
      throw error
    }
  }
  if (!exists && provider === 'ocbox') {
    // Omit resource/image/location overrides so the server chooses its free default.
    source = DEFAULT_PROJECT_CONFIG.replace(
      'name = "fake"\nruntimeClass = "container"\nregion = "local"',
      'name = "ocbox"',
    )
      .replace('image = { kind = "template", reference = "fake-node-24" }\n', '')
      .replace(/\[sandbox.resources\]\n[\s\S]*?\n\n/, '')
  }
  if (provider !== parseProjectConfig(source).provider.name || projectId !== existing.projectId) {
    const document = parse(source)
    ;(document['provider'] as Record<string, unknown>)['name'] = provider
    if (projectId !== undefined) document['projectId'] = projectId
    source = stringify(document)
  }
  if (
    ['cpu', 'memory', 'image', 'region', 'runtime'].some(
      (key) => flags[key as keyof RuntimeFlags] !== undefined,
    )
  ) {
    const document = parse(source)
    const providerConfig = document['provider'] as Record<string, unknown>
    const sandbox = document['sandbox'] as Record<string, unknown>
    const resources = (sandbox['resources'] ?? {}) as Record<string, unknown>
    if (flags.cpu !== undefined) resources['cpuMillicores'] = flags.cpu * 1000
    if (flags.memory !== undefined) resources['memoryBytes'] = flags.memory
    if (flags.cpu !== undefined || flags.memory !== undefined) sandbox['resources'] = resources
    if (flags.image !== undefined) sandbox['image'] = { kind: 'image', reference: flags.image }
    if (flags.region !== undefined) providerConfig['region'] = flags.region
    if (flags.runtime !== undefined) providerConfig['runtimeClass'] = flags.runtime
    source = stringify(document)
  }
  try {
    parseProjectConfig(source)
  } catch (error) {
    throw toConfigError(error)
  }
  if (exists) {
    let current: string
    try {
      current = await traceConfigRead(() => readFile(path, 'utf8'))
    } catch (error) {
      // The file `init` was validating can disappear before this comparison
      // read too; it leaves the same typed error as the first read.
      throw toConfigError(error)
    }
    if (source !== current) await writeFile(path, source, { mode: 0o600 })
    return { status: 'validated', provider }
  }
  const handle = await open(path, 'wx', 0o600)
  try {
    await handle.writeFile(source, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  if (provider !== 'ocbox') return { status: 'created', provider }
  if (projectId === undefined)
    throw new Error('Hosted project initialization did not resolve an ID')
  return {
    status: 'created',
    provider,
    projectId,
    ...(projectName === undefined ? {} : { projectName }),
    projectCreated,
    ...(projectMatchedByName ? { projectMatchedByName } : {}),
  }
}

/** Reads the workspace project ID when a config exists; absence is not an error. */
export async function loadProjectIdIfPresent(flags: RuntimeFlags): Promise<string | undefined> {
  try {
    return (
      await traceConfigRead(async () =>
        parseProjectConfig(await readFile(resolveConfigPath(flags), 'utf8')),
      )
    ).projectId
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw toConfigError(error)
  }
}
