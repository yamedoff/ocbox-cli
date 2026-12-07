import { errorMessage } from '../errors.js'
import {
  OWNED_PERMISSION_ALLOW,
  collectDenyAskRules,
  hasManagedHookLock,
  permissionRulesOverlap,
} from './settings-model.js'
import { parseSettingsJson } from './settings-model.js'
import type {
  AdapterScope,
  ClaudeSettingsLayout,
  ClaudeSettingsSource,
} from './settings-sources.js'
import {
  precedenceRank,
  resolveClaudeSettingsSources,
  scopeToSourceKind,
} from './settings-sources.js'
import type { PlannerFileAccess } from './planner-contract.js'

interface PolicyLock {
  readonly kind: ClaudeSettingsSource
  readonly path: string
}

interface PolicyShadow {
  readonly kind: ClaudeSettingsSource
  readonly path: string
  readonly rule: string
  readonly polarity: 'deny' | 'ask'
}

interface PolicySourceIssue {
  readonly kind: ClaudeSettingsSource
  readonly path: string
  readonly message: string
  readonly atOrAboveTarget: boolean
}

interface PolicyEvaluation {
  readonly locks: readonly PolicyLock[]
  readonly shadowing: readonly PolicyShadow[]
  readonly deny: readonly string[]
  readonly ask: readonly string[]
  readonly issues: readonly PolicySourceIssue[]
}
export function describePolicyIssue(issue: PolicySourceIssue): string {
  const rank = issue.atOrAboveTarget ? 'at or above target' : 'below target'
  return `${issue.kind} (${issue.path}, ${rank}): ${issue.message}`
}

export async function evaluatePolicy(
  files: PlannerFileAccess,
  layout: ClaudeSettingsLayout,
  scope: AdapterScope,
): Promise<PolicyEvaluation> {
  const targetRank = precedenceRank(scopeToSourceKind(scope))
  const sources = resolveClaudeSettingsSources(layout)
  const locks: PolicyLock[] = []
  const shadowing: PolicyShadow[] = []
  const deny: string[] = []
  const ask: string[] = []
  const issues: PolicySourceIssue[] = []
  for (const source of sources) {
    let raw: string | null
    try {
      raw = await files.readText(source.path)
    } catch (error) {
      issues.push({
        kind: source.kind,
        path: source.path,
        atOrAboveTarget: source.precedence <= targetRank,
        message: `unreadable: ${errorMessage(error)}`,
      })
      continue
    }
    if (raw === null) continue
    const parsed = parseSettingsJson(source.path, raw)
    if (parsed.issues.length > 0) {
      issues.push({
        kind: source.kind,
        path: source.path,
        atOrAboveTarget: source.precedence <= targetRank,
        message: parsed.issues.map((issue) => issue.message).join('; '),
      })
      continue
    }
    if (source.precedence <= targetRank && hasManagedHookLock(parsed.document)) {
      locks.push({ kind: source.kind, path: source.path })
    }
    const rules = collectDenyAskRules(parsed.document)
    for (const rule of rules.deny) {
      deny.push(rule)
      if (permissionRulesOverlap(rule, OWNED_PERMISSION_ALLOW)) {
        shadowing.push({ kind: source.kind, path: source.path, rule, polarity: 'deny' })
      }
    }
    for (const rule of rules.ask) {
      ask.push(rule)
      if (permissionRulesOverlap(rule, OWNED_PERMISSION_ALLOW)) {
        shadowing.push({ kind: source.kind, path: source.path, rule, polarity: 'ask' })
      }
    }
  }
  return { locks, shadowing, deny, ask, issues }
}

export function policySourceError(issues: readonly PolicySourceIssue[]): Error {
  return new Error(
    `Settings policy sources could not be read or validated; setup fails closed before writing (${issues
      .map(describePolicyIssue)
      .join('; ')}). Fix or remove the invalid source, then re-run setup.`,
  )
}

export function describeShadow(shadow: PolicyShadow): string {
  return `${shadow.polarity} "${shadow.rule}" from ${shadow.kind} (${shadow.path})`
}

export function managedLockError(locks: readonly PolicyLock[]): Error {
  return new Error(
    `Managed policy locks hooks or permission rules (allowManagedHooksOnly / allowManagedPermissionRulesOnly) in ${locks
      .map((lock) => `${lock.kind} (${lock.path})`)
      .join(', ')}. Setup refuses to weaken higher policy; ask the workspace administrator.`,
  )
}

export function shadowedRouterError(shadowing: readonly PolicyShadow[]): Error {
  const rules = shadowing.map(describeShadow).join(', ')
  return new Error(
    `A deny/ask rule from a settings source shadows the owned router (${rules}). Claude Code unions deny/ask rules across all settings sources and evaluates them before the allow, so setup fails closed rather than installing a hook that would execute remotely before the deny/ask is evaluated.`,
  )
}

export function protectedRulesError(rules: readonly string[]): Error {
  return new Error(
    `Higher-precedence policy or container conflicts protect the owned router (${rules.join(', ')}). Setup fails closed rather than weakening higher policy or overwriting user containers.`,
  )
}
