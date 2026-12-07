import { errorMessage } from '../errors.js'
import { CAPABILITY_MATRIX, ROUTING_AID_NOTICE } from './capabilities.js'
import { planMerge, sha256Json } from './merge.js'
import { canonicalSessionIdSafely, loadDocument, assertTargetBoundary } from './planner-io.js'
import { describePolicyIssue, describeShadow, evaluatePolicy } from './policy.js'
import { collectDenyAskRules, OWNED_PERMISSION_ALLOW, parseSettingsJson } from './settings-model.js'
import {
  manifestPathForTarget,
  MANIFEST_FILENAME,
  hashDocument,
  parseManifestContent,
} from './store.js'
import { targetPathForScope } from './settings-sources.js'
import { gateClaudeVersion } from './version.js'
import type { DoctorFinding, PlannerOptions, DoctorResult } from './planner-contract.js'

export async function planDoctor(options: PlannerOptions): Promise<DoctorResult> {
  const findings: DoctorFinding[] = []
  const gate = gateClaudeVersion(options.claudeVersionRaw)
  findings.push({
    check: 'executable-version',
    ok: gate.supported,
    detail: gate.supported
      ? `claude ${gate.installed} matches pinned ${gate.pinned}`
      : gate.remediation,
  })
  const targetPath = targetPathForScope(options.layout, options.scope)
  await assertTargetBoundary(options.files, targetPath)
  const ordered: Array<{ readonly source: string; readonly path: string | null }> = [
    { source: 'managed', path: options.layout.managedSettingsPath },
    ...options.layout.explicitSettingsPaths.map((path) => ({ source: 'explicit', path })),
    { source: 'local-project', path: options.layout.localProjectSettingsPath },
    { source: 'shared-project', path: options.layout.sharedProjectSettingsPath },
    { source: 'user', path: options.layout.userSettingsPath },
  ]
  let corrupt = false
  for (const entry of ordered) {
    if (entry.path === null) {
      findings.push({
        check: `settings-${entry.source}`,
        ok: true,
        detail: `${entry.source} source has no path on this platform`,
      })
      continue
    }
    let raw: string | null
    try {
      raw = await options.files.readText(entry.path)
    } catch (error) {
      corrupt = true
      findings.push({
        check: `settings-${entry.source}`,
        ok: false,
        detail: `${entry.source} unreadable at ${entry.path}: ${errorMessage(error)}`,
      })
      continue
    }
    if (raw === null) {
      findings.push({
        check: `settings-${entry.source}`,
        ok: true,
        detail: `${entry.source} absent at ${entry.path}`,
      })
      continue
    }
    const parsed = parseSettingsJson(entry.path, raw)
    if (parsed.issues.length > 0) {
      corrupt = true
      findings.push({
        check: `settings-${entry.source}`,
        ok: false,
        detail: `${entry.source} invalid: ${parsed.issues.map((issue) => issue.message).join('; ')}`,
      })
    } else {
      const { deny, ask } = collectDenyAskRules(parsed.document)
      findings.push({
        check: `settings-${entry.source}`,
        ok: true,
        detail: `${entry.source} parses; deny=${deny.length} ask=${ask.length}; deny-first precedence preserved`,
      })
    }
  }
  const policy = await evaluatePolicy(options.files, options.layout, options.scope)
  findings.push({
    check: 'policy-sources',
    ok: policy.issues.length === 0,
    detail:
      policy.issues.length === 0
        ? 'all policy-bearing settings sources are readable and schema-valid'
        : `setup fails closed because a policy-bearing settings source cannot be read or validated: ${policy.issues
            .map(describePolicyIssue)
            .join('; ')}`,
  })
  const lockedSources = policy.locks.map((lock) => `${lock.kind} (${lock.path})`).join(', ')
  const shadowingRules = policy.shadowing.map(describeShadow).join(', ')
  if (policy.locks.length > 0) {
    findings.push({
      check: 'managed-lock',
      ok: false,
      detail: `managed policy locks hooks/permissions (allowManagedHooksOnly / allowManagedPermissionRulesOnly) in ${lockedSources}; setup stays blocked until a workspace administrator relaxes the lock`,
    })
  } else {
    findings.push({
      check: 'managed-lock',
      ok: true,
      detail:
        'no allowManagedHooksOnly/allowManagedPermissionRulesOnly lock in sources at or above target precedence',
    })
  }
  if (policy.shadowing.length > 0) {
    findings.push({
      check: 'higher-policy-shadow',
      ok: false,
      detail: `deny/ask rules from settings sources shadow the owned router (${shadowingRules}); setup fails closed because the PreToolUse hook runs before local permission evaluation and deny/ask are unioned across sources, so an administrator must remove or narrow the rule`,
    })
  } else {
    findings.push({
      check: 'higher-policy-shadow',
      ok: true,
      detail:
        'no deny/ask rule from any settings source shadows the owned router (deny/ask are unioned across all sources)',
    })
  }
  let installedSessionId: string | null = null
  let sessionMismatch = false
  const canonical = canonicalSessionIdSafely(options.sessionId)
  const sessionId = canonical.sessionId
  const current = await loadDocument(options.files, targetPath)
  if (current.issues.length > 0) {
    findings.push({
      check: 'owned-entries',
      ok: false,
      detail: `target invalid: ${current.issues.join('; ')}`,
    })
  } else {
    const merged = planMerge(current.document, sessionId)
    installedSessionId = merged.installedSessionId
    sessionMismatch = merged.ownedHookPresent && merged.installedSessionId !== sessionId
    const manifestPath = manifestPathForTarget(targetPath)
    const manifestRaw = await options.files.readText(manifestPath)
    if (merged.ownedHookPresent && merged.ownedPermissionPresent) {
      findings.push({
        check: 'owned-entries',
        ok: true,
        detail: `owned PreToolUse Bash hook and ${OWNED_PERMISSION_ALLOW} rule present under the hooks key at ${targetPath}`,
      })
      if (manifestRaw === null) {
        findings.push({
          check: 'manifest',
          ok: false,
          detail: `owned manifest missing at ${manifestPath}`,
        })
      } else {
        findings.push({
          check: 'manifest',
          ok: true,
          detail: `owned manifest present at ${manifestPath}`,
        })
        const manifest = parseManifestContent(manifestRaw)
        if (manifest === null) {
          findings.push({
            check: 'drift',
            ok: false,
            detail: `manifest at ${manifestPath} is corrupt; back up target before repairing`,
          })
        } else if (
          manifest.baseHash !== sha256Json(current.document) &&
          manifest.appliedHash !== hashDocument(current.document)
        ) {
          findings.push({
            check: 'drift',
            ok: false,
            detail:
              'target differs from both manifest base and applied snapshots; user edits preserved, run remove for a three-way repair plan',
          })
        } else if (manifest.appliedHash !== hashDocument(current.document)) {
          findings.push({
            check: 'drift',
            ok: false,
            detail: 'owned entries changed after apply; repair plan available via remove',
          })
        } else {
          findings.push({
            check: 'drift',
            ok: true,
            detail: 'target matches the applied manifest snapshot',
          })
        }
      }
    } else if (!merged.ownedHookPresent && !merged.ownedPermissionPresent) {
      findings.push({
        check: 'owned-entries',
        ok: true,
        detail: `owned entries absent at ${targetPath}; adapter reports a removed state`,
      })
      findings.push({
        check: 'manifest',
        ok: true,
        detail:
          manifestRaw === null
            ? `no owned manifest at ${manifestPath}; adapter is removed`
            : `stale manifest at ${manifestPath} with no owned entries; treated as removed`,
      })
    } else {
      findings.push({
        check: 'owned-entries',
        ok: false,
        detail: `partial adapter state at ${targetPath} (${merged.ownedHookPresent ? 'hook present, permission missing' : 'permission present, hook missing'}); run setup or remove`,
      })
      findings.push({
        check: 'manifest',
        ok: manifestRaw !== null,
        detail:
          manifestRaw === null
            ? `owned manifest missing at ${manifestPath}`
            : `owned manifest present at ${manifestPath}`,
      })
    }
  }
  const sessionIssue = canonical.issue
  const sessionSelected = sessionId !== null
  findings.push({
    check: 'session',
    ok: sessionIssue === null && sessionSelected && !sessionMismatch,
    detail:
      sessionIssue !== null
        ? sessionIssue
        : !sessionSelected
          ? 'no usable selected Session; covered Bash calls fail closed (blocked, exit 2) until a Session is selected'
          : sessionMismatch
            ? `installed adapter routes through Session ${installedSessionId ?? '(none)'}, not the selected ${sessionId}; run remove then setup to change Sessions`
            : `selected Session ${sessionId}; covered Bash calls route through ocbox exec`,
  })
  findings.push({
    check: 'routing-boundary',
    ok: true,
    detail:
      'covered: Bash via PreToolUse + explicit ocbox sync. uncovered stays local: Edit/Write/Read/Glob/Grep/WebFetch/WebSearch/MCP/subagents/IDE. See capabilityMatrix.',
  })
  if (corrupt) {
    findings.push({
      check: 'corruption',
      ok: false,
      detail: `settings corruption detected; never edit ${MANIFEST_FILENAME} by hand`,
    })
  }
  const ok = findings.every((finding) => finding.ok || finding.check === 'routing-boundary')
  return {
    ok,
    targetPath,
    findings,
    capabilityMatrix: CAPABILITY_MATRIX,
    notice: ROUTING_AID_NOTICE,
  }
}
