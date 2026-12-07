import type { CodexJsonValue } from './document.js'
import { deepEqual, sha256 } from './document.js'
import type { CodexHookEvent, CodexHookFragment, CodexHookRepresentation } from './hooks.js'
import type { LegacyCodexManifest } from './legacy.js'
import type { CodexManifest } from './manifest.js'
import type { CodexLayer, CodexPaths } from './paths.js'

export type CodexPlanStatus =
  | 'installed'
  | 'unchanged'
  | 'removed'
  | 'not-installed'
  | 'repair-required'
  | 'skipped-untrusted-project'

export interface SetupPlanInput {
  readonly versionText: string
  readonly layer: CodexLayer
  readonly trustLevel: string | null
  readonly sessionId: string | null | undefined
  readonly sessionRecorded?: boolean | undefined
  readonly allowUnverifiedSchema?: boolean | undefined
  readonly paths: CodexPaths
  readonly baseTomlText: string | null
  readonly baseHooksText: string | null
  readonly ocboxBin?: string | undefined
  readonly timestamp?: string | undefined
  readonly preferredRepresentation?: CodexHookRepresentation | undefined
  readonly manifest?: CodexManifest | null | undefined
  readonly legacyManifest?: LegacyCodexManifest | null | undefined
}

export interface PlannedFileChange {
  readonly file: string
  readonly kind: 'toml-merge' | 'hooks-write' | 'config' | 'hooks' | 'manifest'
  readonly before: string | null
  readonly after: string | null
  readonly representation: string
  readonly backupPath: string | null
  readonly existedBefore: boolean
}

export interface SetupPlan {
  readonly ok: boolean
  readonly detectedVersion: string | null
  readonly layer: CodexLayer
  readonly configFile: string
  readonly hooksFile: string
  readonly projectTrusted: boolean | null
  readonly errors: readonly string[]
  readonly warnings: readonly string[]
  readonly changes: readonly PlannedFileChange[]
  readonly alreadyApplied: boolean
  readonly liveBlocker: string
  readonly status: CodexPlanStatus | 'failed'
  readonly drift: CodexDriftReport | null
  readonly repairs: readonly CodexRepairEntry[]
  readonly manifest: CodexManifest | null
  readonly idempotent: boolean
}

export type CodexFileDriftStatus = 'unchanged' | 'modified' | 'missing' | 'created'

export type CodexFragmentDriftStatus = 'intact' | 'missing' | 'modified'

export interface CodexFragmentDrift {
  readonly id: string
  readonly event: CodexHookEvent
  readonly matcher: string | null
  readonly status: CodexFragmentDriftStatus
  readonly recorded: CodexJsonValue
  readonly current: CodexJsonValue | null
}

export interface CodexDriftReport {
  readonly representation: CodexHookRepresentation
  readonly fragments: readonly CodexFragmentDrift[]
  readonly config: CodexFileDriftStatus
  readonly hooks: CodexFileDriftStatus
  readonly drifted: boolean
}

export interface DriftReport {
  readonly status: 'clean' | 'drifted' | 'corrupted' | 'missing' | 'no-manifest'
  readonly details: readonly string[]
}

export type CodexRepairReason =
  | 'user-modified-owned-fragment'
  | 'duplicated-representation'
  | 'orphaned-owned-fragment'
  | 'legacy-orphaned-fragment'

export interface CodexRepairEntry {
  readonly reason: CodexRepairReason
  readonly id: string
  readonly event: CodexHookEvent
  readonly matcher: string | null
  readonly recorded: CodexJsonValue
  readonly current: CodexJsonValue
  readonly desired: CodexJsonValue | null
  readonly preserved: true
}

export interface RemovePlanInput {
  readonly manifest: CodexManifest | null
  readonly legacyManifest?: LegacyCodexManifest | null | undefined
  readonly layer?: CodexLayer | undefined
  readonly configFile?: string | null | undefined
  readonly hooksFile?: string | null | undefined
  readonly currentTomlText: string | null
  readonly currentHooksText: string | null
  readonly originalTomlText: string | null
  readonly originalHooksText: string | null
}

export interface RemoveFileAction {
  readonly file: string
  readonly action: 'restore' | 'strip-owned' | 'delete' | 'preserve-and-plan' | 'noop'
  readonly after: string | null
  readonly preservedCopy: string | null
  readonly detail: string
  readonly backupPath: string | null
}

export interface RemovePlan {
  readonly ok: boolean
  readonly actions: readonly RemoveFileAction[]
  readonly repairSteps: readonly string[]
  readonly warnings: readonly string[]
  readonly status: CodexPlanStatus | 'failed'
  readonly repairs: readonly CodexRepairEntry[]
  readonly drift: CodexDriftReport | null
  readonly idempotent: boolean
}

export interface DoctorCheck {
  readonly id: string
  readonly status: 'ok' | 'warning' | 'fail'
  readonly summary: string
  readonly remediation: string | null
}

export interface DoctorInput {
  readonly versionText: string
  readonly tomlText: string | null
  readonly hooksText: string | null
  readonly manifest: CodexManifest | null
  readonly legacyManifest?: LegacyCodexManifest | null | undefined
  readonly trustLevel: string | null
  readonly sessionId: string | null | undefined
  readonly sessionRecorded: boolean
  readonly environment: Readonly<Record<string, string | undefined>>
}

export interface ThreeWayRepair {
  readonly recorded: CodexJsonValue
  readonly current: CodexJsonValue | null
  readonly desired: CodexJsonValue | null
  readonly action: 'already-desired' | 'take-desired' | 'recreate' | 'preserve-both'
}

export function computeThreeWayRepair(
  recorded: CodexJsonValue,
  current: CodexJsonValue | null,
  desired: CodexJsonValue | null,
): ThreeWayRepair {
  if (current === null) return { recorded, current, desired, action: 'recreate' }
  if (desired !== null && deepEqual(current, desired)) {
    return { recorded, current, desired, action: 'already-desired' }
  }
  if (deepEqual(current, recorded)) {
    return { recorded, current, desired, action: 'take-desired' }
  }
  return { recorded, current, desired, action: 'preserve-both' }
}

export function contentSha256(content: string | null): string | null {
  return content === null ? null : sha256(content)
}
