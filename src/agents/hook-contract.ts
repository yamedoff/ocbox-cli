export type HookEnvironment = Readonly<Record<string, string | undefined>>
export type HookRouteAction = 'allow-local' | 'route' | 'block'

export interface HookRouteDecision {
  readonly action: HookRouteAction
  readonly reason: string
  readonly execArgv: readonly string[] | null
}

export interface PreToolUseDenyDecision {
  readonly hookSpecificOutput: {
    readonly hookEventName: 'PreToolUse'
    readonly permissionDecision: 'deny'
    readonly permissionDecisionReason: string
  }
}

export function preToolUseDenyDecision(reason: string): PreToolUseDenyDecision {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }
}

export const HOOK_FAIL_CLOSED_EXIT_CODE = 2 as const

export function attemptHookWrite(write: () => void): boolean {
  try {
    write()
    return true
  } catch {
    return false
  }
}
