export {
  CAPABILITY_MATRIX,
  COVERED_CAPABILITIES,
  HOOK_EVENTS,
  HOOKABLE_TOOL_NAMES,
  PINNED_SURFACE_SUMMARY,
  ROUTING_AID_NOTICE,
  UNCOVERED_CAPABILITIES,
} from './capabilities.js'
export {
  CLAUDE_EXECUTABLE_NAME,
  CLAUDE_VERSION_ARGUMENTS,
  CLAUDE_VERSION_TIMEOUT_MILLISECONDS,
  defaultClaudeVersionExecutor,
  readInstalledClaudeVersion,
  resolveClaudeExecutable,
  WINDOWS_PATH_EXTENSIONS_DEFAULT,
} from './claude-executable.js'
export type {
  ClaudeExecFile,
  ClaudeExecOptions,
  ClaudeExecResult,
  ReadInstalledClaudeVersionOptions,
  ResolveClaudeExecutableOptions,
} from './claude-executable.js'
export { ClaudeCodeAdapterError } from './errors.js'
export type { ClaudeCodeAdapterErrorCode } from './errors.js'
export {
  buildClaudeDenyDecision,
  guardDenyReason,
  HOOK_DENY_SOURCE_GUARD,
  HOOK_DENY_SOURCE_ROUTE,
  parseClaudeHookInput,
  routeDenyReason,
  runClaudeRoutingHook,
} from './hook.js'
export type {
  ClaudeHookDenyDecision,
  ClaudeHookDenySource,
  ClaudeHookExecResult,
  ClaudeHookInput,
  ClaudeHookOutcome,
  ClaudeRoutingHookOptions,
} from './hook.js'
export {
  cloneJson,
  deepEqual,
  getAtPointer,
  hashBytes,
  hashJson,
  isJsonObject,
  parseJsonPointer,
  stableStringify,
} from './json.js'
export type { JsonObject, JsonPrimitive, JsonValue } from './json.js'
export { hashOwnedValue, ownedEntriesStatus, planMerge, planRemove, sha256Json } from './merge.js'
export type { MergePlan, PlanMergeOptions, RemovePlan } from './merge.js'
export {
  assertSettingsPathWithinRoot,
  ClaudeSettingsPathBoundaryError,
} from './path-boundary.js'
export type {
  DoctorResult,
  PlannerFileAccess,
  PlannerOptions,
  RemoveResult,
  SetupResult,
} from './planner-contract.js'
export { planDoctor } from './doctor.js'
export { planSetup } from './setup.js'
export { planRemove as planRemoveFiles } from './planner.js'
export type { RoutingDecision, RoutingInput } from './routing.js'
export {
  ADAPTER_ID,
  ADAPTER_ID_ENV,
  buildHookCommand,
  decideRouting,
  isOwnedHookCommand,
  parseOwnedHookCommand,
  RECURSION_GUARD_ENV,
  recursionGuardArgs,
} from './routing.js'
export {
  collectDenyAskRules,
  COVERED_HOOK_EVENT,
  COVERED_HOOK_MATCHER,
  hasManagedHookLock,
  hookEntryOwned,
  hookObjectOwned,
  OWNED_HOOK_COMMAND_FRAGMENT,
  OWNED_PERMISSION_ALLOW,
  parsePermissionRule,
  parseSettingsJson,
  permissionRuleMatchesCommand,
  permissionRuleOwned,
  permissionRulesOverlap,
  shadowingPermissionRules,
} from './settings-model.js'
export type { ParsedPermissionRule, PermissionRuleKind } from './settings-model.js'
export type {
  AdapterScope,
  ClaudeLayoutOptions,
  ClaudeSettingsLayout,
  ClaudeSettingsSource,
  ClaudeSettingsSourceEntry,
} from './settings-sources.js'
export {
  CLAUDE_SETTINGS_PRECEDENCE,
  higherPrecedenceSources,
  precedenceRank,
  resolveClaudeSettingsLayout,
  resolveClaudeSettingsSources,
  scopeToSourceKind,
  targetPathForScope,
} from './settings-sources.js'
export {
  backupPathForTarget,
  hashBackupContent,
  hashDocument,
  MANIFEST_FILENAME,
  manifestPathForTarget,
  parseManifestContent,
  readManifest,
  removePathIfPresent,
  rollbackWrite,
} from './store.js'
export type { OwnedManifest } from './store.js'
export {
  CLAUDE_CODE_PINNED_VERSION,
  CLAUDE_CODE_PINNED_SURFACE_EVIDENCE,
  CLAUDE_CODE_PINNED_SURFACE_FIXTURE,
  CLAUDE_CODE_SETTINGS_SCHEMA_REVISION,
  CLAUDE_CODE_VERSION_PINS,
  CLAUDE_HOOK_EVENTS,
  CLAUDE_TOOL_MATCHERS,
  assertClaudeVersionOverrideAllowed,
  detectClaudeCodeVersion,
  gateClaudeVersion,
  parseClaudeCodeVersion,
  PINNED_CLAUDE_CODE_VERSION,
  parseClaudeVersionOutput,
  settingsSchemaRevisionFor,
  TEST_HARNESS_ENV,
} from './version.js'
export type { ClaudeCodeVersionDescriptor, ClaudeHookEvent } from './version.js'
export {
  assertClaudeHookTimeoutOrdering,
  CLAUDE_CODE_HOOK_REMOTE_TIMEOUT_MILLISECONDS,
  CLAUDE_CODE_HOOK_TIMEOUT_SAFETY_MARGIN_MILLISECONDS,
  CLAUDE_CODE_HOOK_TIMEOUT_SECONDS,
  MILLISECONDS_PER_SECOND,
} from './timeouts.js'
