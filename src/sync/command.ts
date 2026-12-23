import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import {
  createLifecycleService,
  loadProjectConfig,
  type RuntimeFlags,
  resolveAccountStateDirectory,
  resolveStateDirectory,
} from '../cli/runtime.js'
import { RequestIdSchema } from '../domain/ids.js'
import { OcboxError } from '../errors/index.js'
import type { CommandSyncPlan } from '../execution/index.js'
import { type LifecycleService, LifecycleStore, type SessionView } from '../lifecycle/index.js'
import { createOcboxProvider } from '../providers/ocbox/factory.js'
import { type IgnoreRule, InvalidIgnoreRuleError } from './exclusions.js'
import { cliRules, type LoadedIgnoreRules, loadIgnoreRuleGroups } from './ignore-rules.js'
import { planCommandFiles } from './cas-push.js'
import { runSyncApply, type SyncContext } from './service.js'

export interface SyncCommandFlags extends RuntimeFlags {
  readonly session?: string | undefined
  readonly 'local-dir'?: string | undefined
  readonly 'remote-dir'?: string | undefined
  readonly exclude?: readonly string[] | undefined
  readonly include?: readonly string[] | undefined
}

/**
 * The local Session view a hosted sync acts on, resolved without the hosted
 * Session read `LifecycleService.status` performs. `status` validates through
 * `provider.get`, and `sourceCasTransport` below reads the same hosted
 * Session again for its own validation, so taking the view from `status`
 * made every hosted sync read one Session twice. Everything the sync context
 * needs — the local Session and project ids and the primary Sandbox id — is
 * local lifecycle state; the host's current state is still checked, once, by
 * the transport's own read.
 */
async function hostedSyncView(
  service: LifecycleService,
  sessionRef: string | undefined,
): Promise<SessionView> {
  if (sessionRef === undefined) {
    const selected = (await service.list(true)).find((view) => view.selected)
    // No selected Session: let `status` raise its own actionable error.
    return selected ?? (await service.status(undefined))
  }
  const sessionId = await service.resolveSessionForExecution(sessionRef)
  const view = (await service.list(true)).find((candidate) => candidate.session.id === sessionId)
  // A Session that vanished between resolution and the listing: let `status`
  // raise its own not-found error.
  return view ?? (await service.status(sessionRef))
}

/**
 * Resolves the selected Session through lifecycle status. Hosted uploads use
 * the bound provider's persisted mapping; the offline fake workspace defaults
 * under the state directory.
 */
export async function resolveSyncContext(
  flags: SyncCommandFlags,
  signal?: AbortSignal,
): Promise<SyncContext> {
  return (await resolveSyncTarget(flags, signal)).connect()
}

/**
 * Plans the sync half of `ocbox exec --sync` from local state alone, so a small edit costs no
 * request of its own (OCB-S32). The push connects only when it is needed.
 */
export async function planCommandSync(flags: SyncCommandFlags): Promise<CommandSyncPlan> {
  const target = await resolveSyncTarget(flags)
  const plan =
    target.scope === undefined
      ? { action: 'push' as const, files: [], sent: async () => undefined }
      : await planCommandFiles(target.context, target.scope)
  return {
    ...plan,
    push: async () => {
      await runSyncApply(await target.connect(), 'push', {
        cliRules: [],
        delete: false,
        yes: false,
        interactive: false,
        confirm: async () => false,
      })
    },
  }
}

async function resolveSyncTarget(
  flags: SyncCommandFlags,
  signal?: AbortSignal,
): Promise<{
  readonly context: SyncContext
  /** Names the hosted Session's local sync state; absent for the offline provider. */
  readonly scope?: string
  connect(): Promise<SyncContext>
}> {
  const config = await loadProjectConfig(flags)
  const stateDirectory = resolveStateDirectory(flags)
  const lifecycleStateDirectory = await resolveAccountStateDirectory(
    flags,
    stateDirectory,
    config.provider.name === 'ocbox',
    signal,
  )
  const lifecycle = await createLifecycleService(flags, signal, lifecycleStateDirectory)
  const view =
    config.provider.name === 'ocbox'
      ? await hostedSyncView(lifecycle, flags.session)
      : await lifecycle.status(flags.session)
  const sessionId = view.session.id
  const projectId = view.session.projectId
  const localRoot = resolve(process.cwd(), flags['local-dir'] ?? '.')
  const configuredRemote = flags['remote-dir'] ?? process.env['OCBOX_SYNC_REMOTE_DIR']
  const remoteRoot =
    configuredRemote !== undefined && configuredRemote.length > 0
      ? resolve(process.cwd(), configuredRemote)
      : join(stateDirectory, 'sync', projectId, sessionId, 'remote')
  const context: SyncContext = {
    signal,
    providerName: config.provider.name,
    projectId,
    sessionId,
    stateDirectory,
    localRoot,
    remoteRoot,
  }
  if (config.provider.name === 'ocbox') {
    if (configuredRemote)
      throw new OcboxError({
        code: 'CAPABILITY_UNSUPPORTED',
        message:
          '--remote-dir is available only for the fake provider; hosted source uses the project workspace',
        requestId: RequestIdSchema.parse(randomUUID()),
      })
    if (view.sandbox === null)
      throw new OcboxError({
        code: 'INVALID_STATE',
        message: 'Source upload requires a running hosted sandbox; run ocbox start',
        requestId: RequestIdSchema.parse(randomUUID()),
      })
    const provider = createOcboxProvider({
      stateDirectory,
      apiUrl: flags['api-url'],
      projectId: flags.project ?? process.env['OCBOX_PROJECT_ID'] ?? config.projectId,
    })
    provider.bindLifecycleStore(new LifecycleStore(lifecycleStateDirectory, projectId))
    const sandboxId = view.sandbox.id
    return {
      context,
      scope: await provider.sourceCasScope(sandboxId),
      connect: async () => {
        const transport = await provider.sourceCasTransport(sandboxId, signal)
        return { ...context, casTransport: transport, casReadTransport: transport }
      },
    }
  }
  return { context, connect: async () => context }
}

export function syncCliRules(flags: SyncCommandFlags): readonly IgnoreRule[] {
  try {
    return cliRules(flags.exclude ?? [], flags.include ?? [])
  } catch (error) {
    if (error instanceof InvalidIgnoreRuleError) {
      throw new OcboxError({
        code: 'CONFIG_INVALID',
        message: 'An ignore pattern is invalid; use a relative, POSIX-style pattern',
        requestId: RequestIdSchema.parse(randomUUID()),
        details: { line: error.line },
      })
    }
    throw error
  }
}

export function isInteractive(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true
}

/**
 * Structured output modes are noninteractive by contract: they must never
 * prompt on stdout, and destructive mutations require an explicit `--yes`.
 */
export function isInteractiveForFlags(flags: SyncCommandFlags): boolean {
  return isInteractive() && flags.json !== true && flags.jsonl !== true
}

/** Interactive destructive acknowledgement; `--yes` is handled before this. */
export async function confirmSyncDeletion(): Promise<boolean> {
  if (!isInteractive()) return false
  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = await prompt.question('Apply destructive sync deletions? [y/N] ')
    return answer.trim().toLowerCase() === 'y'
  } finally {
    prompt.close()
  }
}

/**
 * The source-side rules the one-call push applies to the listed paths: the
 * built-in exclusions plus `.gitignore` and `.opencloudboxignore`, exactly as
 * the workspace push loads them. The one-call push takes no `--exclude` or
 * `--include` of its own, so only the files on disk contribute user rules.
 */
export async function loadPushFileRules(root: string): Promise<LoadedIgnoreRules> {
  try {
    return await loadIgnoreRuleGroups(root, [])
  } catch (error) {
    if (error instanceof InvalidIgnoreRuleError) {
      throw new OcboxError({
        code: 'CONFIG_INVALID',
        message: 'A source ignore file contains an invalid rule',
        requestId: RequestIdSchema.parse(randomUUID()),
        details: { line: error.line },
      })
    }
    throw new OcboxError({
      code: 'CONFIG_INVALID',
      message: 'Source ignore files could not be read',
      requestId: RequestIdSchema.parse(randomUUID()),
    })
  }
}

/**
 * The notice the one-call push shows before it replaces the box tree, and the
 * confirmation that gates it.
 *
 * The server applies the listed files as the whole project tree, so a file an
 * earlier push wrote and this list omits is removed from the box. The user
 * sees that before the push and confirms it: `--yes` acknowledges it, a
 * terminal answers the prompt, and anywhere else the command refuses and names
 * the flag. The refusal never sends anything.
 */
export async function confirmPushFilesReplacesTree(
  flags: {
    readonly yes?: boolean | undefined
    readonly json?: boolean | undefined
    readonly jsonl?: boolean | undefined
  },
  fileCount: number,
  confirm: () => Promise<boolean> = confirmReplaceBoxTree,
): Promise<void> {
  // The notice is human guidance on stderr, so the structured envelope on
  // stdout stays the single machine-readable answer. --yes acknowledges this
  // replacement; it does not hide what the non-interactive command will do.
  if (flags.json !== true && flags.jsonl !== true) {
    process.stderr.write(
      `Warning: Source push replaces the box tree for --files: it sends ${String(fileCount)} file(s), and remote files omitted from this list are removed from the box.\n`,
    )
  }
  if (flags.yes === true) return
  if (!isInteractiveForFlags(flags)) {
    throw new OcboxError({
      code: 'INVALID_STATE',
      message:
        'Source push replaces the box tree, so it needs confirmation; rerun with --yes to acknowledge',
      requestId: RequestIdSchema.parse(randomUUID()),
      details: { nextStep: 'ocbox sync push --files <path> --yes' },
    })
  }
  if (!(await confirm())) {
    throw new OcboxError({
      code: 'INVALID_STATE',
      message: 'Source push was not confirmed; nothing was sent',
      requestId: RequestIdSchema.parse(randomUUID()),
    })
  }
}

/** Interactive acknowledgement that the listed files replace the box tree. */
export async function confirmReplaceBoxTree(): Promise<boolean> {
  if (!isInteractive()) return false
  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = await prompt.question('Replace the box tree with the listed files? [y/N] ')
    return answer.trim().toLowerCase() === 'y'
  } finally {
    prompt.close()
  }
}
