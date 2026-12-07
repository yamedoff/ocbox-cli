export const MILLISECONDS_PER_SECOND = 1_000
export const HOOK_TIMEOUT_SECONDS = 600
export const HOOK_TIMEOUT_SAFETY_MARGIN_MILLISECONDS = 30_000

export function remoteHookTimeoutMilliseconds(
  hookSeconds: number,
  safetyMarginMilliseconds: number,
): number {
  return hookSeconds * MILLISECONDS_PER_SECOND - safetyMarginMilliseconds
}

export function assertHookTimeoutOrdering(
  adapterName: string,
  hookSeconds: number,
  safetyMarginMilliseconds: number,
): void {
  const hookDeadlineMilliseconds = hookSeconds * MILLISECONDS_PER_SECOND
  const remoteTimeout = remoteHookTimeoutMilliseconds(hookSeconds, safetyMarginMilliseconds)
  if (
    safetyMarginMilliseconds <= 0 ||
    remoteTimeout <= 0 ||
    remoteTimeout >= hookDeadlineMilliseconds
  ) {
    throw new Error(
      `${adapterName} hook timeout contract violated: the ocbox exec timeout must be a positive value strictly below the hook deadline`,
    )
  }
}
