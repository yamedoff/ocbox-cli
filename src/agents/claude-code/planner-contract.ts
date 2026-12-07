import type { CAPABILITY_MATRIX } from './capabilities.js'
import type { AdapterScope, ClaudeSettingsLayout } from './settings-sources.js'
import type { PINNED_CLAUDE_CODE_VERSION } from './version.js'

export interface PlannerFileAccess {
  readonly readText: (path: string) => Promise<string | null>
  readonly writeText: (path: string, content: string) => Promise<void>
  readonly removePath?: (path: string) => Promise<void>

  readonly realpath?: (path: string) => Promise<string>

  readonly lstat?: (path: string) => Promise<{ readonly isSymbolicLink: () => boolean }>
  readonly now?: () => Date
}

export interface PlannerOptions {
  readonly layout: ClaudeSettingsLayout
  readonly scope: AdapterScope
  readonly sessionId: string | null
  readonly claudeVersionRaw: string
  readonly files: PlannerFileAccess
}

export interface SetupResult {
  readonly status: 'applied' | 'already-applied'
  readonly targetPath: string
  readonly backupPath: string | null
  readonly manifestPath: string
  readonly sessionId: string | null
  readonly pinnedVersion: typeof PINNED_CLAUDE_CODE_VERSION
  readonly protectedRules: readonly string[]
}

export interface DoctorFinding {
  readonly check: string
  readonly ok: boolean
  readonly detail: string
}

export interface DoctorResult {
  readonly ok: boolean
  readonly targetPath: string
  readonly findings: readonly DoctorFinding[]
  readonly capabilityMatrix: typeof CAPABILITY_MATRIX
  readonly notice: string
}

export interface RemoveResult {
  readonly status: 'removed' | 'not-installed'
  readonly targetPath: string
  readonly repairPlan: readonly string[]
  readonly conflicts: readonly string[]
}
