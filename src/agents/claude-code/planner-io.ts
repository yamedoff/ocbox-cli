import { lstat, realpath } from 'node:fs/promises'
import { errorCode, errorMessage } from '../errors.js'
import { SessionIdSchema } from '../../contracts.js'
import { ClaudeCodeAdapterError } from './errors.js'
import { planRemove as planRemoveEntries } from './merge.js'
import { assertSettingsPathWithinRoot, ClaudeSettingsPathBoundaryError } from './path-boundary.js'
import type { PlannerFileAccess } from './planner-contract.js'
import type { ClaudeSettingsDocument } from './settings-model.js'
import { parseSettingsJson } from './settings-model.js'
import { readTextIfPresent, removePathIfPresent, writeFileAtomic } from './store.js'

export function stableStringify(document: ClaudeSettingsDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`
}

function sessionIssueMessage(sessionId: string): string {
  return `Selected Session "${sessionId}" is not a valid Session ID (expected a UUID or ULID); run "ocbox ls" and re-run with a real --session value`
}

export function canonicalSessionId(sessionId: string | null): string | null {
  if (sessionId === null) return null
  const parsed = SessionIdSchema.safeParse(sessionId)
  if (!parsed.success) throw new Error(sessionIssueMessage(sessionId))
  return parsed.data
}

interface CanonicalSession {
  readonly sessionId: string | null
  readonly issue: string | null
}

export function canonicalSessionIdSafely(sessionId: string | null): CanonicalSession {
  if (sessionId === null) return { sessionId: null, issue: null }
  const parsed = SessionIdSchema.safeParse(sessionId)
  return parsed.success
    ? { sessionId: parsed.data, issue: null }
    : { sessionId: null, issue: sessionIssueMessage(sessionId) }
}

interface ReconstructedOwnership {
  readonly baseDocument: ClaudeSettingsDocument
  readonly createdPointers: readonly string[]
  readonly createdFile: boolean
}

export function reconstructOwnedBase(document: ClaudeSettingsDocument): ReconstructedOwnership {
  const removal = planRemoveEntries(document, [], { pruneEmptiedOwned: true })
  return {
    baseDocument: removal.document,
    createdPointers: removal.prunedPointers,
    createdFile: Object.keys(removal.document).length === 0,
  }
}

export async function rollbackTarget(
  files: PlannerFileAccess,
  targetPath: string,
  baseRaw: string | null,
  failure: unknown,
): Promise<never> {
  try {
    if (baseRaw === null) {
      if (files.removePath !== undefined) await files.removePath(targetPath)
    } else {
      await files.writeText(targetPath, baseRaw)
    }
  } catch (rollbackError) {
    throw new ClaudeCodeAdapterError(
      'ROLLBACK_FAILED',
      `${errorMessage(failure)} Rollback also failed: ${errorMessage(rollbackError)}`,
      'Restore the target from its backup before retrying.',
    )
  }
  throw failure
}

export async function assertTargetBoundary(
  files: PlannerFileAccess,
  targetPath: string,
): Promise<void> {
  if (files.realpath === undefined) return
  await assertSettingsPathWithinRoot(targetPath, files.realpath, files.lstat)
}

export function wrapTargetWriteError(targetPath: string, error: unknown): unknown {
  const code = errorCode(error)
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') {
    return new ClaudeSettingsPathBoundaryError(
      `Refusing to write "${targetPath}": the settings path could not be resolved (${code}), which indicates a dangling or unsupported symlink, junction, or reparse point.`,
    )
  }
  return error
}

export async function loadDocument(
  files: PlannerFileAccess,
  path: string,
): Promise<{
  readonly raw: string | null
  readonly document: ClaudeSettingsDocument
  readonly issues: string[]
}> {
  const raw = await files.readText(path)
  const parsed = parseSettingsJson(path, raw)
  return { raw, document: parsed.document, issues: parsed.issues.map((issue) => issue.message) }
}

export function liveFileAccess(): PlannerFileAccess {
  return {
    readText: readTextIfPresent,
    writeText: writeFileAtomic,
    removePath: removePathIfPresent,
    realpath,
    lstat,
  }
}
