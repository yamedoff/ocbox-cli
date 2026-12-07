import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ProjectId, SessionId } from '../domain/ids.js'
import { OperationIdSchema, RequestIdSchema } from '../domain/ids.js'
import { UtcTimestampSchema } from '../domain/timestamps.js'
import {
  OcboxError,
  type OcboxErrorCode,
  type RedactedDetails,
  RedactedDetailsSchema,
} from '../errors/index.js'
import { findSensitiveMaterial } from '../security/redaction.js'
import { ExclusiveFileLock } from '../state/exclusive-file-lock.js'
import { isCliOutdatedError } from '../version/gate.js'
import { encodeSyncArchive, SyncArchiveError } from './archive.js'
import {
  createVerifiedBaseline,
  type SyncBaselineEvidence,
  type SyncSnapshotEntry,
  snapshotEntries,
  snapshotSha256,
} from './baseline.js'
import { SyncBaselineStore, SyncBaselineStoreError } from './baseline-store.js'
import {
  CAS_OWNED_MANIFEST_NAME,
  type CasFastTransport,
  type CasReadTransport,
  type CasTransport,
} from './cas-contract.js'
import { runHostedDiff, runHostedPull } from './cas-pull.js'
import {
  listConflictPaths,
  pushExcludeNextStep,
  runCasPush,
  syncConflictError,
  type SyncConflictReport,
} from './cas-push.js'
import type { CasProgress } from './cas-transfer.js'
import type { IgnoreRule } from './exclusions.js'
import { loadIgnoreRuleGroups } from './ignore-rules.js'
import {
  type BlockedSourceEntry,
  OCB_OWNED_MANIFEST_PATH,
  OCB_STATE_DIRECTORY_PATH,
  type SourceManifest,
  scanSourceManifest,
} from './manifest.js'
import type { ManifestPath, PathCollision } from './path-policy.js'
import {
  planSync,
  type SyncChange,
  type SyncConflict,
  type SyncMode,
  type SyncOperation,
  type SyncPlan,
  type SyncRename,
} from './planner.js'
import { createTransferAdapter } from './provider-adapter.js'
import { TransferError } from './transfer.js'

/** Everything the sync command needs, already resolved through T4/T5 services. */
export interface SyncContext {
  readonly casTransport?: CasTransport & Partial<CasFastTransport>
  readonly casReadTransport?: CasReadTransport
  readonly signal?: AbortSignal | undefined
  readonly providerName: string
  readonly projectId: ProjectId
  readonly sessionId: SessionId
  readonly stateDirectory: string
  readonly localRoot: string
  readonly remoteRoot: string
}

export interface SyncChangeView {
  readonly side: string
  readonly kind: string
  readonly path: string
}

export interface SyncRenameView {
  readonly side: string
  readonly fromPath: string
  readonly toPath: string
  readonly sha256: string
}

export interface SyncConflictView {
  readonly kind: string
  readonly path: string | null
  readonly relatedPaths: readonly string[]
  /** The sides whose content changed for this conflict, e.g. `local` and `remote`. */
  readonly sides: readonly string[]
}

export interface SyncOperationView {
  readonly kind: string
  readonly source: string
  readonly path: string
  readonly fromPath: string | null
}

export interface SyncBlockedView {
  readonly path: string
  readonly reason: string
}

/** Excluded secret/cache material is reported by name but never transferred. */
export interface SyncExcludedView {
  readonly side: string
  readonly path: string
  readonly reason: string
}

export interface SyncCollisionView {
  readonly canonicalPath: string
  readonly kind: string
  readonly sourcePaths: readonly string[]
}

export interface SyncPlanView {
  readonly schemaVersion: 1
  readonly mode: SyncMode
  readonly sessionId: string
  readonly firstSync: boolean
  readonly additions: readonly SyncChangeView[]
  readonly modifications: readonly SyncChangeView[]
  readonly deletions: readonly SyncChangeView[]
  readonly renames: readonly SyncRenameView[]
  readonly conflicts: readonly SyncConflictView[]
  readonly operations: readonly SyncOperationView[]
  readonly requiresDeletionApproval: boolean
  readonly blocked: readonly SyncBlockedView[]
  readonly collisions: readonly SyncCollisionView[]
  readonly excluded: readonly SyncExcludedView[]
}

/** A dependency, cache, or build folder that was present but never transferred. */
export interface SyncLeftOutView {
  readonly path: string
  readonly reason: 'build-cache' | 'dependency-cache'
}

/** What a push or pull left out, and the install step to run on the box. */
export interface SyncApplySummaryView {
  readonly leftOut: readonly SyncLeftOutView[]
  readonly installCommand: string | null
  /** `.env*` files the push left out; they never sync, so the user is told once. */
  readonly secretEnvironmentFiles?: number
}

export interface SyncApplyView extends SyncPlanView {
  readonly applied: boolean
  readonly baselineUpdated: boolean
  readonly uploadedFiles?: readonly string[]
  readonly uploadedFileBytes?: number
  readonly uploadedBytes?: number
  readonly uploadedBlobs?: number
  readonly pulledFiles?: readonly string[]
  readonly pulledBytes?: number
  readonly deletedFiles?: readonly string[]
  readonly protocolVersion?: 2
  /**
   * Set when a push applied but the box reports a different tree fingerprint
   * than the local tree: the box holds files this push did not send.
   */
  readonly boxFingerprint?: string
  readonly archiveBytes?: number
  readonly manifestId?: string
  /** Present on push/pull applies; `diff` has no apply summary. */
  readonly summary?: SyncApplySummaryView
  /** Identity of the applied operation, or null when the plan was a no-op. */
  readonly operationId: string | null
}

export interface SyncRecoverView {
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly recovered: boolean
  readonly operationId: string | null
}

/** Test/embedding seam for the per-Session serialization lock wait. */
export interface SyncLockOptions {
  readonly lockTimeoutMilliseconds?: number
}

export interface SyncApplyOptions extends SyncLockOptions {
  readonly onProgress?: ((event: CasProgress) => void) | undefined
  readonly cliRules: readonly IgnoreRule[]
  readonly delete: boolean
  readonly yes: boolean
  readonly interactive: boolean
  readonly confirm: () => Promise<boolean>
  readonly now?: () => Date
  readonly pause?: (milliseconds: number) => Promise<void>
  /** Hosted pull: keep locally changed files and report them as conflicts. */
  readonly keepLocal?: boolean
  /** Hosted pull: explicitly replace locally changed files with the box copies. */
  readonly overwriteLocal?: boolean
}

export interface SyncDiffOptions {
  readonly cliRules: readonly IgnoreRule[]
  readonly pause?: (milliseconds: number) => Promise<void>
}

export interface SyncRecoverOptions extends SyncLockOptions {}

function requestId(): ReturnType<typeof RequestIdSchema.parse> {
  return RequestIdSchema.parse(randomUUID())
}

function syncError(code: OcboxErrorCode, message: string, details?: RedactedDetails): OcboxError {
  // Details are re-validated so an unexpectedly sensitive report path can never
  // turn a typed sync failure into an unhandled schema error.
  const safe = details === undefined ? undefined : RedactedDetailsSchema.safeParse(details)
  const resolved = safe?.success === true ? safe.data : undefined
  return new OcboxError({
    code,
    message,
    requestId: requestId(),
    ...(resolved === undefined ? {} : { details: resolved }),
  })
}

function emptySourceManifest(): SourceManifest {
  return {
    schemaVersion: 1,
    entries: [],
    canonicalJsonl: new Uint8Array(),
    manifestSha256: createHash('sha256').update(new Uint8Array()).digest('hex'),
    totalBytes: 0,
    transferableFiles: 0,
    blocked: [],
    blockedOverflow: false,
    collisions: [],
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    const metadata = await lstat(path)
    return metadata.isDirectory() && !metadata.isSymbolicLink()
  } catch {
    return false
  }
}

async function scanSide(root: string, cliRuleList: readonly IgnoreRule[]): Promise<SourceManifest> {
  if (!(await isDirectory(root))) return emptySourceManifest()
  const groups = await loadIgnoreRuleGroups(root, cliRuleList)
  return scanSourceManifest(root, { ignoreRuleGroups: groups })
}

interface PlanInputs {
  readonly plan: SyncPlan
  readonly localManifest: SourceManifest
  readonly remoteManifest: SourceManifest
}

function baselineStore(context: SyncContext): SyncBaselineStore {
  return new SyncBaselineStore(
    context.stateDirectory,
    context.projectId,
    context.sessionId,
    context.localRoot,
  )
}

function baselineFailure(error: unknown): OcboxError {
  if (error instanceof SyncBaselineStoreError && error.code === 'UNSAFE_BASELINE') {
    return baselineUnsafeError()
  }
  if (error instanceof OcboxError) return error
  return syncError(
    'SYNC_INTEGRITY',
    'The stored sync baseline is unreadable; resolve it before syncing again',
  )
}

async function loadBaseline(context: SyncContext): Promise<SyncBaselineEvidence | null> {
  try {
    return await baselineStore(context).load()
  } catch (error) {
    throw baselineFailure(error)
  }
}

async function buildPlan(
  context: SyncContext,
  mode: SyncMode,
  cliRuleList: readonly IgnoreRule[],
): Promise<PlanInputs> {
  const localManifest = await scanSide(context.localRoot, cliRuleList)
  const remoteManifest = await scanSide(context.remoteRoot, cliRuleList)
  const baseline = await loadBaseline(context)
  const plan = planSync({
    mode,
    local: snapshotEntries(localManifest),
    remote: snapshotEntries(remoteManifest),
    baseline,
  })
  return { plan, localManifest, remoteManifest }
}

interface PendingReconcileResult {
  readonly hadPending: boolean
  readonly operationId: string | null
}

function targetRootForSide(context: SyncContext, side: 'local' | 'remote'): string {
  return side === 'remote' ? context.remoteRoot : context.localRoot
}

/**
 * A completed transfer installs exactly the desired snapshot, so comparing the
 * on-disk target against it is rule-independent: built-in exclusions already
 * removed any non-transferable content before the transfer began.
 */
async function targetMatchesSnapshot(
  targetRoot: string,
  desired: readonly SyncSnapshotEntry[],
): Promise<boolean> {
  if (!(await isDirectory(targetRoot))) return desired.length === 0
  let manifest: SourceManifest
  try {
    manifest = await scanSourceManifest(targetRoot)
  } catch {
    return false
  }
  return snapshotSha256(snapshotEntries(manifest)) === snapshotSha256(desired)
}

/**
 * Resolves a pending-baseline intent left by a crash between target commit and
 * baseline persistence. The target is inspected without promoting staged data:
 * an exact match proves the commit completed, so the intent is promoted;
 * otherwise the commit never landed, so the intent is discarded and the prior
 * verified baseline is kept.
 */
async function reconcilePendingBaseline(context: SyncContext): Promise<PendingReconcileResult> {
  const store = baselineStore(context)
  let pending: Awaited<ReturnType<SyncBaselineStore['loadPending']>>
  try {
    pending = await store.loadPending()
  } catch (error) {
    throw baselineFailure(error)
  }
  if (pending === null) return { hadPending: false, operationId: null }
  const matches = await targetMatchesSnapshot(
    targetRootForSide(context, pending.targetSide),
    pending.baseline.entries,
  )
  try {
    if (matches) await store.promotePending()
    else await store.clearPending()
  } catch (error) {
    throw baselineFailure(error)
  }
  return { hadPending: true, operationId: pending.operationId }
}

/** Fails closed while a pre-commit intent is unpersisted and unreconciled. */
async function assertNoPendingBaseline(context: SyncContext): Promise<void> {
  let pending: Awaited<ReturnType<SyncBaselineStore['loadPending']>>
  try {
    pending = await baselineStore(context).loadPending()
  } catch (error) {
    throw baselineFailure(error)
  }
  if (pending !== null) throw recoveryRequiredError(pending.operationId)
}

/** A provider without a transfer adapter has no journal, so it cannot recover. */
async function recoveryStatusFor(
  context: SyncContext,
  targetRoot: string,
): Promise<{ recoveryRequired: boolean; operationId: string | null } | null> {
  try {
    return await createTransferAdapter(context.providerName, targetRoot).recoveryStatus()
  } catch (error) {
    if (
      error instanceof OcboxError &&
      error.code === 'CAPABILITY_UNSUPPORTED' &&
      !isCliOutdatedError(error)
    )
      return null
    throw error
  }
}

/** An unresolved journal on either target leaves state unknown; fail closed. */
async function assertNoRecovery(context: SyncContext): Promise<void> {
  for (const targetRoot of [context.remoteRoot, context.localRoot]) {
    const status = await recoveryStatusFor(context, targetRoot)
    if (status?.recoveryRequired === true) throw recoveryRequiredError(status.operationId)
  }
}

const SYNC_LOCK_TIMEOUT_MILLISECONDS = 5_000

/** Internal sentinel so a lock wait failure is never confused with sync work. */
class SyncLockWaitError extends Error {}

/**
 * Serializes sync mutations for a Session so concurrent writers cannot race the
 * transfer journal or the verified baseline. Contention fails closed rather
 * than waiting forever.
 */
async function withSyncLock<Result>(
  context: SyncContext,
  options: SyncLockOptions,
  action: () => Promise<Result>,
): Promise<Result> {
  const lock = new ExclusiveFileLock({
    timeoutMilliseconds: options.lockTimeoutMilliseconds ?? SYNC_LOCK_TIMEOUT_MILLISECONDS,
    createTimeoutError: () => new SyncLockWaitError(),
    createCancelledError: () => new SyncLockWaitError(),
  })
  const path = join(
    context.stateDirectory,
    'sync',
    context.projectId,
    context.sessionId,
    'sync.lock',
  )
  try {
    return await lock.withLock(path, undefined, action)
  } catch (error) {
    if (error instanceof SyncLockWaitError) {
      throw syncError(
        'OPERATION_CONFLICT',
        'Another sync operation is already running for this Session; retry after it finishes',
      )
    }
    throw error
  }
}

function blockedView(entry: BlockedSourceEntry): SyncBlockedView {
  return { path: entry.path, reason: entry.reason }
}

function collisionView(collision: PathCollision): SyncCollisionView {
  return {
    canonicalPath: collision.canonicalPath,
    kind: collision.kind,
    sourcePaths: [...collision.sourcePaths],
  }
}

function changeView(change: SyncChange): SyncChangeView {
  return { side: change.side, kind: change.kind, path: change.path }
}

function renameView(rename: SyncRename): SyncRenameView {
  return {
    side: rename.side,
    fromPath: rename.fromPath,
    toPath: rename.toPath,
    sha256: rename.sha256,
  }
}

function conflictSides(plan: SyncPlan, conflict: SyncConflict): readonly string[] {
  const paths = new Set(
    conflict.relatedPaths.length > 0
      ? conflict.relatedPaths
      : conflict.path === null
        ? []
        : [conflict.path],
  )
  const sides = new Set<string>()
  for (const change of [...plan.additions, ...plan.modifications, ...plan.deletions]) {
    if (paths.has(change.path)) sides.add(change.side)
  }
  return [...sides].sort()
}

function conflictView(plan: SyncPlan, conflict: SyncConflict): SyncConflictView {
  return {
    kind: conflict.kind,
    path: conflict.path,
    relatedPaths: [...conflict.relatedPaths],
    sides: conflictSides(plan, conflict),
  }
}

function operationView(operation: SyncOperation): SyncOperationView {
  return {
    kind: operation.kind,
    source: operation.source,
    path: operation.path,
    fromPath: operation.fromPath,
  }
}

function excludedView(side: string, manifest: SourceManifest): readonly SyncExcludedView[] {
  return manifest.entries
    .filter((entry) => entry.exclusionReason !== null)
    .slice(0, 200)
    .map((entry) => ({
      side,
      path: entry.path,
      reason: entry.exclusionReason ?? 'user-rule',
    }))
}

function toPlanView(plan: SyncPlan, context: SyncContext, inputs: PlanInputs): SyncPlanView {
  return {
    schemaVersion: 1,
    mode: plan.mode,
    sessionId: context.sessionId,
    firstSync: plan.firstSync,
    additions: plan.additions.map(changeView),
    modifications: plan.modifications.map(changeView),
    deletions: plan.deletions.map(changeView),
    renames: plan.renames.map(renameView),
    conflicts: plan.conflicts.map((conflict) => conflictView(plan, conflict)),
    operations: plan.operations.map(operationView),
    requiresDeletionApproval: plan.requiresDeletionApproval,
    blocked: [
      ...inputs.localManifest.blocked.map(blockedView),
      ...inputs.remoteManifest.blocked.map(blockedView),
    ],
    collisions: [
      ...inputs.localManifest.collisions.map(collisionView),
      ...inputs.remoteManifest.collisions.map(collisionView),
    ],
    excluded: [
      ...excludedView('local', inputs.localManifest),
      ...excludedView('remote', inputs.remoteManifest),
    ],
  }
}

const DEPENDENCY_FOLDER_NAMES = new Set(['bower_components', 'node_modules', 'vendor'])
const LOCKFILE_INSTALL_COMMANDS: Readonly<Record<string, string>> = {
  'npm-shrinkwrap.json': 'npm ci',
  'package-lock.json': 'npm ci',
  'pnpm-lock.yaml': 'pnpm install --frozen-lockfile',
  'yarn.lock': 'yarn install --frozen-lockfile',
}

/** The source-side dependency/cache folders the transfer intentionally skipped. */
function leftOutFor(
  inputs: PlanInputs,
  mode: Exclude<SyncMode, 'diff'>,
): readonly SyncLeftOutView[] {
  // The plan view caps its `excluded` list, but the summary must name every
  // left-out folder, so read the uncapped source manifest instead.
  return leftOutFromManifest(mode === 'push' ? inputs.localManifest : inputs.remoteManifest)
}

/**
 * A root lockfile that this apply writes means the box needs its dependencies
 * installed before tests run. Nested lockfiles do not produce a root command.
 */
function installCommandFor(view: SyncPlanView): string | null {
  const written = view.operations
    .filter((operation) => operation.kind === 'put-file' || operation.kind === 'rename')
    .map((operation) => operation.path)
  for (const path of written) {
    if (path.includes('/')) continue
    const command = Object.hasOwn(LOCKFILE_INSTALL_COMMANDS, path)
      ? LOCKFILE_INSTALL_COMMANDS[path]
      : undefined
    if (command !== undefined) return `ocbox exec -- ${command}`
  }
  return null
}

function applySummaryFor(
  view: SyncPlanView,
  mode: Exclude<SyncMode, 'diff'>,
  inputs: PlanInputs,
): SyncApplySummaryView {
  return {
    leftOut: leftOutFor(inputs, mode),
    installCommand: mode === 'push' ? installCommandFor(view) : null,
    ...(mode === 'push' ? secretEnvironmentField(inputs.localManifest) : {}),
  }
}

/** How many `.env*` files a scan left out as secret material; absent when none. */
function secretEnvironmentField(manifest: SourceManifest): { secretEnvironmentFiles?: number } {
  const count = manifest.entries.filter(
    (entry) => entry.exclusionReason === 'secret-environment',
  ).length
  return count === 0 ? {} : { secretEnvironmentFiles: count }
}

/** Left-out built-in dependency/build folders from a manifest scan. */
function leftOutFromManifest(manifest: SourceManifest): readonly SyncLeftOutView[] {
  return manifest.entries.flatMap((entry) => {
    const reason = entry.exclusionReason
    if (reason !== 'build-cache' && reason !== 'dependency-cache') return []
    return [{ path: entry.path, reason }]
  })
}

/** The install step for a root lockfile in the files this push actually sent. */
function installCommandForUploaded(paths: readonly string[] | undefined): string | null {
  if (paths === undefined) return null
  for (const path of paths) {
    if (path.includes('/')) continue
    const command = Object.hasOwn(LOCKFILE_INSTALL_COMMANDS, path)
      ? LOCKFILE_INSTALL_COMMANDS[path]
      : undefined
    if (command !== undefined) return `ocbox exec -- ${command}`
  }
  return null
}

/**
 * The hosted v2 push returns a plan view without the local scanner's excluded
 * entries. Re-scan the local tree cheaply (no file hashing) so the summary the
 * user sees matches the fake-provider push.
 */
async function hostedPushSummary(
  context: SyncContext,
  options: SyncApplyOptions,
  view: SyncApplyView,
): Promise<SyncApplySummaryView | undefined> {
  try {
    const stateRelative = relative(context.localRoot, context.stateDirectory).split(sep).join('/')
    const statePaths =
      !isAbsolute(stateRelative) && stateRelative !== '..' && !stateRelative.startsWith('../')
        ? [stateRelative]
        : []
    const groups = await loadIgnoreRuleGroups(context.localRoot, options.cliRules)
    const manifest = await scanSourceManifest(context.localRoot, {
      ignoreRuleGroups: groups,
      excludePaths: [OCB_STATE_DIRECTORY_PATH, OCB_OWNED_MANIFEST_PATH, ...statePaths],
      ownedManifestName: CAS_OWNED_MANIFEST_NAME,
      maxFiles: 0,
    })
    return {
      leftOut: leftOutFromManifest(manifest),
      installCommand: installCommandForUploaded(view.uploadedFiles),
      ...secretEnvironmentField(manifest),
    }
  } catch {
    // The push already applied; a summary scan failure must not turn it into an error.
    return undefined
  }
}

function leftOutLabel(entry: SyncLeftOutView): string {
  if (entry.reason === 'build-cache') return 'build output'
  const name = entry.path.split('/').at(-1)?.toLowerCase() ?? ''
  return DEPENDENCY_FOLDER_NAMES.has(name) ? 'dependencies' : 'cache'
}

function renderApplySummary(
  summary: SyncApplySummaryView | undefined,
  dependenciesOnBox: boolean,
): string[] {
  if (summary === undefined) return []
  const lines: string[] = []
  if (summary.leftOut.length > 0) {
    const names = summary.leftOut
      .map((entry) => `${entry.path} (${leftOutLabel(entry)})`)
      .join(', ')
    lines.push(`Left out: ${names}`)
  }
  if (
    dependenciesOnBox &&
    summary.leftOut.some((entry) => leftOutLabel(entry) === 'dependencies')
  ) {
    lines.push('Dependencies are not uploaded; install them on the box.')
  }
  const secrets = summary.secretEnvironmentFiles ?? 0
  if (secrets > 0) {
    // Built-in secret exclusions cannot be overridden, so say what to do instead.
    lines.push(
      `Left out ${secrets} .env ${secrets === 1 ? 'file' : 'files'}: secret files are never ` +
        'uploaded. Put plain settings in [env] in opencloudbox.toml and secrets in ' +
        '[sandbox] secretReferenceIds.',
    )
  }
  if (summary.installCommand !== null) lines.push(`Next: ${summary.installCommand}`)
  return lines
}

const SIZE_LIMIT_REASONS = new Set<BlockedSourceEntry['reason']>([
  'entry-limit',
  'file-limit',
  'size-limit',
])

/** Reports blocked/colliding source material without ever transferring it. */
function assertionDetails(manifests: readonly SourceManifest[]): RedactedDetails {
  const blocked = manifests
    .flatMap((manifest) => manifest.blocked)
    .slice(0, 50)
    .map((entry) => ({ path: entry.path, reason: entry.reason }))
  const collisions = manifests
    .flatMap((manifest) => manifest.collisions)
    .slice(0, 50)
    .map((collision) => ({ path: collision.canonicalPath, kind: collision.kind }))
  return {
    blockedCount: manifests.reduce((total, manifest) => total + manifest.blocked.length, 0),
    collisionCount: manifests.reduce((total, manifest) => total + manifest.collisions.length, 0),
    blocked,
    collisions,
  }
}

function assertManifestsTransferable(manifests: readonly SourceManifest[]): void {
  const allBlocked = manifests.flatMap((manifest) => manifest.blocked)
  const collisionCount = manifests.reduce(
    (total, manifest) => total + manifest.collisions.length,
    0,
  )
  if (allBlocked.length === 0 && collisionCount === 0) return
  const onlySizeLimits =
    collisionCount === 0 && allBlocked.every((entry) => SIZE_LIMIT_REASONS.has(entry.reason))
  if (onlySizeLimits) {
    throw syncError(
      'SYNC_TOO_LARGE',
      'The source exceeds the provisional size, file, or entry limits; nothing was transferred',
      assertionDetails(manifests),
    )
  }
  throw syncError(
    'SYNC_CONFLICT',
    'The source contains blocked or colliding paths; nothing was transferred',
    assertionDetails(manifests),
  )
}

function conflictReports(plan: SyncPlan): SyncConflictReport[] {
  return plan.conflicts.map((conflict) => ({
    path: conflict.path,
    kind: conflict.kind,
    sides: conflictSides(plan, conflict),
  }))
}

function planConflictPaths(plan: SyncPlan): string[] {
  return [
    ...new Set(
      plan.conflicts.flatMap((conflict) =>
        conflict.relatedPaths.length > 0
          ? conflict.relatedPaths
          : conflict.path === null
            ? []
            : [conflict.path],
      ),
    ),
  ].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
}

function conflictError(plan: SyncPlan, mode: SyncMode): OcboxError {
  const paths = planConflictPaths(plan)
  const nextStep =
    mode === 'push' && paths.length > 0 ? pushExcludeNextStep(paths) : 'ocbox sync diff'
  return syncConflictError({
    message:
      paths.length === 0
        ? `Sync refused because the stored baseline is not verified. Resolve the baseline and retry; ${nextStep}`
        : `Sync refused because the local and remote trees diverged in ${String(paths.length)} path(s): ${listConflictPaths(paths)}. Resolve the conflicting paths and retry; ${nextStep}`,
    paths,
    conflicts: conflictReports(plan),
    nextStep,
  })
}

function deletionRequiredError(): OcboxError {
  return syncError(
    'SYNC_CONFLICT',
    'This sync deletes target entries; rerun with --delete to acknowledge each deletion',
  )
}

function deletionConfirmationError(): OcboxError {
  return syncError(
    'SYNC_CONFLICT',
    'Destructive sync requires interactive confirmation or an explicit --yes acknowledgement',
  )
}

function recoveryRequiredError(operationId: string | null): OcboxError {
  return syncError(
    'SYNC_FAILED',
    'A previous sync was interrupted and requires recovery; run ocbox sync recover before retrying',
    operationId === null ? undefined : { operationId },
  )
}

function baselineUnsafeError(): OcboxError {
  return syncError(
    'SYNC_CONFLICT',
    'The verified baseline would persist secret-like material; refusing to commit',
  )
}

function transferFailure(error: unknown): OcboxError {
  if (error instanceof OcboxError) return error
  if (error instanceof SyncArchiveError) {
    if (error.code === 'ARCHIVE_LIMIT') {
      return syncError('SYNC_TOO_LARGE', 'The sync archive exceeds the provisional limits')
    }
    return syncError('SYNC_INTEGRITY', 'The sync archive failed integrity verification')
  }
  if (error instanceof TransferError) {
    switch (error.code) {
      case 'RECOVERY_REQUIRED':
        return syncError(
          'SYNC_FAILED',
          'The transfer was interrupted and requires recovery; run ocbox sync recover',
        )
      case 'REPLACE_NOT_APPROVED':
        return syncError('SYNC_CONFLICT', 'The sync target replacement was not approved')
      case 'UNSAFE_PATH':
        return syncError(
          'SYNC_CONFLICT',
          'Excluded target material could not be preserved during the sync; nothing was replaced',
        )
      case 'UNSAFE_TARGET':
        return syncError('SYNC_CONFLICT', 'The sync target root is a link and was not dereferenced')
      case 'INTEGRITY':
        return syncError('SYNC_INTEGRITY', 'Staged content failed checksum verification')
    }
  }
  if (error instanceof SyncBaselineStoreError) {
    return syncError('SYNC_INTEGRITY', 'The verified baseline could not be persisted safely')
  }
  return syncError('SYNC_INTEGRITY', 'The sync transfer failed integrity verification')
}

/**
 * `diff` is always non-mutating and never rejects on conflicts or blocked
 * paths, but it still fails closed when an unresolved recovery or a pending
 * baseline leaves the comparison ambiguous.
 */
export async function runSyncDiff(
  context: SyncContext,
  options: SyncDiffOptions,
): Promise<SyncPlanView> {
  if (context.providerName === 'ocbox') return runHostedDiff(context, options)
  await assertNoRecovery(context)
  await assertNoPendingBaseline(context)
  const inputs = await buildPlan(context, 'diff', options.cliRules)
  return toPlanView(inputs.plan, context, inputs)
}

function rootsFor(mode: Exclude<SyncMode, 'diff'>, context: SyncContext) {
  return mode === 'push'
    ? { sourceRoot: context.localRoot, targetRoot: context.remoteRoot }
    : { sourceRoot: context.remoteRoot, targetRoot: context.localRoot }
}

function manifestsFor(
  mode: Exclude<SyncMode, 'diff'>,
  inputs: PlanInputs,
): { sourceManifest: SourceManifest; targetManifest: SourceManifest } {
  return mode === 'push'
    ? { sourceManifest: inputs.localManifest, targetManifest: inputs.remoteManifest }
    : { sourceManifest: inputs.remoteManifest, targetManifest: inputs.localManifest }
}

async function assertSafeTarget(root: string): Promise<void> {
  let metadata: Awaited<ReturnType<typeof lstat>>
  try {
    metadata = await lstat(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (metadata.isSymbolicLink()) {
    throw syncError('SYNC_CONFLICT', 'The sync target root is a link and was not dereferenced')
  }
  if (!metadata.isDirectory()) {
    throw syncError('SYNC_CONFLICT', 'The sync target exists and is not a directory')
  }
}

async function* openSourceFile(root: string, path: ManifestPath): AsyncIterable<Uint8Array> {
  const candidate = resolve(root, ...path.split('/'))
  const rel = relative(root, candidate)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new SyncArchiveError('SOURCE_READ')
  }
  const metadata = await lstat(candidate)
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new SyncArchiveError('SOURCE_READ')
  const canonical = await realpath(candidate)
  const canonicalRel = relative(root, canonical)
  if (canonicalRel === '..' || canonicalRel.startsWith(`..${sep}`) || isAbsolute(canonicalRel)) {
    throw new SyncArchiveError('SOURCE_READ')
  }
  const handle = await open(candidate, 'r')
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== metadata.dev || opened.ino !== metadata.ino) {
      throw new SyncArchiveError('SOURCE_READ')
    }
    const chunks = handle.createReadStream({ autoClose: false })
    for await (const chunk of chunks) yield new Uint8Array(chunk as Uint8Array)
  } finally {
    await handle.close()
  }
}

function hostedUnsupported(command: string): OcboxError {
  return syncError(
    'CAPABILITY_UNSUPPORTED',
    `sync ${command} is not supported for hosted sandboxes yet`,
  )
}

/** Every hosted push integrity failure leaves an inspectable recovery step. */
function hostedPushFailure(error: unknown): unknown {
  if (
    !(error instanceof OcboxError) ||
    error.code !== 'SYNC_INTEGRITY' ||
    typeof error.details?.['nextStep'] === 'string'
  ) {
    return error
  }
  return new OcboxError({
    code: error.code,
    message: error.message,
    requestId: error.requestId,
    ...(error.providerCode === undefined ? {} : { providerCode: error.providerCode }),
    details: {
      ...error.details,
      nextStep:
        'Run ocbox sync diff to compare the local and box trees, then resolve the differences and retry ocbox sync push.',
    },
  })
}

/**
 * Applies a one-way push or pull. Conflicts, blocked paths, unresolved recovery,
 * and unapproved deletions all fail closed before any target mutation.
 */
export async function runSyncApply(
  context: SyncContext,
  mode: Exclude<SyncMode, 'diff'>,
  options: SyncApplyOptions,
): Promise<SyncApplyView> {
  if (context.providerName === 'ocbox') {
    if (mode === 'pull')
      return withSyncLock(context, options, () => runHostedPull(context, options))
    return withSyncLock(context, options, async () => {
      try {
        if (context.casTransport === undefined) throw hostedUnsupported('push')
        const view = await runCasPush(context, options, async () => {
          // A box deletion can leave a server-side tombstone that its edit check
          // still names. Read back only on that conflict path: a plain local
          // addition against an absent baseline and box entry is safe to push;
          // an actual box addition remains a both-changed conflict.
          const plan = await runHostedDiff(context, {
            cliRules: options.cliRules,
            ...(options.pause === undefined ? {} : { pause: options.pause }),
          })
          if (plan.conflicts.length > 0) return new Set<string>()
          const remotePresent = new Set(
            [...plan.additions, ...plan.modifications]
              .filter((change) => change.side === 'remote')
              .map((change) => change.path),
          )
          for (const rename of plan.renames) {
            if (rename.side === 'remote') remotePresent.add(rename.toPath)
          }
          return new Set(
            plan.additions
              .filter(
                (change) =>
                  change.side === 'local' &&
                  change.kind === 'addition' &&
                  !remotePresent.has(change.path),
              )
              .map((change) => change.path),
          )
        })
        const summary = await hostedPushSummary(context, options, view)
        return summary === undefined ? view : { ...view, summary }
      } catch (error) {
        throw hostedPushFailure(error)
      }
    })
  }
  if (mode === 'pull' && (options.keepLocal === true || options.overwriteLocal === true))
    throw syncError(
      'CAPABILITY_UNSUPPORTED',
      '--keep-local and --overwrite-local are available for hosted sync only',
    )
  const now = options.now ?? (() => new Date())
  const roots = rootsFor(mode, context)
  const adapter = createTransferAdapter(context.providerName, roots.targetRoot)

  return withSyncLock(context, options, async () => {
    await assertSafeTarget(roots.targetRoot)
    // An unresolved journal on either target makes state unknown, so recovery
    // always gates planning and mutation. Staged content is never promoted.
    await assertNoRecovery(context)
    // A pre-commit intent from an earlier crash is reconciled against the
    // on-disk target before any new plan is trusted.
    await reconcilePendingBaseline(context)

    const inputs = await buildPlan(context, mode, options.cliRules)
    const { sourceManifest, targetManifest } = manifestsFor(mode, inputs)
    assertManifestsTransferable([sourceManifest, targetManifest])
    if (inputs.plan.conflicts.length > 0) throw conflictError(inputs.plan, mode)
    const view = toPlanView(inputs.plan, context, inputs)
    const summary = applySummaryFor(view, mode, inputs)
    if (inputs.plan.operations.length === 0) {
      return { ...view, summary, applied: false, baselineUpdated: false, operationId: null }
    }

    if (inputs.plan.requiresDeletionApproval) {
      if (!options.delete) throw deletionRequiredError()
      if (!options.yes) {
        if (!options.interactive) throw deletionConfirmationError()
        if (!(await options.confirm())) throw deletionConfirmationError()
      }
    }

    const desired: readonly SyncSnapshotEntry[] = snapshotEntries(sourceManifest)
    const baseline = createVerifiedBaseline(
      sourceManifest,
      UtcTimestampSchema.parse(now().toISOString()),
    )
    if (findSensitiveMaterial(baseline).length > 0) throw baselineUnsafeError()

    const operationId = OperationIdSchema.parse(randomUUID())
    const store = baselineStore(context)
    // Persist the intent before mutating the target so a crash after commit is
    // reconcilable instead of an ambiguous divergence.
    try {
      await store.savePending({
        schemaVersion: 1,
        operationId,
        mode,
        targetSide: mode === 'push' ? 'remote' : 'local',
        baseline,
      })
    } catch (error) {
      throw transferFailure(error)
    }

    const canonicalRoot = await realpath(roots.sourceRoot)
    // Excluded target-side material (secrets, caches, VCS metadata, user rules)
    // is invisible to the planner, so a whole-root swap would delete it without
    // the `--delete` gate ever seeing it. The adapter carries these paths into
    // the staged root before replacing the target, and any carry-over race
    // fails closed before the destructive move instead of deleting silently.
    const carryOverPaths = targetManifest.entries
      .filter((entry) => entry.exclusionReason !== null)
      .map((entry) => entry.path)
    let transaction: Awaited<ReturnType<typeof adapter.beginApply>> | undefined
    try {
      transaction = await adapter.beginApply({ allowReplace: true, carryOverPaths })
      await transaction.stage(
        desired,
        encodeSyncArchive(desired, (path) => openSourceFile(canonicalRoot, path)),
      )
      await transaction.commit()
    } catch (error) {
      await transaction?.rollback().catch(() => undefined)
      // Only discard the intent once recovery confirms the target is stable
      // again; otherwise keep it so `sync recover` can reconcile it.
      const settled = await adapter.recoveryStatus().catch(() => null)
      if (settled === null || !settled.recoveryRequired) {
        await store.clearPending().catch(() => undefined)
      }
      throw transferFailure(error)
    }

    try {
      await store.promotePending()
    } catch {
      // The target is already committed; the pending intent lets the next run
      // promote the baseline rather than reporting a false conflict.
      throw syncError(
        'SYNC_INTEGRITY',
        'The sync applied but its baseline could not be persisted; retry or run ocbox sync recover',
      )
    }
    return { ...view, summary, applied: true, baselineUpdated: true, operationId }
  })
}

/**
 * Explicitly resolves recovery-required state on both possible targets and
 * reconciles a pending baseline. Staged content is never promoted implicitly.
 */
export async function runSyncRecover(
  context: SyncContext,
  options: SyncRecoverOptions = {},
): Promise<SyncRecoverView> {
  if (context.providerName === 'ocbox') throw hostedUnsupported('recover')
  return withSyncLock(context, options, async () => {
    let recovered = false
    let operationId: string | null = null
    // A push journals against the remote target; a pull journals against local.
    for (const targetRoot of [context.remoteRoot, context.localRoot]) {
      const adapter = createTransferAdapter(context.providerName, targetRoot)
      const status = await adapter.recoveryStatus()
      if (!status.recoveryRequired) continue
      try {
        await adapter.recover()
      } catch (error) {
        throw transferFailure(error)
      }
      recovered = true
      operationId ??= status.operationId
    }
    const pending = await reconcilePendingBaseline(context)
    if (pending.hadPending) {
      recovered = true
      operationId ??= pending.operationId
    }
    return { schemaVersion: 1, sessionId: context.sessionId, recovered, operationId }
  })
}

export function renderSyncPlan(view: SyncPlanView): string {
  const lines: string[] = []
  const header = view.firstSync
    ? `First sync plan (${view.mode}) for session ${view.sessionId}`
    : `Sync plan (${view.mode}) for session ${view.sessionId}`
  lines.push(header)
  for (const change of view.additions) lines.push(`+ ${change.kind} ${change.side}:${change.path}`)
  for (const change of view.modifications) {
    lines.push(`~ ${change.kind} ${change.side}:${change.path}`)
  }
  for (const change of view.deletions) lines.push(`- ${change.kind} ${change.side}:${change.path}`)
  for (const rename of view.renames) {
    lines.push(`> rename ${rename.side}:${rename.fromPath} -> ${rename.toPath}`)
  }
  for (const conflict of view.conflicts) {
    const sides = conflict.sides.length === 0 ? '' : ` (changed: ${conflict.sides.join(', ')})`
    lines.push(`! conflict ${conflict.kind} ${conflict.path ?? '(tree)'}${sides}`)
  }
  for (const blocked of view.blocked) lines.push(`! blocked ${blocked.reason} ${blocked.path}`)
  for (const collision of view.collisions) {
    lines.push(`! collision ${collision.kind} ${collision.canonicalPath}`)
  }
  for (const excluded of view.excluded) {
    lines.push(`= excluded ${excluded.reason} ${excluded.side}:${excluded.path}`)
  }
  if (
    view.additions.length === 0 &&
    view.modifications.length === 0 &&
    view.deletions.length === 0 &&
    view.renames.length === 0 &&
    view.conflicts.length === 0 &&
    view.blocked.length === 0 &&
    view.collisions.length === 0
  ) {
    lines.push('No changes.')
  }
  lines.push('+ added  ~ modified  - deleted (remote = in the box)')
  return lines.join('\n')
}

export function renderSyncApplied(view: SyncApplyView): string {
  const summary = [
    ...renderApplySummary(view.summary, view.mode === 'push'),
    ...(view.boxFingerprint === undefined
      ? []
      : [
          'Note: the box also has files this push did not send (made on the box or left out ' +
            'locally); they were kept. Run `ocbox sync diff` to see them.',
        ]),
  ]
  if (view.protocolVersion === 2) {
    if (view.mode === 'pull') {
      const changed = [...view.additions, ...view.modifications]
      const deleted = view.deletedFiles ?? []
      const skipped =
        view.requiresDeletionApproval && deleted.length === 0 && view.deletions.length > 0
      const conflicts = view.conflicts
        .map((conflict) => conflict.path)
        .filter((path): path is string => path !== null)
      const conflictLine =
        conflicts.length === 0
          ? null
          : `Kept local: ${conflicts.slice(0, 10).join(', ')}${conflicts.length > 10 ? `, and ${String(conflicts.length - 10)} more` : ''} (conflict; rerun with --overwrite-local to take the box copies).`
      if (changed.length === 0 && deleted.length === 0 && !skipped) {
        return [
          conflictLine === null
            ? 'Source unchanged.'
            : `Source pull kept ${String(conflicts.length)} local file(s) in conflict.`,
          ...(conflictLine === null ? [] : [conflictLine]),
          ...summary,
        ].join('\n')
      }
      const changedPaths = [...view.additions, ...view.modifications].map((entry) => entry.path)
      const shown = [...changedPaths, ...deleted].slice(0, 10)
      const remaining = changedPaths.length + deleted.length - shown.length
      const skippedNote = skipped
        ? ` ${String(view.deletions.length)} local deletion(s) skipped; rerun with --delete to remove them.`
        : ''
      return [
        `Source pulled: ${String(view.additions.length)} addition(s), ${String(view.modifications.length)} modification(s); wrote ${String(view.pulledFiles?.length ?? 0)} file(s), ${String(view.pulledBytes ?? 0)} bytes, removed ${String(deleted.length)} path(s).${skippedNote}`,
        ...shown,
        ...(remaining === 0 ? [] : [`… and ${String(remaining)} more`]),
        ...(conflictLine === null ? [] : [conflictLine]),
        ...summary,
      ].join('\n')
    }
    const changed = [...view.additions, ...view.modifications, ...view.deletions]
    if (changed.length === 0) return ['Source unchanged.', ...summary].join('\n')
    const shown = changed.slice(0, 10)
    const remaining = changed.length - shown.length
    const filesChanged =
      view.uploadedFiles?.length ?? view.additions.length + view.modifications.length
    const fileBytes = view.uploadedFileBytes ?? view.uploadedBytes ?? 0
    const reusedNote =
      filesChanged > 0 && (view.uploadedBlobs ?? 0) === 0 ? ' (content already on the box)' : ''
    return [
      `Source synced: ${String(view.additions.length)} addition(s), ${String(view.modifications.length)} modification(s), ${String(view.deletions.length)} deletion(s); ${String(filesChanged)} file(s) changed, ${String(fileBytes)} bytes; uploaded ${String(view.uploadedBlobs ?? 0)} blob(s), ${String(view.uploadedBytes ?? 0)} bytes.${reusedNote}`,
      ...shown.map((entry) => entry.path),
      ...(remaining === 0 ? [] : [`… and ${String(remaining)} more`]),
      ...summary,
    ].join('\n')
  }
  if (view.uploadedFiles !== undefined)
    return view.applied
      ? `Uploaded ${view.uploadedFiles.length} file(s), ${view.uploadedBytes} bytes (${view.archiveBytes} archive bytes) to the hosted sandbox:\n${view.uploadedFiles.join('\n')}`
      : 'Push skipped: hosted source is already verified; uploaded 0 files, 0 bytes.'
  if (!view.applied) {
    return [
      `${view.mode === 'push' ? 'Push' : 'Pull'} skipped: no changes to apply.`,
      ...summary,
    ].join('\n')
  }
  const deletions = view.operations.filter((operation) => operation.kind === 'delete').length
  const files = view.operations.filter((operation) => operation.kind === 'put-file').length
  const directories = view.operations.filter(
    (operation) => operation.kind === 'ensure-directory',
  ).length
  const renames = view.operations.filter((operation) => operation.kind === 'rename').length
  const verb = view.mode === 'push' ? 'Pushed' : 'Pulled'
  return [
    `${verb} ${String(files)} file(s), ${String(directories)} directory(ies), ${String(renames)} rename(s), ${String(deletions)} deletion(s); baseline updated.`,
    ...summary,
  ].join('\n')
}

export function renderSyncRecover(view: SyncRecoverView): string {
  return view.recovered
    ? `Recovered interrupted sync${view.operationId === null ? '' : ` ${view.operationId}`}.`
    : 'No recovery was required.'
}
