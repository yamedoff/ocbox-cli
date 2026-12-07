import { deepEqual } from './document.js'
import { fragmentKey } from './ownership.js'
import { eventGroups, removeGroup } from './hooks.js'
import type { CodexHookFragment } from './hooks.js'
import type { CodexRepairEntry, CodexRepairReason } from './plan-contract.js'
import type { MutableDocument } from './document.js'

export function verifiedLegacyPresent(
  table: MutableDocument | null,
  legacy: readonly CodexHookFragment[],
): CodexHookFragment[] {
  if (table === null || legacy.length === 0) return []
  return legacy.filter((fragment) =>
    eventGroups(table, fragment.event).some((group) => deepEqual(group, fragment.group)),
  )
}

export function removeMatchingGroups(
  table: MutableDocument,
  fragments: readonly CodexHookFragment[],
): CodexHookFragment[] {
  const removed: CodexHookFragment[] = []
  for (const fragment of fragments) {
    if (removeGroup(table, fragment)) removed.push(fragment)
  }
  return removed
}

export function classifyRepair(
  fragment: CodexHookFragment,
  legacyKeys: ReadonlySet<string>,
  duplicated: boolean,
): CodexRepairReason {
  if (legacyKeys.has(fragmentKey(fragment))) return 'legacy-orphaned-fragment'
  if (duplicated) return 'duplicated-representation'
  return 'orphaned-owned-fragment'
}

export function toRepairEntry(
  fragment: CodexHookFragment,
  reason: CodexRepairReason,
): CodexRepairEntry {
  return {
    reason,
    id: fragment.id,
    event: fragment.event,
    matcher: fragment.matcher,
    recorded: fragment.group,
    current: fragment.group,
    desired: null,
    preserved: true,
  }
}

export function uniqueFragments(fragments: readonly CodexHookFragment[]): CodexHookFragment[] {
  const unique = new Map<string, CodexHookFragment>()
  for (const fragment of fragments) unique.set(fragmentKey(fragment), fragment)
  return [...unique.values()]
}
