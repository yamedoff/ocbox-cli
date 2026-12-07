import {
  assertHookTimeoutOrdering,
  HOOK_TIMEOUT_SAFETY_MARGIN_MILLISECONDS,
  HOOK_TIMEOUT_SECONDS,
  MILLISECONDS_PER_SECOND,
  remoteHookTimeoutMilliseconds,
} from '../hook-timeouts.js'

export { MILLISECONDS_PER_SECOND }

export const CODEX_HOOK_TIMEOUT_SECONDS = HOOK_TIMEOUT_SECONDS
export const CODEX_HOOK_TIMEOUT_SAFETY_MARGIN_MILLISECONDS = HOOK_TIMEOUT_SAFETY_MARGIN_MILLISECONDS
export const CODEX_HOOK_REMOTE_TIMEOUT_MILLISECONDS = remoteHookTimeoutMilliseconds(
  CODEX_HOOK_TIMEOUT_SECONDS,
  CODEX_HOOK_TIMEOUT_SAFETY_MARGIN_MILLISECONDS,
)

export const CODEX_HOOK_TIMEOUT_EVIDENCE = {
  contract: 'https://developers.openai.com/codex/hooks',
  handler: 'type = "command"',
  field: 'timeout',
  units: 'seconds',
  defaultSeconds: CODEX_HOOK_TIMEOUT_SECONDS,
  emittedSeconds: CODEX_HOOK_TIMEOUT_SECONDS,
  blockingEvent: 'PreToolUse',
} as const

export function assertCodexHookTimeoutOrdering(): void {
  assertHookTimeoutOrdering(
    'Codex',
    CODEX_HOOK_TIMEOUT_SECONDS,
    CODEX_HOOK_TIMEOUT_SAFETY_MARGIN_MILLISECONDS,
  )
}

assertCodexHookTimeoutOrdering()
