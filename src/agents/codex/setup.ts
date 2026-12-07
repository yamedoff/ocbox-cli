import { UtcTimestampSchema } from '../../domain/timestamps.js'
import { parseHooksJsonDocument, parseTomlDocument, serializeHooksJsonDocument } from './codec.js'
import { isRecord } from './document.js'
import type { MutableDocument } from './document.js'
import { CodexAdapterError } from './errors.js'
import { buildFragmentDrift, emptyDrift } from './drift.js'
import { CODEX_HOOK_MATCHER_TOOL } from './hook-contract.js'
import { buildHookCommand } from './hook-helper.js'
import { proveCodexHookContract } from './hook.js'
import {
  CODEX_HOOKS_TABLE_KEY,
  ensureGroup,
  pruneEmptyHooksTable,
  readHooksTable,
  toOwnedFragment,
} from './hooks.js'
import type { CodexDesiredFragment, CodexHookFragment, CodexHookRepresentation } from './hooks.js'
import { legacyFragmentsForLayer } from './legacy.js'
import { serializeCodexAdapterManifest } from './manifest.js'
import type { CodexAdapterManifest, CodexManifest } from './manifest.js'
import { fragmentKey, ownedFragmentsInDocument } from './ownership.js'
import {
  classifyRepair,
  removeMatchingGroups,
  toRepairEntry,
  uniqueFragments,
  verifiedLegacyPresent,
} from './owned-plan.js'
import type {
  CodexDriftReport,
  CodexRepairEntry,
  PlannedFileChange,
  SetupPlan,
  SetupPlanInput,
} from './plan-contract.js'
import { contentSha256 } from './plan-contract.js'
import { layerTargetFiles } from './paths.js'
import { detectCodexSchema } from './schema.js'
import type { CodexSchemaDescriptor } from './version.js'
import { CODEX_HOOK_TIMEOUT_SECONDS } from './timeouts.js'
import { editTomlHooks } from './toml-edit.js'
import { checkCodexVersion, LIVE_E2E_BLOCKER } from './version.js'

function timestampNow(provided?: string): string {
  if (provided !== undefined) {
    const parsed = UtcTimestampSchema.safeParse(provided)
    if (parsed.success) return parsed.data
  }
  return new Date().toISOString()
}

function desiredSessionFragment(sessionId: string, ocboxBin?: string): CodexDesiredFragment {
  const command = buildHookCommand({
    sessionId,
    ...(ocboxBin === undefined ? {} : { ocboxBin }),
  })
  return {
    event: 'PreToolUse',
    matcher: CODEX_HOOK_MATCHER_TOOL,
    group: {
      matcher: CODEX_HOOK_MATCHER_TOOL,
      hooks: [
        {
          type: 'command',
          command,
          timeout: CODEX_HOOK_TIMEOUT_SECONDS,
        },
      ],
    },
  }
}

function representationFor(
  manifest: CodexAdapterManifest | null,
  config: MutableDocument | null,
  hooks: MutableDocument | null,
  preferred: CodexHookRepresentation | undefined,
): CodexHookRepresentation {
  if (manifest !== null) return manifest.representation
  if (config !== null && isRecord(config[CODEX_HOOKS_TABLE_KEY])) return 'config-toml'
  if (hooks !== null && isRecord(hooks[CODEX_HOOKS_TABLE_KEY])) return 'hooks-json'
  return preferred ?? 'hooks-json'
}

function sameFragmentSet(
  left: readonly CodexHookFragment[],
  right: readonly CodexHookFragment[],
): boolean {
  if (left.length !== right.length) return false
  const ids = new Set(left.map((fragment) => fragment.id))
  return right.every((fragment) => ids.has(fragment.id))
}

function cloneDocument(document: MutableDocument | null): MutableDocument | null {
  if (document === null) return null
  return structuredClone(document)
}

function ensureHooksTable(document: MutableDocument): MutableDocument {
  const existing = document[CODEX_HOOKS_TABLE_KEY]
  if (isRecord(existing)) return existing
  const table: MutableDocument = {}
  document[CODEX_HOOKS_TABLE_KEY] = table
  return table
}

function failedSetup(
  input: SetupPlanInput,
  targets: { readonly configFile: string; readonly hooksFile: string },
  detectedVersion: string | null,
  projectTrusted: boolean | null,
  errors: readonly string[],
  warnings: readonly string[],
): SetupPlan {
  return {
    ok: false,
    detectedVersion,
    layer: input.layer,
    configFile: targets.configFile,
    hooksFile: targets.hooksFile,
    projectTrusted,
    errors,
    warnings,
    changes: [],
    alreadyApplied: false,
    liveBlocker: LIVE_E2E_BLOCKER,
    status: 'failed',
    drift: null,
    repairs: [],
    manifest: input.manifest ?? null,
    idempotent: false,
  }
}

export function planCodexSetup(input: SetupPlanInput, manifest?: CodexManifest | null): SetupPlan {
  const errors: string[] = []
  const warnings: string[] = [
    'The Codex adapter is a routing aid, not host isolation and not a security boundary.',
  ]
  const targets = layerTargetFiles(input.paths, input.layer)
  const effectiveManifest = manifest ?? input.manifest ?? null
  const version = checkCodexVersion(input.versionText)
  if (version.status !== 'supported') {
    errors.push(version.remediation ?? 'Unsupported Codex version.')
  }
  const projectTrusted = input.layer === 'project' ? input.trustLevel === 'trusted' : null
  if (input.layer === 'project' && projectTrusted !== true) {
    errors.push(
      'Project layer selected but the repository is not trusted; project hooks are skipped and the repository is not auto-trusted. Trust it in Codex first or use --layer user.',
    )
  }
  if (input.sessionId === null || input.sessionId === undefined || input.sessionId.length === 0) {
    errors.push(
      'No usable Session for remote routing; failing closed. Select a Session with `ocbox use <session>` or pass --session explicitly.',
    )
  } else if (input.sessionRecorded === false) {
    errors.push(
      `The Session "${input.sessionId}" is not recorded in lifecycle state; refusing to install routing to an unknown Session. Select an existing Session with \`ocbox use <session>\` or pass a recorded --session value.`,
    )
  }
  let config: MutableDocument | null = null
  let hooks: MutableDocument | null = null
  try {
    config = parseTomlDocument(input.baseTomlText)
  } catch (error) {
    errors.push(
      error instanceof CodexAdapterError
        ? `${error.message} ${error.remediation}`
        : 'Codex config is corrupted (unparseable TOML); refusing to merge. Restore from a backup or remove the damage, then retry.',
    )
  }
  try {
    hooks = parseHooksJsonDocument(input.baseHooksText)
  } catch (error) {
    errors.push(
      error instanceof CodexAdapterError
        ? `${error.message} ${error.remediation}`
        : 'Codex hooks file is corrupted (unparseable JSON); refusing to merge. Restore from a backup or remove the damage, then retry.',
    )
  }
  let schema: CodexSchemaDescriptor | null = null
  if (errors.length === 0) {
    try {
      schema = detectCodexSchema(input.versionText, { config, hooks })
    } catch (error) {
      errors.push(
        error instanceof CodexAdapterError
          ? `${error.message} ${error.remediation}`
          : 'Codex schema is not recognized; refusing to merge.',
      )
    }
  }
  const hookContract = proveCodexHookContract()
  if (!hookContract.proven) {
    errors.push(
      `The pinned Codex hook contract cannot be proven offline (${hookContract.detail}); refusing to install a hook that cannot map covered Bash calls to ocbox exec. ${LIVE_E2E_BLOCKER}`,
    )
  }
  if (input.allowUnverifiedSchema === true) {
    warnings.push(
      'The --allow-unverified-schema flag is deprecated: the pinned schema gate now proves the hooks shape, so setup proceeds without it.',
    )
  }
  if (errors.length > 0 || schema === null) {
    return failedSetup(input, targets, version.detected, projectTrusted, errors, warnings)
  }
  if (input.sessionId === null || input.sessionId === undefined || input.sessionId.length === 0) {
    throw new TypeError('A usable Session is required after setup validation')
  }
  const sessionId = input.sessionId
  const representation = representationFor(
    effectiveManifest,
    config,
    hooks,
    input.preferredRepresentation,
  )
  const desiredOwned = [toOwnedFragment(desiredSessionFragment(sessionId, input.ocboxBin))]
  const desiredKeys = new Set(desiredOwned.map((fragment) => fragmentKey(fragment)))
  const legacyForLayer = legacyFragmentsForLayer(input.legacyManifest, input.layer)
  const legacyKeys = new Set(legacyForLayer.map((fragment) => fragmentKey(fragment)))
  const configIsTarget = representation === 'config-toml'

  const configOwned = ownedFragmentsInDocument(config)
  const hooksOwned = ownedFragmentsInDocument(hooks)
  const configLegacy = verifiedLegacyPresent(readHooksTable(config), legacyForLayer)
  const hooksLegacy = verifiedLegacyPresent(readHooksTable(hooks), legacyForLayer)

  const repairs: CodexRepairEntry[] = []
  const claimRemoval = (fragment: CodexHookFragment, nonTarget: boolean): void => {
    repairs.push(
      toRepairEntry(
        fragment,
        classifyRepair(fragment, legacyKeys, nonTarget && desiredKeys.has(fragmentKey(fragment))),
      ),
    )
  }

  const configRemove = [
    ...(configIsTarget
      ? configOwned.filter((fragment) => !desiredKeys.has(fragmentKey(fragment)))
      : configOwned),
    ...configLegacy.filter(
      (fragment) => !(configIsTarget && desiredKeys.has(fragmentKey(fragment))),
    ),
  ]
  const configAdd = configIsTarget
    ? desiredOwned.filter(
        (desired) => !configOwned.some((owned) => fragmentKey(owned) === fragmentKey(desired)),
      )
    : []
  const configEdit =
    configRemove.length === 0 && configAdd.length === 0
      ? null
      : editTomlHooks(input.baseTomlText ?? '', { add: configAdd, remove: configRemove })
  const configChanged = configEdit !== null && configEdit.strategy !== 'noop'
  if (configChanged) {
    for (const fragment of configRemove) claimRemoval(fragment, !configIsTarget)
  }
  const nextConfig = configChanged ? configEdit.text : input.baseTomlText

  const hooksIsTarget = !configIsTarget
  let workingHooks = cloneDocument(hooks)
  if (hooksIsTarget) workingHooks ??= {}
  let hooksChanged = false
  if (workingHooks !== null) {
    const table = hooksIsTarget ? ensureHooksTable(workingHooks) : readHooksTable(workingHooks)
    if (table !== null) {
      const hooksRemove = [
        ...(hooksIsTarget
          ? hooksOwned.filter((fragment) => !desiredKeys.has(fragmentKey(fragment)))
          : hooksOwned),
        ...hooksLegacy.filter(
          (fragment) => !(hooksIsTarget && desiredKeys.has(fragmentKey(fragment))),
        ),
      ]
      const removed = removeMatchingGroups(table, hooksRemove)
      for (const fragment of removed) claimRemoval(fragment, !hooksIsTarget)
      if (hooksIsTarget) {
        for (const fragment of desiredOwned) {
          if (ensureGroup(table, fragment)) hooksChanged = true
        }
      }
      if (removed.length > 0) {
        pruneEmptyHooksTable(workingHooks)
        hooksChanged = true
      }
    }
  }
  const nextHooks =
    hooksChanged && workingHooks !== null
      ? serializeHooksJsonDocument(workingHooks)
      : input.baseHooksText
  const targetDirty = configIsTarget ? configChanged : hooksChanged

  const driftConfig = cloneDocument(config)
  const driftHooks = cloneDocument(hooks)
  const drift: CodexDriftReport =
    effectiveManifest === null
      ? emptyDrift(representation)
      : buildFragmentDrift(
          effectiveManifest,
          driftConfig,
          driftHooks,
          input.baseTomlText,
          input.baseHooksText,
        )

  const removedKeys = new Set(
    repairs.map((repair) => `${repair.event}\u0000${JSON.stringify(repair.recorded)}`),
  )
  const retained = (effectiveManifest?.fragments ?? []).filter(
    (fragment) => !removedKeys.has(`${fragment.event}\u0000${JSON.stringify(fragment.group)}`),
  )
  const union = new Map<string, CodexHookFragment>()
  for (const fragment of [...retained, ...desiredOwned]) union.set(fragment.id, fragment)
  const fragments = [...union.values()].sort((left, right) => left.id.localeCompare(right.id))

  const duplicateRepairs = repairs.filter((repair) => repair.reason === 'duplicated-representation')
  const orphanRepairs = repairs.filter(
    (repair) =>
      repair.reason === 'orphaned-owned-fragment' || repair.reason === 'legacy-orphaned-fragment',
  )
  if (duplicateRepairs.length > 0) {
    warnings.push(
      'A duplicate owned hook existed in both representations; the non-target copy was pruned while unrelated hooks were preserved.',
    )
  }
  if (orphanRepairs.length > 0) {
    warnings.push(
      'Stale or orphaned adapter-owned hooks were found and pruned; user hooks were preserved.',
    )
  }
  const unchanged =
    effectiveManifest !== null &&
    !targetDirty &&
    repairs.length === 0 &&
    effectiveManifest.representation === representation &&
    effectiveManifest.schemaRevision === schema.revision &&
    sameFragmentSet(effectiveManifest.fragments, fragments)
  if (unchanged) {
    return {
      ok: true,
      detectedVersion: version.detected,
      layer: input.layer,
      configFile: targets.configFile,
      hooksFile: targets.hooksFile,
      projectTrusted,
      errors,
      warnings,
      changes: [],
      alreadyApplied: true,
      liveBlocker: LIVE_E2E_BLOCKER,
      status: 'unchanged',
      drift,
      repairs: [],
      manifest: effectiveManifest,
      idempotent: true,
    }
  }

  const timestamp = timestampNow(input.timestamp)
  const nextBackupConfigPath =
    effectiveManifest?.backupConfigPath ??
    (input.baseTomlText !== null ? input.paths.backupPath(targets.configFile, timestamp) : null)
  const nextBackupHooksPath =
    effectiveManifest?.backupHooksPath ??
    (input.baseHooksText !== null ? input.paths.backupPath(targets.hooksFile, timestamp) : null)
  const nextManifest: CodexAdapterManifest = {
    schemaVersion: 1,
    adapter: 'codex',
    layer: input.layer,
    codexVersion: schema.codexVersion,
    schemaRevision: schema.revision,
    representation,
    configPath: targets.configFile,
    hooksPath: targets.hooksFile,
    sessionId,
    fragments,
    configSha256: contentSha256(nextConfig),
    hooksSha256: contentSha256(nextHooks),
    configCreated: effectiveManifest?.configCreated ?? input.baseTomlText === null,
    hooksCreated: effectiveManifest?.hooksCreated ?? input.baseHooksText === null,
    backupConfigPath: nextBackupConfigPath ?? null,
    backupHooksPath: nextBackupHooksPath ?? null,
    installedAt: effectiveManifest?.installedAt ?? UtcTimestampSchema.parse(timestamp),
    updatedAt: UtcTimestampSchema.parse(timestamp),
  }
  const changes: PlannedFileChange[] = []
  if (nextConfig !== input.baseTomlText) {
    changes.push({
      file: targets.configFile,
      kind: 'toml-merge',
      before: input.baseTomlText,
      after: nextConfig,
      representation: 'config-toml',
      backupPath:
        input.baseTomlText !== null ? input.paths.backupPath(targets.configFile, timestamp) : null,
      existedBefore: input.baseTomlText !== null,
    })
  }
  if (nextHooks !== input.baseHooksText) {
    changes.push({
      file: targets.hooksFile,
      kind: 'hooks-write',
      before: input.baseHooksText,
      after: nextHooks,
      representation: 'hooks-json',
      backupPath:
        input.baseHooksText !== null ? input.paths.backupPath(targets.hooksFile, timestamp) : null,
      existedBefore: input.baseHooksText !== null,
    })
  }
  const manifestPath = (() => {
    try {
      return input.paths.manifestPath(input.layer)
    } catch (error) {
      if (error instanceof TypeError) return null
      throw error
    }
  })()
  if (manifestPath !== null) {
    changes.push({
      file: manifestPath,
      kind: 'manifest',
      before: effectiveManifest === null ? null : serializeCodexAdapterManifest(effectiveManifest),
      after: serializeCodexAdapterManifest(nextManifest),
      representation: 'manifest-json',
      backupPath: null,
      existedBefore: effectiveManifest !== null,
    })
  }
  return {
    ok: true,
    detectedVersion: version.detected,
    layer: input.layer,
    configFile: targets.configFile,
    hooksFile: targets.hooksFile,
    projectTrusted,
    errors,
    warnings,
    changes,
    alreadyApplied: false,
    liveBlocker: LIVE_E2E_BLOCKER,
    status: changes.length === 0 ? 'unchanged' : 'installed',
    drift,
    repairs,
    manifest: nextManifest,
    idempotent: false,
  }
}
