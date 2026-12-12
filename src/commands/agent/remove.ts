import { Args, Flags } from '@oclif/core'
import { removeRemoteAgentHost } from '../../agent-remote/session.js'
import { readInstalledClaudeVersion } from '../../agents/claude-code/claude-executable.js'
import { planRemove as planClaudeRemove } from '../../agents/claude-code/planner.js'
import type { RemoveResult } from '../../agents/claude-code/planner-contract.js'
import { liveFileAccess } from '../../agents/claude-code/planner-io.js'
import { resolveClaudeSettingsLayout as resolveClaudeLayout } from '../../agents/claude-code/settings-sources.js'
import {
  assertClaudeVersionOverrideAllowed,
  PINNED_CLAUDE_CODE_VERSION,
  TEST_HARNESS_ENV,
} from '../../agents/claude-code/version.js'
import {
  applyCodexRemovePlan,
  assertAdapterOwnedPathWithinRoot,
  type CodexLayer,
  type CodexManifest,
  type CodexRepairEntry,
  layerTargetFiles,
  manifestPathForLayer,
  nodeCodexFileSystem,
  planCodexRemove,
  type RemoveFileAction,
  readManifestSafe,
  readTextOrNull,
  resolveAgentCodexPaths,
} from '../../agents/codex/index.js'
import { OcboxCommand, runtimeFlags } from '../../cli/base-command.js'
import { resolveStateDirectory } from '../../cli/runtime.js'
import {
  type AgentCommandFlags,
  type FlagMetadata,
  flagProvidedChecker,
  irrelevantFlagWarnings,
  warnIrrelevantFlags,
} from './adapter-flags.js'

const CODEX_LAYERS: readonly CodexLayer[] = ['user', 'project']

interface RemoveLayerOptions {
  readonly stateDirectory: string
  readonly layer: CodexLayer
  readonly apply: boolean
  readonly codexHome?: string | undefined
  readonly projectDir?: string | undefined
}

interface CodexLayerResult {
  readonly ok: true
  readonly applied: boolean
  readonly actions: readonly Pick<RemoveFileAction, 'file' | 'action' | 'detail'>[]
  readonly repairSteps: readonly string[]
  readonly warnings: readonly string[]
  readonly repairs?: readonly Pick<CodexRepairEntry, 'reason' | 'id' | 'event'>[]
}

async function removeCodexLayer(options: RemoveLayerOptions): Promise<{
  readonly manifest: CodexManifest | null
  readonly result: CodexLayerResult
}> {
  const { stateDirectory, layer, apply } = options
  const paths = resolveAgentCodexPaths({
    ...(options.codexHome === undefined ? {} : { codexHome: options.codexHome }),
    ...(options.projectDir === undefined ? {} : { projectDir: options.projectDir }),
    stateDirectory,
  })
  const targets = layerTargetFiles(paths, layer)
  const manifestPath = manifestPathForLayer(stateDirectory, layer)
  const { manifest, warning } = await readManifestSafe(manifestPath)
  const configFile = manifest?.configPath ?? targets.configFile
  const hooksFile = manifest?.hooksPath ?? targets.hooksFile
  const currentTomlText = await readTextOrNull(configFile)
  const currentHooksText = await readTextOrNull(hooksFile)
  const originalTomlText =
    manifest?.backupConfigPath == null ? null : await readTextOrNull(manifest.backupConfigPath)
  const originalHooksText =
    manifest?.backupHooksPath == null ? null : await readTextOrNull(manifest.backupHooksPath)
  const plan = planCodexRemove({
    manifest,
    layer,
    configFile,
    hooksFile,
    currentTomlText,
    currentHooksText,
    originalTomlText,
    originalHooksText,
  })
  const warnings = warning === null ? [...plan.warnings] : [warning, ...plan.warnings]
  if (plan.status === 'repair-required') {
    return {
      manifest,
      result: {
        ok: true,
        applied: false,
        actions: [],
        repairSteps: [...plan.repairSteps],
        warnings,
        repairs: plan.repairs.map((repair) => ({
          reason: repair.reason,
          id: repair.id,
          event: repair.event,
        })),
      },
    }
  }
  if (apply && plan.actions.some((action) => action.action !== 'noop')) {
    const applyRoot = layer === 'project' ? paths.projectDirectory : paths.codexHome
    if (applyRoot === null) {
      throw new Error('The project layer requires a project directory; pass --project-dir.')
    }
    for (const action of plan.actions) {
      if (action.action === 'noop') continue
      await assertAdapterOwnedPathWithinRoot(action.file, applyRoot, paths.platform)
      if (action.preservedCopy !== null) {
        await assertAdapterOwnedPathWithinRoot(action.preservedCopy, applyRoot, paths.platform)
      }
    }
    await applyCodexRemovePlan(
      { actions: plan.actions, manifestPath: manifest === null ? null : manifestPath },
      nodeCodexFileSystem,
    )
  }
  return {
    manifest,
    result: {
      ok: true,
      applied: apply,
      actions: plan.actions.map((action) => ({
        file: action.file,
        action: action.action,
        detail: action.detail,
      })),
      repairSteps: [...plan.repairSteps],
      warnings,
    },
  }
}

async function runCodexRemove(
  flags: AgentCommandFlags,
  extraWarnings: readonly string[] = [],
): Promise<unknown> {
  const rawLayer = flags['layer'] as string | undefined
  const layers: readonly CodexLayer[] =
    rawLayer === undefined || rawLayer === 'all'
      ? CODEX_LAYERS
      : rawLayer === 'user' || rawLayer === 'project'
        ? [rawLayer]
        : (() => {
            throw new Error(`Unknown layer "${rawLayer}"; use user, project, or all.`)
          })()
  const stateDirectory = resolveStateDirectory(flags as never)
  const apply = flags['yes'] === true
  const actions: unknown[] = []
  const repairSteps: string[] = []
  const warnings: string[] = [...extraWarnings]
  const repairs: unknown[] = []
  let applied = false
  for (const layer of layers) {
    const { result } = await removeCodexLayer({
      stateDirectory,
      layer,
      apply,
      ...(flags['codex-home'] === undefined ? {} : { codexHome: flags['codex-home'] as string }),
      ...(flags['project-dir'] === undefined ? {} : { projectDir: flags['project-dir'] as string }),
    })
    actions.push(...result.actions)
    repairSteps.push(...result.repairSteps)
    warnings.push(...result.warnings)
    if (result.applied) applied = true
    if (result.repairs !== undefined) repairs.push(...result.repairs)
  }
  return repairs.length > 0
    ? { ok: true, applied: false, actions, repairSteps, warnings, repairs }
    : { ok: true, applied, actions, repairSteps, warnings }
}

async function runClaudeRemove(flags: AgentCommandFlags): Promise<RemoveResult> {
  const scope = flags['scope'] as 'user' | 'project' | 'local'
  const override = flags['claude-version'] as string | undefined
  assertClaudeVersionOverrideAllowed(override)
  const detected = override ?? (await readInstalledClaudeVersion())
  const layout = resolveClaudeLayout({
    projectDirectory: flags['project-dir'] as string | undefined,
  })
  return planClaudeRemove({
    layout,
    scope,
    sessionId: null,
    claudeVersionRaw: detected,
    files: liveFileAccess(),
  })
}

export default class AgentRemove extends OcboxCommand {
  static override description = 'Remove a coding-agent routing adapter (restores owned changes)'
  static override args = {
    adapter: Args.string({
      required: false,
      description: 'Adapter name ("codex" or "claude-code"); omit with --host to restore both',
    }),
  }
  static override flags = {
    ...runtimeFlags,
    layer: Flags.string({
      description: 'Codex config layer to remove: user, project, or all (default all)',
    }),
    scope: Flags.string({
      description: 'Claude-code settings scope owned by the adapter',
      options: ['user', 'project', 'local'],
      default: 'project',
    }),
    'codex-home': Flags.string({ description: 'Override CODEX_HOME for Codex discovery' }),
    'project-dir': Flags.string({ description: 'Project directory for the project layer' }),
    yes: Flags.boolean({
      description: 'Apply the removal (codex only); without it only the plan is printed',
    }),
    host: Flags.string({
      description: 'Restore ocbox remote-agent settings on this SSH destination',
    }),
    'claude-version': Flags.string({
      description: `Override detected version (claude-code offline test harness only, requires ${TEST_HARNESS_ENV}=1; pinned ${PINNED_CLAUDE_CODE_VERSION})`,
    }),
  }

  async run(): Promise<void> {
    const { args, flags, metadata } = await this.parse(AgentRemove)
    const adapter = String(args.adapter ?? '')
    if (flags.host !== undefined) {
      const agents =
        adapter === ''
          ? (['claude', 'codex'] as const)
          : adapter === 'claude' || adapter === 'claude-code'
            ? (['claude'] as const)
            : adapter === 'codex'
              ? (['codex'] as const)
              : (() => {
                  throw new Error('Use "claude" or "codex" with --host')
                })()
      await this.emitResult(
        flags,
        'agent.remote.remove',
        (result: { restored: readonly string[] }) =>
          result.restored.length === 0
            ? 'No ocbox remote-agent settings were installed'
            : `Restored remote settings for ${result.restored.join(' and ')}`,
        async () => ({ restored: await removeRemoteAgentHost(flags.host as string, agents) }),
      )
      return
    }
    if (adapter === '') {
      throw new Error('An adapter is required unless --host restores remote-agent settings')
    }
    const flagRecord: AgentCommandFlags = flags
    const isProvided = flagProvidedChecker(flagRecord, metadata as FlagMetadata | undefined)
    if (adapter === 'codex') {
      const flagWarnings = irrelevantFlagWarnings('codex', 'remove', isProvided)
      await this.emitResult(
        flags,
        'agent.codex.remove',
        (result: unknown) => JSON.stringify(result),
        async () => runCodexRemove(flagRecord, flagWarnings),
      )
      return
    }
    if (adapter === 'claude-code') {
      warnIrrelevantFlags('claude-code', 'remove', isProvided)
      await this.emitResult(
        flags,
        'agent.remove',
        (result: { status: string; targetPath: string }) =>
          `${result.status}: ${result.targetPath}`,
        async () => runClaudeRemove(flags),
      )
      return
    }
    throw new Error(`unknown adapter "${adapter}"; only "codex", "claude-code" are supported`)
  }
}
