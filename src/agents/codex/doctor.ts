import type { MutableDocument } from './document.js'
import { capabilityMatrix } from './capabilities.js'
import { parseHooksJsonDocument, parseTomlDocument } from './codec.js'
import { detectCodexDrift } from './drift.js'
import { CodexAdapterError } from './errors.js'
import { isRecursionGuardActive } from './hook-helper.js'
import { proveCodexHookContract } from './hook.js'
import { CODEX_HOOKS_TABLE_KEY, readHooksTable } from './hooks.js'
import { fragmentKey, ownedFragmentsInDocuments } from './ownership.js'
import type { DoctorCheck, DoctorInput } from './plan-contract.js'
import { checkCodexVersion, LIVE_E2E_BLOCKER } from './version.js'
import { validateHooksTable } from './schema.js'

export function codexDoctor(input: DoctorInput): {
  readonly checks: readonly DoctorCheck[]
  readonly matrix: ReturnType<typeof capabilityMatrix>
} {
  const checks: DoctorCheck[] = []
  const version = checkCodexVersion(input.versionText)
  checks.push({
    id: 'executable-version',
    status: version.status === 'supported' ? 'ok' : 'fail',
    summary:
      version.status === 'supported'
        ? `Codex ${version.detected} is supported.`
        : 'Codex version is not usable.',
    remediation: version.remediation,
  })
  let tomlDocument: MutableDocument | null = null
  let tomlCorrupted = false
  if (input.tomlText === null) {
    checks.push({
      id: 'config-parse',
      status: 'warning',
      summary: 'No Codex config file exists yet.',
      remediation: 'Run setup to create the owned fragments.',
    })
  } else {
    try {
      tomlDocument = parseTomlDocument(input.tomlText)
      checks.push({
        id: 'config-parse',
        status: 'ok',
        summary: 'Codex config parses.',
        remediation: null,
      })
    } catch (error) {
      if (!(error instanceof CodexAdapterError)) throw error
      tomlCorrupted = true
      checks.push({
        id: 'config-parse',
        status: 'fail',
        summary: 'Codex config is corrupted.',
        remediation: 'Restore from a timestamped backup, then re-run setup.',
      })
    }
  }
  let hooksDocument: MutableDocument | null = null
  let hooksCorrupted = false
  if (input.hooksText === null) {
    checks.push({
      id: 'hooks-parse',
      status: 'warning',
      summary: 'No Codex hooks file exists yet.',
      remediation: 'Run setup to create the owned hook entry.',
    })
  } else {
    try {
      hooksDocument = parseHooksJsonDocument(input.hooksText)
      checks.push({
        id: 'hooks-parse',
        status: 'ok',
        summary: 'Codex hooks file parses.',
        remediation: null,
      })
    } catch (error) {
      if (!(error instanceof CodexAdapterError)) throw error
      hooksCorrupted = true
      checks.push({
        id: 'hooks-parse',
        status: 'fail',
        summary: 'Codex hooks file is corrupted.',
        remediation: 'Restore from a timestamped backup, then re-run setup.',
      })
    }
  }
  if (input.tomlText !== null && !tomlCorrupted) {
    try {
      validateHooksTable(
        tomlDocument === null ? undefined : tomlDocument[CODEX_HOOKS_TABLE_KEY],
        'config.toml',
      )
      validateHooksTable(
        hooksDocument === null ? undefined : hooksDocument[CODEX_HOOKS_TABLE_KEY],
        'hooks.json',
      )
      const inline = tomlDocument !== null && readHooksTable(tomlDocument) !== null
      const external = hooksDocument !== null && readHooksTable(hooksDocument) !== null
      if (inline && external) {
        checks.push({
          id: 'hook-representation',
          status: 'warning',
          summary: 'Two hook representations exist in one layer.',
          remediation: 'Re-run setup to consolidate owned hooks into one representation.',
        })
      } else {
        checks.push({
          id: 'hook-representation',
          status: 'ok',
          summary: 'One hook representation per layer.',
          remediation: null,
        })
      }
    } catch (error) {
      checks.push({
        id: 'hook-representation',
        status: 'fail',
        summary: 'Hook schema is not recognized.',
        remediation:
          error instanceof CodexAdapterError
            ? `${error.message} ${error.remediation}`
            : 'Repair the config first.',
      })
    }
  }
  const discoveredOwned = ownedFragmentsInDocuments([tomlDocument, hooksDocument])
  const recordedKeys = new Set(
    (input.manifest?.fragments ?? []).map((fragment) => fragmentKey(fragment)),
  )
  const legacyKeys = new Set(
    (input.legacyManifest?.fragments ?? []).map((fragment) => fragmentKey(fragment)),
  )
  const orphans = discoveredOwned.filter(
    (fragment) =>
      !recordedKeys.has(fragmentKey(fragment)) && !legacyKeys.has(fragmentKey(fragment)),
  )
  if (orphans.length > 0) {
    checks.push({
      id: 'orphaned-hooks',
      status: 'warning',
      summary: `Found ${orphans.length} adapter-owned hook(s) that no manifest records.`,
      remediation:
        'Run `ocbox agent remove codex` to prune the orphaned fragments; user hooks are preserved.',
    })
  }
  if (input.manifest === null) {
    checks.push({
      id: 'owned-entries',
      status: 'warning',
      summary: 'No adapter manifest; setup has not been applied.',
      remediation: 'Run setup to record owned fragments.',
    })
  } else {
    const drift = detectCodexDrift(input.manifest, input.tomlText, input.hooksText)
    checks.push({
      id: 'owned-entries',
      status: drift.status === 'clean' ? 'ok' : drift.status === 'corrupted' ? 'fail' : 'warning',
      summary: `Owned fragments: ${drift.status}.`,
      remediation: drift.status === 'clean' ? null : 'Run remove to repair or re-run setup.',
    })
  }
  if (input.sessionId === null || input.sessionId === undefined || input.sessionId.length === 0) {
    checks.push({
      id: 'selected-session',
      status: 'fail',
      summary: 'No usable Session; covered calls fail closed.',
      remediation: 'Select a Session with `ocbox use <session>` or pass --session explicitly.',
    })
  } else if (!input.sessionRecorded) {
    checks.push({
      id: 'selected-session',
      status: 'fail',
      summary: 'Selected Session is not recorded in lifecycle state.',
      remediation: 'Select an existing Session before routing through the adapter.',
    })
  } else {
    checks.push({
      id: 'selected-session',
      status: 'ok',
      summary: 'A recorded Session is selected for routing.',
      remediation: null,
    })
  }
  checks.push({
    id: 'provider-readiness',
    status: input.sessionRecorded ? 'ok' : 'warning',
    summary: input.sessionRecorded
      ? 'Lifecycle state has the selected Session.'
      : 'Provider readiness is unknown offline without a selected Session.',
    remediation: input.sessionRecorded
      ? null
      : 'Live provider reachability requires a networked check.',
  })
  if (version.status === 'supported' && !tomlCorrupted && !hooksCorrupted) {
    try {
      validateHooksTable(
        tomlDocument === null ? undefined : tomlDocument[CODEX_HOOKS_TABLE_KEY],
        'config.toml',
      )
      validateHooksTable(
        hooksDocument === null ? undefined : hooksDocument[CODEX_HOOKS_TABLE_KEY],
        'hooks.json',
      )
      checks.push({
        id: 'schema-proof',
        status: 'ok',
        summary: `Hook schema matches the pinned Codex ${version.detected} gate.`,
        remediation: null,
      })
    } catch (error) {
      checks.push({
        id: 'schema-proof',
        status: 'fail',
        summary: 'Hook schema is not recognized for the pinned Codex version.',
        remediation:
          error instanceof CodexAdapterError
            ? `${error.message} ${error.remediation}`
            : LIVE_E2E_BLOCKER,
      })
    }
  } else if (version.status !== 'supported') {
    checks.push({
      id: 'schema-proof',
      status: 'fail',
      summary: 'Hook schema cannot be proven on an unsupported Codex version.',
      remediation: version.remediation,
    })
  } else {
    checks.push({
      id: 'schema-proof',
      status: 'warning',
      summary: 'Hook schema cannot be evaluated on corrupted config.',
      remediation: 'Repair the config first.',
    })
  }
  const hookContract = proveCodexHookContract()
  checks.push({
    id: 'hook-contract',
    status: hookContract.proven ? 'ok' : 'fail',
    summary: hookContract.proven
      ? `Pinned Codex hook contract ${hookContract.revision} maps covered Bash calls to ocbox exec.`
      : `Pinned Codex hook contract cannot be proven offline (${hookContract.detail}).`,
    remediation: hookContract.proven ? null : LIVE_E2E_BLOCKER,
  })
  checks.push({
    id: 'recursion-guard',
    status: isRecursionGuardActive(input.environment) ? 'warning' : 'ok',
    summary: isRecursionGuardActive(input.environment)
      ? 'Recursion guard is active; adapter routing is paused in this process.'
      : 'Recursion guard is armed on owned hook commands.',
    remediation: null,
  })
  if (input.trustLevel !== null && input.trustLevel !== 'trusted') {
    checks.push({
      id: 'project-trust',
      status: 'warning',
      summary: 'Repository is not trusted; project hooks are skipped.',
      remediation: 'Trust the repository in Codex first, or use the user layer.',
    })
  }
  return { checks, matrix: capabilityMatrix() }
}
