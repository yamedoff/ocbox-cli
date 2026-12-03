import { join } from 'node:path'
import { resolveCurrentPlatformPaths } from '../platform/paths.js'
import { apiUrlFromArgv, checkCliVersionGateCached, gateNotice } from './gate.js'

const INFORMATIONAL_FLAGS = new Set(['--help', '-h', '--version', '-v'])

/** Help and version never contact the API; a bare invocation prints help. */
export function isInformationalInvocation(argv: readonly string[]): boolean {
  const commandTokens: string[] = []
  for (const token of argv) {
    if (token === '--') break
    commandTokens.push(token)
  }
  return (
    commandTokens.length === 0 ||
    commandTokens[0] === 'help' ||
    commandTokens.some((token) => INFORMATIONAL_FLAGS.has(token))
  )
}

/** True when this invocation has no reason to ask the API for its minimum version. */
export function versionGateSkipped(argv: readonly string[]): boolean {
  return (
    isInformationalInvocation(argv) ||
    // Offline test harnesses opt out explicitly; a loopback API is a real
    // deployment and still gets the gate.
    process.env['OCBOX_DISABLE_VERSION_GATE'] === '1'
  )
}

/**
 * Prints the gate notice for a completed check. Split out so the entry point
 * can start the request alongside the command and print only if it answers.
 * The sentence is rebuilt from the running version, never printed from the
 * `message` the check produced: `ocbox update` can replace the package while
 * the check is in flight, and the notice must name the copy that is installed
 * now. When the fresh version clears the minimum, nothing is printed, because
 * the copy the user has is no longer the one the answer was about.
 */
export async function printOutdatedNotice(
  check: Promise<{
    readonly status: string
    readonly minimumVersion?: string | undefined
    readonly message?: string | undefined
  }>,
): Promise<void> {
  try {
    const gate = await check
    const notice = gateNotice(gate)
    if (notice !== undefined) process.stderr.write(`${notice}\n`)
  } catch {
    /* A version check must never change a command's outcome. */
  }
}

/**
 * The startup version gate, as a promise the caller runs in parallel with the
 * command. It is one bounded request (the meta timeout) and never rejects, so
 * failing or slow API cannot delay or fail the command itself: the process
 * only waits for it when the command has already finished, and an early abort
 * is available through the returned controller.
 */
export interface StartupVersionGate {
  /** The check, resolved to the card the notice is built from. */
  readonly check: Promise<{
    readonly status: string
    readonly minimumVersion?: string | undefined
    readonly message?: string | undefined
  }>
  /** Stops the meta request early, e.g. once the command no longer needs it. */
  readonly abort: () => void
}

export function startStartupVersionGate(argv: readonly string[]): StartupVersionGate | undefined {
  if (versionGateSkipped(argv)) return undefined
  const controller = new AbortController()
  const check = checkCliVersionGateCached({
    apiUrl: apiUrlFromArgv(argv),
    cacheFile: join(resolveCurrentPlatformPaths().cacheDirectory, 'version-gate.json'),
    signal: controller.signal,
  }).catch(() => ({ status: 'unknown' as const }))
  return { abort: () => controller.abort(), check }
}

/**
 * Runs the gate to completion and prints its notice. Kept for callers that
 * want the blocking form (tests, and any future non-interactive surface).
 */
export async function runStartupVersionGate(argv: readonly string[]): Promise<void> {
  const gate = startStartupVersionGate(argv)
  if (gate === undefined) return
  await printOutdatedNotice(gate.check)
}
