import { parseHooksJsonDocument, parseTomlDocument, serializeHooksJsonDocument } from './codec.js'
import { deepEqual } from './document.js'
import type { CodexJsonValue, MutableDocument } from './document.js'
import { buildFragmentDrift } from './drift.js'
import { CodexAdapterError } from './errors.js'
import { legacyFragmentsForLayer } from './legacy.js'
import { fragmentKey, ownedFragmentsInDocument } from './ownership.js'
import {
  toRepairEntry,
  removeMatchingGroups,
  uniqueFragments,
  verifiedLegacyPresent,
} from './owned-plan.js'
import { contentSha256 } from './plan-contract.js'
import type { CodexAdapterManifest } from './manifest.js'
import type {
  CodexRepairEntry,
  RemoveFileAction,
  RemovePlan,
  RemovePlanInput,
} from './plan-contract.js'
import { editTomlHooks } from './toml-edit.js'
import { eventGroups, pruneEmptyHooksTable, readHooksTable } from './hooks.js'
import type { CodexHookFragment } from './hooks.js'

function normalizeNewlines(text: string): string {
  return text.replaceAll('\r\n', '\n')
}

export function planCodexRemove(input: RemovePlanInput): RemovePlan {
  const warnings: string[] = []
  const repairSteps: string[] = []
  const actions: RemoveFileAction[] = []
  const legacyFragments =
    input.legacyManifest === null || input.legacyManifest === undefined
      ? []
      : input.layer === undefined
        ? input.legacyManifest.fragments
        : legacyFragmentsForLayer(input.legacyManifest, input.layer)
  const legacyKeys = new Set(legacyFragments.map((fragment) => fragmentKey(fragment)))
  const manifest = input.manifest
  const configFile = input.configFile ?? manifest?.configPath ?? null
  const hooksFile = input.hooksFile ?? manifest?.hooksPath ?? null

  let config: MutableDocument | null = null
  let hooks: MutableDocument | null = null
  let corrupted: string | null = null
  try {
    config = parseTomlDocument(input.currentTomlText)
  } catch (error) {
    if (!(error instanceof CodexAdapterError)) throw error
    corrupted = 'config'
  }
  try {
    hooks = parseHooksJsonDocument(input.currentHooksText)
  } catch (error) {
    if (!(error instanceof CodexAdapterError)) throw error
    corrupted = corrupted === null ? 'hooks' : 'config+hooks'
  }
  if (corrupted !== null) {
    const failed: RemoveFileAction[] = []
    if (input.currentTomlText !== null && configFile !== null) {
      failed.push({
        file: configFile,
        action: 'noop',
        after: input.currentTomlText,
        preservedCopy: null,
        detail: 'Config file is corrupted; refusing to rewrite until it is repaired.',
        backupPath: null,
      })
      repairSteps.push(
        'Config file is corrupted: restore it from a timestamped .ocbox-backup copy, then re-run doctor.',
      )
    }
    if (input.currentHooksText !== null && hooksFile !== null) {
      failed.push({
        file: hooksFile,
        action: 'noop',
        after: input.currentHooksText,
        preservedCopy: null,
        detail: 'Hooks file is corrupted; refusing to rewrite until it is repaired.',
        backupPath: null,
      })
      repairSteps.push(
        'Hooks file is corrupted: restore it from a timestamped .ocbox-backup copy, then re-run doctor.',
      )
    }
    return {
      ok: true,
      actions: failed,
      repairSteps,
      warnings: ['Owned files are corrupted; removal is refused rather than guessing.'],
      status: 'repair-required',
      repairs: [],
      drift: null,
      idempotent: false,
    }
  }

  const configOwned = ownedFragmentsInDocument(config)
  const hooksOwned = ownedFragmentsInDocument(hooks)
  const configLegacy = verifiedLegacyPresent(readHooksTable(config), legacyFragments)
  const hooksLegacy = verifiedLegacyPresent(readHooksTable(hooks), legacyFragments)

  // Crash recovery: even with no manifest, any fragment that provably belongs to
  // the adapter (or is named by a verified legacy manifest) is discovered by
  // strict ownership and stripped without touching user entries.
  if (manifest === null) {
    const configRemove = uniqueFragments([...configOwned, ...configLegacy])
    const hooksRemove = uniqueFragments([...hooksOwned, ...hooksLegacy])
    if (configRemove.length === 0 && hooksRemove.length === 0) {
      return {
        ok: true,
        actions,
        repairSteps,
        warnings: ['No adapter manifest and no adapter-owned fragments; nothing owned to remove.'],
        status: 'not-installed',
        repairs: [],
        drift: null,
        idempotent: true,
      }
    }
    if (configFile !== null && input.currentTomlText !== null && configRemove.length > 0) {
      actions.push(stripTomlAction(configFile, input.currentTomlText, configRemove))
    }
    if (hooksFile !== null && input.currentHooksText !== null && hooksRemove.length > 0) {
      actions.push(stripHooksAction(hooksFile, input.currentHooksText, hooksRemove))
    }
    const repairs = uniqueFragments([...configRemove, ...hooksRemove]).map((fragment) =>
      toRepairEntry(
        fragment,
        legacyKeys.has(fragmentKey(fragment))
          ? 'legacy-orphaned-fragment'
          : 'orphaned-owned-fragment',
      ),
    )
    warnings.push(
      'No per-layer manifest; planned removal of adapter-owned orphan fragments discovered by strict ownership.',
    )
    return {
      ok: true,
      actions,
      repairSteps,
      warnings,
      status: 'removed',
      repairs,
      drift: null,
      idempotent: false,
    }
  }

  const drift = buildFragmentDrift(
    manifest,
    config,
    hooks,
    input.currentTomlText,
    input.currentHooksText,
  )
  const repairs: CodexRepairEntry[] = []
  for (const fragmentDrift of drift.fragments) {
    if (fragmentDrift.status !== 'modified') continue
    repairs.push({
      reason: 'user-modified-owned-fragment',
      id: fragmentDrift.id,
      event: fragmentDrift.event,
      matcher: fragmentDrift.matcher,
      recorded: fragmentDrift.recorded,
      current: fragmentDrift.current as CodexJsonValue,
      desired: null,
      preserved: true,
    })
  }
  if (repairs.length > 0) {
    return {
      ok: true,
      actions: [],
      repairSteps: [
        'User edits overlap adapter-owned fragments. Both copies are preserved; resolve the three-way repair before removal: keep the user edit, restore the recorded fragment, or copy the current file aside and re-run remove.',
      ],
      warnings: ['User edits detected in owned fragments; nothing was written.'],
      status: 'repair-required',
      repairs,
      drift,
      idempotent: false,
    }
  }

  const currentToml =
    input.currentTomlText === null ? null : normalizeNewlines(input.currentTomlText)
  const currentHooks =
    input.currentHooksText === null ? null : normalizeNewlines(input.currentHooksText)
  const originalToml =
    input.originalTomlText === null ? null : normalizeNewlines(input.originalTomlText)
  const originalHooks =
    input.originalHooksText === null ? null : normalizeNewlines(input.originalHooksText)
  const intactToml =
    input.currentTomlText !== null && contentSha256(input.currentTomlText) === manifest.configSha256
  const intactHooks =
    input.currentHooksText !== null &&
    contentSha256(input.currentHooksText) === manifest.hooksSha256

  const configRemove = uniqueFragments([...configOwned, ...configLegacy, ...manifest.fragments])
  const hooksRemove = uniqueFragments([...hooksOwned, ...hooksLegacy, ...manifest.fragments])
  const configRemovePresent = fragmentsPresentIn(readHooksTable(config), configRemove)
  const hooksRemovePresent = fragmentsPresentIn(readHooksTable(hooks), hooksRemove)
  const configPath = manifest.configPath
  const hooksPath = manifest.hooksPath

  if (input.currentTomlText === null) {
    actions.push({
      file: configPath,
      action: 'noop',
      after: null,
      preservedCopy: null,
      detail: 'Config file already absent.',
      backupPath: null,
    })
  } else if (intactToml) {
    if (originalToml === null) {
      if (configRemovePresent.length === 0) {
        actions.push({
          file: configPath,
          action: 'noop',
          after: input.currentTomlText,
          preservedCopy: null,
          detail: 'Config file holds no owned representation; leaving it untouched.',
          backupPath: null,
        })
      } else {
        const stripped = stripOwnedTomlText(input.currentTomlText, configRemovePresent)
        const empty = tomlTextIsEmpty(stripped)
        actions.push({
          file: configPath,
          action: empty ? 'delete' : 'strip-owned',
          after: empty ? null : stripped,
          preservedCopy: null,
          detail: 'Config matches the manifest; removing only owned fragments.',
          backupPath: null,
        })
      }
    } else {
      actions.push({
        file: configPath,
        action: 'restore',
        after: input.originalTomlText,
        preservedCopy: null,
        detail: 'Config matches the manifest; restoring the timestamped backup.',
        backupPath: null,
      })
    }
  } else if (originalToml !== null && currentToml === originalToml) {
    actions.push({
      file: configPath,
      action: 'noop',
      after: input.currentTomlText,
      preservedCopy: null,
      detail: 'Config already equals the pre-setup backup.',
      backupPath: null,
    })
  } else {
    const preserved = `${configPath}.ocbox-preserved`
    const fallback =
      input.originalTomlText ??
      (configRemovePresent.length > 0
        ? stripOwnedTomlText(input.currentTomlText, configRemovePresent)
        : input.currentTomlText)
    actions.push({
      file: configPath,
      action: 'preserve-and-plan',
      after: fallback.length === 0 ? null : fallback,
      preservedCopy: preserved,
      detail: 'Config was edited after setup; preserving the current copy before restoring.',
      backupPath: null,
    })
    repairSteps.push(
      `Config file drifted: copy the current file to ${preserved}, restore the backup content, then re-run doctor.`,
    )
    warnings.push('User edits detected in the config file; both copies are preserved.')
  }

  if (input.currentHooksText === null) {
    actions.push({
      file: hooksPath,
      action: 'noop',
      after: null,
      preservedCopy: null,
      detail: 'Hooks file already absent.',
      backupPath: null,
    })
  } else if (intactHooks) {
    if (originalHooks === null) {
      if (hooksRemovePresent.length === 0) {
        actions.push({
          file: hooksPath,
          action: 'noop',
          after: input.currentHooksText,
          preservedCopy: null,
          detail: 'Hooks file holds no owned representation; leaving it untouched.',
          backupPath: null,
        })
      } else {
        const stripped = serializeHooksJsonDocument(
          stripFragmentsFromJson(hooks, hooksRemovePresent),
        )
        const empty = Object.keys(parseHooksJsonDocument(stripped) ?? {}).length === 0
        actions.push({
          file: hooksPath,
          action: empty ? 'delete' : 'strip-owned',
          after: empty ? null : stripped,
          preservedCopy: null,
          detail: 'Hooks file matches the manifest; removing only the owned entry.',
          backupPath: null,
        })
      }
    } else {
      actions.push({
        file: hooksPath,
        action: 'restore',
        after: input.originalHooksText,
        preservedCopy: null,
        detail: 'Hooks file matches the manifest; restoring the timestamped backup.',
        backupPath: null,
      })
    }
  } else if (originalHooks !== null && currentHooks === originalHooks) {
    actions.push({
      file: hooksPath,
      action: 'noop',
      after: input.currentHooksText,
      preservedCopy: null,
      detail: 'Hooks file already equals the pre-setup backup.',
      backupPath: null,
    })
  } else {
    const preserved = `${hooksPath}.ocbox-preserved`
    const fallback =
      input.originalHooksText ??
      serializeHooksJsonDocument(stripFragmentsFromJson(hooks, hooksRemovePresent))
    actions.push({
      file: hooksPath,
      action: 'preserve-and-plan',
      after: fallback,
      preservedCopy: preserved,
      detail: 'Hooks file was edited after setup; preserving the current copy before restoring.',
      backupPath: null,
    })
    repairSteps.push(
      `Hooks file drifted: copy the current file to ${preserved}, restore the backup content, then re-run doctor.`,
    )
    warnings.push('User edits detected in the hooks file; both copies are preserved.')
  }
  return {
    ok: true,
    actions,
    repairSteps,
    warnings,
    status: 'removed',
    repairs: [],
    drift,
    idempotent: false,
  }
}

function fragmentsPresentIn(
  table: MutableDocument | null,
  fragments: readonly CodexHookFragment[],
): CodexHookFragment[] {
  if (table === null) return []
  return fragments.filter((fragment) =>
    eventGroups(table, fragment.event).some((group) => deepEqual(group, fragment.group)),
  )
}

function stripOwnedTomlText(currentText: string, remove: readonly CodexHookFragment[]): string {
  return editTomlHooks(currentText, { add: [], remove }).text
}

function tomlTextIsEmpty(text: string): boolean {
  const parsed = parseTomlDocument(text)
  return parsed === null || Object.keys(parsed).length === 0
}

function stripTomlAction(
  file: string,
  currentText: string,
  remove: readonly CodexHookFragment[],
): RemoveFileAction {
  const stripped = stripOwnedTomlText(currentText, remove)
  const empty = tomlTextIsEmpty(stripped)
  return {
    file,
    action: empty ? 'delete' : 'strip-owned',
    after: empty ? null : stripped,
    preservedCopy: null,
    detail: 'Removing adapter-owned fragments; unrelated TOML is preserved byte-for-byte.',
    backupPath: null,
  }
}

function stripHooksAction(
  file: string,
  currentText: string,
  remove: readonly CodexHookFragment[],
): RemoveFileAction {
  const document = parseHooksJsonDocument(currentText)
  const stripped = serializeHooksJsonDocument(stripFragmentsFromJson(document, remove))
  const empty = Object.keys(parseHooksJsonDocument(stripped) ?? {}).length === 0
  return {
    file,
    action: empty ? 'delete' : 'strip-owned',
    after: empty ? null : stripped,
    preservedCopy: null,
    detail: 'Removing adapter-owned fragments; unrelated hooks are preserved.',
    backupPath: null,
  }
}

function stripFragmentsFromJson(
  document: MutableDocument | null,
  fragments: readonly CodexHookFragment[],
): MutableDocument {
  const cloned = structuredClone(document ?? {})
  const table = readHooksTable(cloned)
  if (table !== null) {
    removeMatchingGroups(table, fragments)
    pruneEmptyHooksTable(cloned)
  }
  return cloned
}
