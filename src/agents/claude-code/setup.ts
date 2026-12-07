import { planMerge, sha256Json } from './merge.js'
import {
  assertTargetBoundary,
  canonicalSessionId,
  loadDocument,
  reconstructOwnedBase,
  rollbackTarget,
  stableStringify,
  wrapTargetWriteError,
} from './planner-io.js'
import type { PlannerOptions, SetupResult } from './planner-contract.js'
import {
  managedLockError,
  policySourceError,
  protectedRulesError,
  shadowedRouterError,
} from './policy.js'
import { evaluatePolicy } from './policy.js'
import { hashDocument, manifestPathForTarget, parseManifestContent } from './store.js'
import type { OwnedManifest } from './store.js'
import { backupPathForTarget } from './store.js'
import { targetPathForScope } from './settings-sources.js'
import { gateClaudeVersion, PINNED_CLAUDE_CODE_VERSION } from './version.js'

export async function planSetup(options: PlannerOptions): Promise<SetupResult> {
  const gate = gateClaudeVersion(options.claudeVersionRaw)
  if (!gate.supported) throw new Error(gate.remediation)
  const sessionId = canonicalSessionId(options.sessionId)
  const targetPath = targetPathForScope(options.layout, options.scope)
  await assertTargetBoundary(options.files, targetPath)
  const current = await loadDocument(options.files, targetPath)
  if (current.issues.length > 0) {
    throw new Error(`Target settings failed validation: ${current.issues.join('; ')}`)
  }
  const policy = await evaluatePolicy(options.files, options.layout, options.scope)
  if (policy.issues.length > 0) throw policySourceError(policy.issues)
  if (policy.locks.length > 0) throw managedLockError(policy.locks)
  if (policy.shadowing.length > 0) throw shadowedRouterError(policy.shadowing)
  const manifestPath = manifestPathForTarget(targetPath)
  const existingManifest = parseManifestContent(await options.files.readText(manifestPath))
  const merged = planMerge(current.document, sessionId, {
    higherDeny: policy.deny,
    higherAsk: policy.ask,
  })
  if (merged.protectedRules.length > 0) throw protectedRulesError(merged.protectedRules)
  const alreadyOwned = merged.ownedHookPresent || merged.ownedPermissionPresent
  if (merged.alreadyApplied) {
    if (existingManifest !== null) {
      return {
        status: 'already-applied',
        targetPath,
        backupPath: null,
        manifestPath,
        sessionId,
        pinnedVersion: PINNED_CLAUDE_CODE_VERSION,
        protectedRules: merged.protectedRules,
      }
    }
    const healedAt = options.files.now?.() ?? new Date()
    const reconstructed = reconstructOwnedBase(current.document)
    const healedManifest: OwnedManifest = {
      adapter: 'claude-code',
      pinnedVersion: PINNED_CLAUDE_CODE_VERSION,
      targetPath,
      baseHash: sha256Json(reconstructed.baseDocument),
      appliedHash: hashDocument(current.document),
      desiredHash: hashDocument(current.document),
      sessionId,
      updatedAt: healedAt.toISOString(),
      backupPath: null,
      createdPointers: reconstructed.createdPointers,
      protectedRules: merged.protectedRules,
      createdFile: reconstructed.createdFile,
    }
    await options.files.writeText(manifestPath, `${JSON.stringify(healedManifest, null, 2)}\n`)
    return {
      status: 'already-applied',
      targetPath,
      backupPath: null,
      manifestPath,
      sessionId,
      pinnedVersion: PINNED_CLAUDE_CODE_VERSION,
      protectedRules: merged.protectedRules,
    }
  }
  const now = options.files.now?.() ?? new Date()
  const currentBaseHash = sha256Json(current.document)
  let backupPath: string | null = existingManifest?.backupPath ?? null
  if (backupPath !== null && (await options.files.readText(backupPath)) === null) {
    backupPath = null
  }
  let baseHash: string
  let carriedPointers: readonly string[]
  let createdFile: boolean
  if (existingManifest !== null) {
    baseHash = existingManifest.baseHash
    carriedPointers = existingManifest.createdPointers
    createdFile = existingManifest.createdFile
  } else if (alreadyOwned) {
    const reconstructed = reconstructOwnedBase(current.document)
    baseHash = sha256Json(reconstructed.baseDocument)
    carriedPointers = reconstructed.createdPointers
    createdFile = reconstructed.createdFile
    backupPath = null
  } else {
    baseHash = currentBaseHash
    carriedPointers = []
    createdFile = current.raw === null
  }
  if (
    backupPath === null &&
    current.raw !== null &&
    (existingManifest === null ? !alreadyOwned : existingManifest.baseHash === currentBaseHash)
  ) {
    backupPath = backupPathForTarget(targetPath, now)
    await options.files.writeText(backupPath, current.raw)
  }
  const nextManifest: OwnedManifest = {
    adapter: 'claude-code',
    pinnedVersion: PINNED_CLAUDE_CODE_VERSION,
    targetPath,
    baseHash,
    appliedHash: hashDocument(merged.document),
    desiredHash: hashDocument(merged.document),
    sessionId,
    updatedAt: now.toISOString(),
    backupPath,
    createdPointers: [...new Set([...carriedPointers, ...merged.createdPointers])],
    protectedRules: merged.protectedRules,
    createdFile,
  }
  try {
    await options.files.writeText(targetPath, stableStringify(merged.document))
  } catch (error) {
    await rollbackTarget(
      options.files,
      targetPath,
      current.raw,
      wrapTargetWriteError(targetPath, error),
    )
  }
  try {
    await options.files.writeText(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`)
  } catch (error) {
    await rollbackTarget(options.files, targetPath, current.raw, error)
  }
  return {
    status: 'applied',
    targetPath,
    backupPath,
    manifestPath,
    sessionId,
    pinnedVersion: PINNED_CLAUDE_CODE_VERSION,
    protectedRules: merged.protectedRules,
  }
}
