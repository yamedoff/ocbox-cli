import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { newRequestId } from '../auth/errors.js'
import type { ExecFile } from '../domain/execution.js'
import { UtcTimestampSchema } from '../domain/timestamps.js'
import { OcboxError, type RedactedDetails, RedactedDetailsSchema } from '../errors/index.js'
import { shellQuote } from '../platform/shell-quote.js'
import { CasPlanRefused } from '../providers/ocbox/cas.js'
import { isCliOutdatedError } from '../version/gate.js'
import {
  type SyncSnapshotEntry,
  snapshotEntries,
  snapshotSha256,
  VerifiedSyncBaselineSchema,
} from './baseline.js'
import { SyncBaselineStore, SyncBaselineStoreError } from './baseline-store.js'
import {
  CAS_LIMITS,
  CAS_OWNED_MANIFEST_NAME,
  type CasBlob,
  type CasFastTransport,
  type CasFile,
  casTreeFingerprint,
} from './cas-contract.js'
import {
  buildCasSnapshot,
  casError,
  prepareCasDirectory,
  readCasState,
  writeCasState,
} from './cas-snapshot.js'
import { fastApplyCasSnapshot, syncCasSnapshot } from './cas-transfer.js'
import {
  editsForCommand,
  entriesSince,
  readEdits,
  readSentEntries,
  withSentFiles,
  writeSentEntries,
} from './command-files.js'
import { InvalidIgnoreRuleError } from './exclusions.js'
import { loadIgnoreRuleGroups, sourceExclusionForPath } from './ignore-rules.js'
import {
  OCB_OWNED_MANIFEST_PATH,
  OCB_STATE_DIRECTORY_PATH,
  type SourceManifest,
  scanSourceManifest,
} from './manifest.js'
import type { ManifestPath } from './path-policy.js'
import type { SyncApplyOptions, SyncApplyView, SyncContext } from './service.js'

function comparePath(left: { path: string }, right: { path: string }): number {
  return Buffer.compare(Buffer.from(left.path, 'utf8'), Buffer.from(right.path, 'utf8'))
}

function comparePathString(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

/**
 * The CAS protocol records only the execute bit on files and a fixed directory
 * mode. Normalizing before planning keeps a Windows scan (which reports other
 * modes) from looking like a content change.
 */
export function casComparableEntry(entry: SyncSnapshotEntry): SyncSnapshotEntry {
  if (entry.type === 'directory') {
    return entry.mode === 0o755 ? entry : { ...entry, mode: 0o755 }
  }
  const mode = entry.mode & 0o111 ? 493 : 420
  return entry.mode === mode ? entry : { ...entry, mode }
}

export interface CasStatePaths {
  readonly directory: string
  readonly statePath: string
  readonly pendingPath: string
  /** Paths a pull wrote that the box has not yet recorded; the next push resends them. */
  readonly resendPath: string
  /** What went to the box with commands since the last push (see readSentEntries). */
  readonly sentPath: string
  readonly cache: string
}

/** The per-Session, per-root CAS state that caches blobs and the last pushed tree. */
export function casStatePaths(context: SyncContext, scope: string): CasStatePaths {
  const key = createHash('sha256')
    .update(JSON.stringify([scope, context.localRoot]))
    .digest('hex')
  const directory = join(
    context.stateDirectory,
    'sync',
    context.projectId,
    context.sessionId,
    'cas',
    key,
  )
  return {
    directory,
    statePath: join(directory, 'state.json'),
    pendingPath: join(directory, 'pending.json'),
    resendPath: join(directory, 'resend.json'),
    sentPath: join(directory, 'sent.json'),
    cache: join(directory, 'blobs'),
  }
}

/**
 * Paths whose conflict the user has settled locally, each with the content hash it was settled
 * at. A pull reads the box's files but does not change the box's record of the last applied
 * tree, so the box still counts a pulled file as edited on the box; and `pull --keep-local`
 * leaves the local copy in place on purpose. The next push names these paths in its delta, so
 * the box rewrites and records them, and it does not refuse them as changed on both sides
 * while the local file still has the settled hash (OCB-K5). Editing the file again makes it an
 * ordinary local change, checked against the box like any other.
 */
export async function readResendList(path: string): Promise<Map<string, string>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map()
    return new Map(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    )
  } catch {
    return new Map()
  }
}

/** Records paths as settled at the given content hashes (see readResendList). */
export async function addResendEntries(
  path: string,
  entries: ReadonlyArray<readonly [string, string]>,
): Promise<void> {
  if (entries.length === 0) return
  const merged = await readResendList(path)
  for (const [file, hash] of entries) merged.set(file, hash)
  const sorted = Object.fromEntries(
    [...merged.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)),
  )
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, JSON.stringify(sorted), { mode: 0o600 })
}

/**
 * A path the local tree changed that the box's check also names as edited on the box changed
 * on both sides. The fast apply would replace the box's copy, because a path the delta names is
 * the client's to rewrite, so the CLI refuses first instead of losing the box's edit (OCB-K5).
 *
 * `boxOnly` are the paths only the box edited. They are not in the delta, but they block the push
 * next, so the refusal names them as well instead of leaving them for a second failed attempt.
 */
export function bothChangedError(
  both: readonly string[],
  localOnly: readonly string[],
  boxOnly: readonly string[] = [],
): OcboxError {
  const blocking = [...both, ...boxOnly].sort(comparePathString)
  const nextStep = pushExcludeNextStep(blocking)
  const localNote =
    localOnly.length > 0
      ? ` Your other local changes (${listConflictPaths(localOnly)}) are kept and pushed with that command.`
      : ''
  const subject =
    boxOnly.length === 0
      ? `${listConflictPaths(both)} changed both on the box and here since your last push`
      : `the box changed ${listConflictPaths(boxOnly)} since your last push${both.length === 0 ? '' : `, and ${listConflictPaths(both)} changed both on the box and here`}`
  // "Keep yours" only makes sense for a path the local tree also changed.
  const keepLocal =
    both.length === 0
      ? ''
      : `, keep yours${boxOnly.length === 0 ? '' : ' for the paths changed on both sides'} with ocbox sync pull --keep-local and push again`
  return syncConflictError({
    message: `${subject}; pushing would overwrite the box's copy. Take the box copy with ocbox sync pull --overwrite-local${keepLocal}, or leave ${blocking.length === 1 ? 'it' : 'them'} out with: ${nextStep}.${localNote}`,
    paths: blocking,
    conflicts: [
      ...both.map((path) => ({ path, kind: 'both-changed', sides: ['local', 'remote'] })),
      ...boxOnly.map((path) => ({ path, kind: 'target-changed', sides: ['remote'] })),
    ],
    nextStep,
  })
}

/**
 * Persists the verified three-way baseline for hosted sync. The baseline is the
 * last tree both sides agreed on, so a later pull can prove a local edit is
 * newer than the box copy instead of overwriting it.
 */
export async function saveHostedBaseline(
  context: SyncContext,
  entries: readonly SyncSnapshotEntry[],
  now: () => Date = () => new Date(),
): Promise<void> {
  const sorted = entries.map(casComparableEntry).sort(comparePath)
  const baseline = VerifiedSyncBaselineSchema.parse({
    schemaVersion: 1,
    verified: true,
    verifiedAt: UtcTimestampSchema.parse(now().toISOString()),
    snapshotSha256: snapshotSha256(sorted),
    entries: sorted,
  })
  try {
    await new SyncBaselineStore(
      context.stateDirectory,
      context.projectId,
      context.sessionId,
      context.localRoot,
    ).save(baseline)
  } catch (error) {
    if (error instanceof SyncBaselineStoreError && error.code === 'UNSAFE_BASELINE')
      throw casError(
        'SYNC_CONFLICT',
        'The sync applied, but its verified baseline contains secret-like material and was not saved; resolve the path and retry',
      )
    throw casError(
      'SYNC_INTEGRITY',
      'The sync baseline could not be persisted safely; retry the command',
    )
  }
}

export interface SyncConflictReport {
  readonly path: string | null
  readonly kind: string
  readonly sides: readonly string[]
}

/** Quotes one manifest path for a copy-pasteable `ocbox sync ...` next step. */
export { shellQuote }

export function listConflictPaths(paths: readonly string[], limit = 10): string {
  const shown = paths.slice(0, limit).join(', ')
  const remaining = paths.length - Math.min(paths.length, limit)
  return remaining > 0 ? `${shown}, and ${String(remaining)} more` : shown
}

export function pushExcludeNextStep(paths: readonly string[]): string {
  if (paths.length === 0) return 'ocbox sync diff'
  const shown = paths.slice(0, 5)
  const remaining = paths.length - shown.length
  const command = `ocbox sync push ${shown.map((path) => `--exclude ${shellQuote(path)}`).join(' ')}`
  return remaining === 0
    ? command
    : `${command} # and ${String(remaining)} more: repeat --exclude for each path in details.paths`
}

function safeDetails(details: RedactedDetails): RedactedDetails | undefined {
  const parsed = RedactedDetailsSchema.safeParse(details)
  return parsed.success ? parsed.data : undefined
}

/**
 * A conflict that names every path, the changed sides and the exact next
 * command. `details.paths` and `details.nextStep` are the stable JSON surface.
 */
export function syncConflictError(input: {
  readonly message: string
  readonly paths: readonly string[]
  readonly conflicts: readonly SyncConflictReport[]
  readonly nextStep: string
  readonly reasonCode?: string
  readonly requestId?: OcboxError['requestId']
}): OcboxError {
  const uniquePaths = [...new Set(input.paths)]
  const paths = uniquePaths.slice(0, 100)
  const details = safeDetails({
    pathCount: uniquePaths.length,
    pathsTruncated: uniquePaths.length > paths.length,
    conflictsTruncated: input.conflicts.length > 50,
    paths,
    conflicts: input.conflicts.slice(0, 50).map((conflict) => ({
      path: conflict.path,
      kind: conflict.kind,
      sides: [...conflict.sides],
    })),
    nextStep: input.nextStep,
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
  })
  const build = (message: string) =>
    new OcboxError({
      code: 'SYNC_CONFLICT',
      message,
      requestId: input.requestId ?? newRequestId(),
      ...(details === undefined ? {} : { details }),
    })
  try {
    return build(input.message)
  } catch {
    return build(
      paths.length === 0
        ? 'Source sync conflicts with the workspace; run ocbox sync diff and retry'
        : `Source sync conflicts in ${String(paths.length)} path(s); run the command with --json to list them`,
    )
  }
}

/**
 * The server refused a push because the box tree moved. The v3 check names the
 * box edits, and the CLI knows the local changes it was sending: a path in both
 * sets changed on both sides, a box-only path is the edit the delta does not
 * name. Either blocks the push, so the way out is to skip those paths; the
 * remaining local changes are pushed normally.
 */
export function pushServerConflict(
  error: OcboxError,
  changedPaths: readonly string[],
  editedPaths: ReadonlySet<string>,
): OcboxError {
  if (error.code !== 'SYNC_CONFLICT') return error
  const local = [...new Set(changedPaths)].sort(comparePathString)
  const localSet = new Set(local)
  const both = local.filter((path) => editedPaths.has(path))
  const remoteOnly = [...editedPaths].filter((path) => !localSet.has(path)).sort(comparePathString)
  const localOnly = local.filter((path) => !editedPaths.has(path))
  const blocking = [...both, ...remoteOnly].sort(comparePathString)
  // A refusal with no box-side paths is a state race the client cannot name;
  // fall back to the local changes so the message still says something useful.
  const paths = blocking.length > 0 ? blocking : local
  const conflicts =
    blocking.length > 0
      ? [
          ...both.map((path) => ({ path, kind: 'both-changed', sides: ['local', 'remote'] })),
          ...remoteOnly.map((path) => ({ path, kind: 'target-changed', sides: ['remote'] })),
        ]
      : paths.map((path) => ({ path, kind: 'workspace-conflict', sides: ['local'] }))
  const nextStep = pushExcludeNextStep(paths)
  const localNote =
    blocking.length > 0 && localOnly.length > 0
      ? ` Your other local changes (${listConflictPaths(localOnly)}) are kept and pushed with the same command.`
      : ''
  const reasonCode = error.details?.['reasonCode']
  const message =
    paths.length === 0
      ? `${error.message}. Run ocbox sync diff to inspect the box workspace`
      : blocking.length === 0
        ? `${error.message}. Your locally changed paths are: ${listConflictPaths(paths)}. Run ocbox sync diff to see the box side, or skip them with: ${nextStep}`
        : both.length > 0 && remoteOnly.length === 0
          ? `${error.message}: ${listConflictPaths(both)} changed on both sides since your last push. Skip your local changes with: ${nextStep}.${localNote}`
          : `${error.message}: the box changed ${listConflictPaths(remoteOnly)} since your last push${both.length === 0 ? '' : `, and ${listConflictPaths(both)} changed on both sides`}. Skip the box-changed paths with: ${nextStep}.${localNote}`
  return syncConflictError({
    message,
    paths,
    conflicts,
    nextStep,
    requestId: error.requestId,
    ...(typeof reasonCode === 'string' ? { reasonCode } : {}),
  })
}

/** The tree as the client sees it, before content is packed into blobs. */
function sourceFiles(source: SourceManifest): CasFile[] {
  return source.entries
    .filter((entry) => entry.exclusionReason === null)
    .map((entry) =>
      entry.type === 'directory'
        ? { path: entry.path, type: 'directory' }
        : {
            path: entry.path,
            type: 'file',
            hash: entry.sha256 as string,
            size: entry.size,
            mode: entry.mode & 0o111 ? 493 : 420,
            parts: [],
          },
    )
}

function identity(file: CasFile | undefined): string {
  if (file === undefined) return ''
  return JSON.stringify(
    file.type === 'directory'
      ? [file.path, 'directory']
      : [file.path, 'file', file.hash, file.size, file.mode],
  )
}

function fastTransportOf(transport: SyncContext['casTransport']): CasFastTransport | undefined {
  return transport !== undefined &&
    transport.check !== undefined &&
    transport.fastApply !== undefined
    ? (transport as CasFastTransport)
    : undefined
}

function unchangedView(context: SyncContext, firstSync: boolean): SyncApplyView {
  return {
    schemaVersion: 1,
    mode: 'push',
    sessionId: context.sessionId,
    firstSync,
    additions: [],
    modifications: [],
    deletions: [],
    renames: [],
    conflicts: [],
    operations: [],
    blocked: [],
    collisions: [],
    excluded: [],
    requiresDeletionApproval: false,
    applied: true,
    baselineUpdated: true,
    operationId: null,
    uploadedBlobs: 0,
    uploadedBytes: 0,
    protocolVersion: 2,
  }
}

/** The local tree a push would send, with the ignore rules and refusals every push applies. */
async function scanPushSource(
  context: SyncContext,
  rules: SyncApplyOptions['cliRules'],
): Promise<{
  readonly groups: Awaited<ReturnType<typeof loadIgnoreRuleGroups>>
  readonly source: SourceManifest
  readonly current: ReadonlyMap<CasFile['path'], CasFile>
  readonly excludedPaths: ReadonlySet<string>
}> {
  // Exclude the state subtree before it is created or read. This is an exact path,
  // outside user-rule precedence, so --include cannot transfer source caches.
  const stateRelative = relative(context.localRoot, context.stateDirectory).split(sep).join('/')
  if (!stateRelative)
    throw casError('CONFIG_INVALID', 'The state directory must differ from the source root')
  const statePaths =
    !isAbsolute(stateRelative) && stateRelative !== '..' && !stateRelative.startsWith('../')
      ? [stateRelative]
      : []
  // The exact paths are pruned at any depth the scanner walks (see
  // `matchesExclusion` there), and the owned-tree manifest's name is refused at
  // any segment by the wire contract, so a nested copy of the record is named
  // for the user too instead of riding along and failing the plan as a size
  // error. It is reported as an always-excluded entry, which the scan records
  // for excluded files and the push summary lists.
  const excludePaths = [OCB_STATE_DIRECTORY_PATH, OCB_OWNED_MANIFEST_PATH, ...statePaths]
  let groups: Awaited<ReturnType<typeof loadIgnoreRuleGroups>>
  try {
    groups = await loadIgnoreRuleGroups(context.localRoot, rules)
  } catch (error) {
    if (error instanceof InvalidIgnoreRuleError)
      throw casError('CONFIG_INVALID', 'A source ignore file contains an invalid rule')
    throw casError('CONFIG_INVALID', 'Source ignore files could not be read')
  }
  let source: Awaited<ReturnType<typeof scanSourceManifest>>
  try {
    source = await scanSourceManifest(context.localRoot, {
      ignoreRuleGroups: groups,
      excludePaths,
      ownedManifestName: CAS_OWNED_MANIFEST_NAME,
    })
  } catch {
    throw casError('CONFIG_INVALID', 'The source root must be a readable directory without links')
  }
  if (source.blocked.length || source.blockedOverflow || source.collisions.length) {
    const sizeOnly =
      !source.collisions.length &&
      !source.blockedOverflow &&
      source.blocked.every((e) => ['entry-limit', 'file-limit', 'size-limit'].includes(e.reason))
    throw casError(
      sizeOnly ? 'SYNC_TOO_LARGE' : 'SYNC_CONFLICT',
      'Source contains unsupported paths or exceeds sync limits; nothing was transferred',
    )
  }
  return {
    groups,
    source,
    current: new Map(sourceFiles(source).map((file) => [file.path, file])),
    // An excluded path still present locally means "leave it alone", not "delete
    // it from the box". That makes `--exclude <conflicting path>` a safe way out.
    excludedPaths: new Set(
      source.entries.filter((entry) => entry.exclusionReason !== null).map((entry) => entry.path),
    ),
  }
}

/**
 * Plans `ocbox exec --sync` without a request (OCB-S32): small edits since the last push go with
 * the command, and everything else asks for the ordinary push.
 */
export async function planCommandFiles(
  context: SyncContext,
  scope: string,
): Promise<{
  readonly action: 'none' | 'send' | 'push'
  readonly files: readonly ExecFile[]
  sent(): Promise<void>
}> {
  const push = { action: 'push' as const, files: [], sent: async () => undefined }
  const { statePath, pendingPath, resendPath, sentPath } = casStatePaths(context, scope)
  const previous = await readCasState(statePath)
  // No known tree, an interrupted push, or a settled conflict: only a push resolves those.
  if (previous === undefined || (await readCasState(pendingPath)) !== undefined) return push
  if ((await readResendList(resendPath)).size > 0) return push
  const [{ current, excludedPaths }, sent] = await Promise.all([
    scanPushSource(context, []),
    readSentEntries(sentPath),
  ])
  const pushed = new Map(previous.pages.flatMap((p) => p.files).map((f) => [f.path as string, f]))
  const edits = editsForCommand({ pushed, sent, current, excluded: excludedPaths })
  if (edits === null) return push
  if (edits.length === 0) return { ...push, action: 'none' }
  const files = await readEdits(context.localRoot, edits)
  if (files === null) return push
  return {
    action: 'send',
    files,
    sent: async () =>
      writeSentEntries(sentPath, withSentFiles(await readSentEntries(sentPath), files)),
  }
}

/** Workspace/root/API scoped unsigned state; the outer service owns the Session lock. */
export async function runCasPush(
  context: SyncContext,
  options: SyncApplyOptions,
  readPlainLocalAdditions?: () => Promise<ReadonlySet<string>>,
): Promise<SyncApplyView> {
  const transport = context.casTransport
  if (!transport) throw casError('CAPABILITY_UNSUPPORTED', 'Source sync v2 is unavailable')
  const fast = fastTransportOf(transport)
  const { statePath, pendingPath, resendPath, sentPath, cache } = casStatePaths(
    context,
    transport.scope,
  )
  options.onProgress?.({ phase: 'scan' })
  const { groups, source, current, excludedPaths } = await scanPushSource(context, options.cliRules)
  const previous = await readCasState(statePath),
    pending = await readCasState(pendingPath)
  const old = new Map(previous?.pages.flatMap((p) => p.files).map((f) => [f.path, f]))
  const currentFiles = [...current.values()]
  // Settled paths are sent again until the box has recorded them (see readResendList). Only
  // paths the local tree still holds are resent, as the tree's own (checked) paths.
  const resendList = await readResendList(resendPath)
  const resend = [...current.keys()].filter(
    (path) => resendList.has(path) && !excludedPaths.has(path),
  )
  // What went with commands since the last push is in the box but not in the saved tree. The push
  // records it: files still here are named in the delta, whatever they hold now, and one deleted
  // since is a deletion like any other.
  const sent = previous === undefined ? new Map() : await readSentEntries(sentPath)
  const strays = [...sent]
    .filter(
      ([path, entry]) =>
        entry !== null && !old.has(path) && !current.has(path) && !excludedPaths.has(path),
    )
    .map(([path]) => path as ManifestPath)
  const settled = new Set(
    resend.filter((path) => {
      const file = current.get(path)
      return file?.type === 'file' && file.hash === resendList.get(path)
    }),
  )
  const changedPaths = [
    ...new Set([
      ...[...new Set([...old.keys(), ...current.keys()])].filter(
        (path) => identity(old.get(path)) !== identity(current.get(path)),
      ),
      ...resend,
      ...[...current.keys()].filter((path) => sent.has(path)),
    ]),
  ].sort()
  const deletedPaths: ManifestPath[] = []
  for (const path of [...old.keys()].filter((path) => !current.has(path)).sort()) {
    if (excludedPaths.has(path)) continue
    const entry = old.get(path)
    if (entry !== undefined) {
      const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
      const reason = await sourceExclusionForPath(
        groups,
        folder,
        entry.path,
        entry.type === 'directory',
      )
      if (reason !== null) continue
    }
    deletedPaths.push(path)
  }
  const fingerprint = casTreeFingerprint(currentFiles)

  // The v3 check is read-only: an unchanged tree stops here without a plan,
  // upload or apply. A server without the route falls through to the v2 path.
  let editedPaths = new Set<string>()
  if (fast !== undefined) {
    try {
      const answer = await fast.check(
        fingerprint,
        changedPaths.length <= 1024 ? changedPaths : undefined,
        `cas-check-${fingerprint}`,
      )
      editedPaths = new Set(answer.editedPaths)
      const additionsToVerify = new Set<string>(
        changedPaths.filter((path) => !old.has(path) && editedPaths.has(path)),
      )
      if (additionsToVerify.size > 0 && readPlainLocalAdditions !== undefined) {
        const plainAdditions = await readPlainLocalAdditions()
        editedPaths = new Set(
          [...editedPaths].filter(
            (path) => !additionsToVerify.has(path) || !plainAdditions.has(path),
          ),
        )
      }
      if (answer.state === 'unchanged') {
        await saveHostedBaseline(context, snapshotEntries(source), options.now)
        await rm(resendPath, { force: true })
        // The box holds this very tree, though the saved one may be older.
        if (previous !== undefined)
          await writeSentEntries(sentPath, entriesSince(old, current, excludedPaths))
        options.onProgress?.({ phase: 'complete', uploadedBlobs: 0, uploadedBytes: 0 })
        return unchangedView(context, previous === undefined)
      }
    } catch (error) {
      if (error instanceof OcboxError && error.code === 'SYNC_CONFLICT')
        throw pushServerConflict(error, changedPaths, editedPaths)
      if (
        !(error instanceof OcboxError) ||
        error.code !== 'CAPABILITY_UNSUPPORTED' ||
        isCliOutdatedError(error)
      )
        throw error
    }
  }

  // The check names the box-side edits; a local change to one of them would overwrite it.
  const both = changedPaths.filter(
    (path) => editedPaths.has(path) && !settled.has(path) && !excludedPaths.has(path),
  )
  if (both.length > 0) {
    const bothSet = new Set<string>(both)
    const changedSet = new Set<string>(changedPaths)
    const excludedSet = new Set<string>(excludedPaths)
    throw bothChangedError(
      both,
      changedPaths.filter((path) => !bothSet.has(path) && !excludedPaths.has(path)),
      [...editedPaths]
        .filter((path) => !changedSet.has(path) && !excludedSet.has(path))
        .sort(comparePathString),
    )
  }

  const removedPaths = [...deletedPaths, ...strays].sort()
  const deletions = removedPaths.map((path) => ({
    side: 'remote',
    kind: old.get(path)?.type ?? 'file',
    path,
  }))
  if (
    deletions.length &&
    (!options.delete || (!options.yes && (!options.interactive || !(await options.confirm()))))
  ) {
    throw syncConflictError({
      message: `Removing previously synced paths requires --delete and confirmation (or --yes): ${listConflictPaths(removedPaths)}`,
      paths: removedPaths,
      conflicts: removedPaths.map((path) => ({
        path,
        kind: 'deletion',
        sides: ['local'],
      })),
      nextStep: 'ocbox sync push --delete --yes',
    })
  }

  await prepareCasDirectory(cache)
  const snapshot = await buildCasSnapshot(context.localRoot, cache, source, pending ?? previous)
  const files = snapshot.pages.flatMap((p) => p.files),
    currentSnapshot = new Map(files.map((f) => [f.path, f]))
  // Pending identity survives response loss only when the current pages are identical.
  if (
    pending &&
    Date.now() - pending.createdAt < 45 * 60_000 &&
    JSON.stringify(snapshot.manifest.pageHashes) === JSON.stringify(pending.manifest.pageHashes)
  ) {
    snapshot.manifest.syncId = pending.manifest.syncId
    snapshot.createdAt = pending.createdAt
  }
  await writeCasState(pendingPath, snapshot)
  options.onProgress?.({ phase: 'prepared', files: files.length, pages: snapshot.pages.length })

  // A local change that fits one v3 delta request takes the fast apply. A box
  // with no applied record refuses it with manifest_invalid, so fall back to
  // the full v2 cycle instead of failing the push.
  // Only the full cycle removes a file the box's record does not know.
  if (
    fast !== undefined &&
    previous !== undefined &&
    changedPaths.length > 0 &&
    strays.length === 0
  ) {
    const changedFiles = changedPaths
      .map((path) => currentSnapshot.get(path))
      .filter((file): file is CasFile => file !== undefined)
    const blobByHash = new Map(
      snapshot.pages.flatMap((page) => page.blobs).map((blob) => [blob.hash, blob]),
    )
    const needed = new Map<string, CasBlob>()
    for (const file of changedFiles)
      if (file.type === 'file')
        for (const part of file.parts) {
          const blob = blobByHash.get(part.hash)
          if (blob !== undefined) needed.set(blob.hash, blob)
        }
    const blobs = [...needed.values()]
    const requestBytes = Buffer.byteLength(
      JSON.stringify({
        version: 3,
        fingerprint,
        files: changedFiles,
        blobs,
        deletedPaths,
      }),
    )
    if (
      changedFiles.length <= 512 &&
      deletedPaths.length <= 1024 &&
      blobs.length <= CAS_LIMITS.maxBlobs &&
      requestBytes <= CAS_LIMITS.maxPageBytes + 32_768
    ) {
      try {
        const result = await fastApplyCasSnapshot(
          { fingerprint, files: changedFiles, blobs, deletedPaths },
          cache,
          fast,
          { signal: context.signal, onProgress: options.onProgress },
        )
        await writeCasState(statePath, snapshot)
        await rm(sentPath, { force: true })
        await rm(pendingPath, { force: true })
        await rm(resendPath, { force: true })
        await saveHostedBaseline(context, snapshotEntries(source), options.now)
        return {
          schemaVersion: 1,
          mode: 'push',
          sessionId: context.sessionId,
          firstSync: previous === undefined,
          additions: changedFiles
            .filter((file) => !old.has(file.path))
            .map((file) => ({ side: 'local', kind: file.type, path: file.path })),
          modifications: changedFiles
            .filter((file) => old.has(file.path))
            .map((file) => ({ side: 'local', kind: file.type, path: file.path })),
          deletions,
          renames: [],
          conflicts: [],
          operations: [],
          blocked: [],
          collisions: [],
          excluded: [],
          requiresDeletionApproval: deletions.length > 0,
          applied: true,
          baselineUpdated: true,
          operationId: null,
          uploadedFiles: changedFiles
            .filter((file) => file.type === 'file')
            .map((file) => file.path),
          uploadedFileBytes: changedFiles
            .filter((file) => file.type === 'file')
            .reduce((total, file) => total + file.size, 0),
          uploadedBlobs: result.uploadedBlobs,
          uploadedBytes: result.uploadedBytes,
          ...(result.boxFingerprint === undefined ? {} : { boxFingerprint: result.boxFingerprint }),
          protocolVersion: 2,
        }
      } catch (error) {
        if (error instanceof OcboxError && error.code === 'SYNC_CONFLICT')
          throw pushServerConflict(error, changedPaths, editedPaths)
        const fallback =
          (error instanceof OcboxError && error.code === 'SYNC_INTEGRITY') ||
          (error instanceof OcboxError &&
            error.code === 'CAPABILITY_UNSUPPORTED' &&
            !isCliOutdatedError(error))
        if (!fallback) throw error
      }
    }
  }

  let result: Awaited<ReturnType<typeof syncCasSnapshot>>
  try {
    result = await syncCasSnapshot(snapshot, cache, transport, {
      signal: context.signal,
      onProgress: options.onProgress,
    })
  } catch (error) {
    if (context.signal?.aborted)
      throw casError('OPERATION_CANCELLED', 'Source sync was cancelled; rerun push to resume')
    if (error instanceof CasPlanRefused) await rm(pendingPath, { force: true })
    if (error instanceof OcboxError && error.code === 'SYNC_CONFLICT')
      throw pushServerConflict(error, changedPaths, editedPaths)
    if (error instanceof OcboxError) throw error
    throw casError('SYNC_FAILED', 'Source sync was interrupted; rerun push to resume')
  }
  await writeCasState(statePath, snapshot)
  await rm(sentPath, { force: true })
  await rm(pendingPath, { force: true })
  await rm(resendPath, { force: true })
  await saveHostedBaseline(context, snapshotEntries(source), options.now)
  const changed = files.filter((f) => {
    const before = old.get(f.path)
    return JSON.stringify(before) !== JSON.stringify(f)
  })
  return {
    schemaVersion: 1,
    mode: 'push',
    sessionId: context.sessionId,
    firstSync: !previous,
    additions: changed
      .filter((f) => !old.has(f.path))
      .map((f) => ({ side: 'local', kind: f.type, path: f.path })),
    modifications: changed
      .filter((f) => old.has(f.path))
      .map((f) => ({ side: 'local', kind: f.type, path: f.path })),
    deletions,
    renames: [],
    conflicts: [],
    operations: [],
    blocked: [],
    collisions: [],
    excluded: [],
    requiresDeletionApproval: deletions.length > 0,
    applied: true,
    baselineUpdated: true,
    operationId: result.planId,
    uploadedFiles: changed.filter((f) => f.type === 'file').map((f) => f.path),
    uploadedFileBytes: changed
      .filter((f) => f.type === 'file')
      .reduce((total, file) => total + file.size, 0),
    uploadedBlobs: result.uploadedBlobs,
    uploadedBytes: result.uploadedBytes,
    protocolVersion: 2,
  }
}
