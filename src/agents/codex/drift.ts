import { parseHooksJsonDocument, parseTomlDocument } from './codec.js'
import { deepEqual, isRecord } from './document.js'
import type { CodexJsonValue, MutableDocument } from './document.js'
import { contentSha256 } from './plan-contract.js'
import type { DriftReport } from './plan-contract.js'
import { CodexAdapterError } from './errors.js'
import { CODEX_HOOKS_TABLE_KEY, eventGroups, readHooksTable } from './hooks.js'
import type { CodexHookFragment } from './hooks.js'
import type { CodexAdapterManifest, CodexManifest } from './manifest.js'
import { validateHooksTable } from './schema.js'
import type { CodexDriftReport, CodexFileDriftStatus, CodexFragmentDrift } from './plan-contract.js'
import type { CodexHookRepresentation } from './hooks.js'

export function emptyDrift(representation: CodexHookRepresentation): CodexDriftReport {
  return { representation, fragments: [], config: 'unchanged', hooks: 'unchanged', drifted: false }
}

function fileDriftStatus(
  currentSource: string | null,
  recorded: string | null,
): CodexFileDriftStatus {
  if (currentSource === null) return recorded === null ? 'unchanged' : 'missing'
  if (recorded === null) return 'created'
  return contentSha256(currentSource) === recorded ? 'unchanged' : 'modified'
}

function groupMatcher(group: unknown): string | null {
  if (!isRecord(group)) return null
  const matcher = group['matcher']
  return typeof matcher === 'string' ? matcher : null
}

function findDrift(table: MutableDocument | null, fragment: CodexHookFragment): CodexFragmentDrift {
  const groups = table === null ? [] : eventGroups(table, fragment.event)
  const identical = groups.find((group) => deepEqual(group, fragment.group))
  if (identical !== undefined) {
    return {
      id: fragment.id,
      event: fragment.event,
      matcher: fragment.matcher,
      status: 'intact',
      recorded: fragment.group,
      current: identical as CodexJsonValue,
    }
  }
  const sameMatcher = groups.find((group) => groupMatcher(group) === fragment.matcher)
  if (sameMatcher !== undefined) {
    return {
      id: fragment.id,
      event: fragment.event,
      matcher: fragment.matcher,
      status: 'modified',
      recorded: fragment.group,
      current: sameMatcher as CodexJsonValue,
    }
  }
  return {
    id: fragment.id,
    event: fragment.event,
    matcher: fragment.matcher,
    status: 'missing',
    recorded: fragment.group,
    current: null,
  }
}

function tableFor(
  representation: CodexHookRepresentation,
  config: MutableDocument | null,
  hooks: MutableDocument | null,
): MutableDocument | null {
  return representation === 'config-toml' ? readHooksTable(config) : readHooksTable(hooks)
}

export function buildFragmentDrift(
  manifest: CodexAdapterManifest,
  config: MutableDocument | null,
  hooks: MutableDocument | null,
  currentToml: string | null,
  currentHooks: string | null,
): CodexDriftReport {
  const table = tableFor(manifest.representation, config, hooks)
  const fragments = manifest.fragments.map((fragment) => findDrift(table, fragment))
  const configStatus = fileDriftStatus(currentToml, manifest.configSha256)
  const hooksStatus = fileDriftStatus(currentHooks, manifest.hooksSha256)
  return {
    representation: manifest.representation,
    fragments,
    config: configStatus,
    hooks: hooksStatus,
    drifted:
      fragments.some((fragment) => fragment.status !== 'intact') ||
      configStatus !== 'unchanged' ||
      hooksStatus !== 'unchanged',
  }
}

export function detectCodexDrift(
  manifest: CodexManifest | null,
  currentTomlText: string | null,
  currentHooksText: string | null,
): DriftReport {
  if (manifest === null) return { status: 'no-manifest', details: ['No adapter manifest exists.'] }
  const details: string[] = []
  let config: MutableDocument | null = null
  let hooks: MutableDocument | null = null
  try {
    config = parseTomlDocument(currentTomlText)
  } catch (error) {
    if (!(error instanceof CodexAdapterError)) throw error
    return { status: 'corrupted', details: ['Config file is unparseable TOML.'] }
  }
  try {
    hooks = parseHooksJsonDocument(currentHooksText)
  } catch (error) {
    if (!(error instanceof CodexAdapterError)) throw error
    return { status: 'corrupted', details: ['Hooks file is unparseable JSON.'] }
  }
  try {
    validateHooksTable(config === null ? undefined : config[CODEX_HOOKS_TABLE_KEY], 'config.toml')
    validateHooksTable(hooks === null ? undefined : hooks[CODEX_HOOKS_TABLE_KEY], 'hooks.json')
  } catch (error) {
    details.push(
      error instanceof CodexAdapterError ? error.message : 'Hook schema is not recognized.',
    )
  }
  const typed = manifest
  const table = tableFor(typed.representation, config, hooks)
  for (const fragment of typed.fragments) {
    const drift = findDrift(table, fragment)
    if (drift.status === 'missing') details.push(`Owned hook ${fragment.id} is missing.`)
    else if (drift.status === 'modified') details.push(`Owned hook ${fragment.id} was modified.`)
  }
  if (contentSha256(currentTomlText) !== typed.configSha256) {
    if (currentTomlText === null) details.push('Config file is missing.')
    else details.push('Config file differs from the manifest-owned text.')
  }
  if (contentSha256(currentHooksText) !== typed.hooksSha256) {
    if (currentHooksText === null) details.push('Hooks file is missing.')
    else details.push('Hooks file differs from the manifest-owned text.')
  }
  if (details.length === 0) return { status: 'clean', details: ['Owned fragments match.'] }
  return { status: 'drifted', details }
}
