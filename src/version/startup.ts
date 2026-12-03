import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { resolveCurrentPlatformPaths } from '../platform/paths.js'
import { doNotTrackRequested } from '../privacy/do-not-track.js'
import { apiUrlFromArgv, checkCliVersionGateCached, gateNotice } from './gate.js'

const INFORMATIONAL_FLAGS = new Set(['--help', '-h', '--version', '-v'])

/**
 * Commands whose normal use asks the hosted service something. The gate runs
 * beside them even when the privacy switch is on, because the command is
 * talking to the service by design. Every other command is local work, and the
 * switch may keep the background gate away from it. The list errs toward
 * keeping the gate: wrongly calling a local command a service call would send
 * a request the user turned off, so the ambiguous topics (`sync`, `init`) are
 * left out and gate only their own explicit requests.
 */
const SERVICE_COMMANDS = new Set([
  'agent', // `agent hook` and `agent doctor` reach the service
  'auth', // login, logout, status --verify
  'cancel',
  'destroy',
  'environment', // create, get, list, update
  'exec',
  'execution',
  'gpu',
  'logs',
  'ls',
  'operation',
  'pause',
  'preview', // create
  'project', // create, get, list, update, delete
  'providers',
  'session',
  'sizes',
  'snapshot',
  'start',
  'status',
  'stop',
  'update',
  'use',
  'wallet',
])

/**
 * True when this command is itself a request the service has to answer. The
 * gate is the command's own work then, not background work, so the privacy
 * switch does not suppress it. A bare, unrecognised or local-only invocation
 * is not a request; there, the gate is skipped instead.
 */
export function invocationRequestsService(argv: readonly string[]): boolean {
  const [first] = argv
  return first !== undefined && SERVICE_COMMANDS.has(first)
}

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

/**
 * True when this invocation has no reason to ask the API for its minimum
 * version. The gate is a product check, not telemetry: it carries no
 * identifier beyond the client version every request names. When the user
 * turned background work off (DO_NOT_TRACK=1 or OCBOX_TELEMETRY=0), it runs
 * only as part of a command that exists to call the service (an `ocbox status`
 * asks the service anyway; a bare `ocbox --help` must ask nothing).
 */
export function versionGateSkipped(
  argv: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    isInformationalInvocation(argv) ||
    // Offline test harnesses opt out explicitly; a loopback API is a real
    // deployment and still gets the gate.
    // Environment is an index signature; bracket access is required by TypeScript.
    // biome-ignore lint/complexity/useLiteralKeys: see explanation above
    environment['OCBOX_DISABLE_VERSION_GATE'] === '1' ||
    (doNotTrackRequested(environment) && !invocationRequestsService(argv))
  )
}

/** The last value given for `--<name> VALUE` or `--<name>=VALUE`, without the environment. */
function optionValue(argv: readonly string[], name: string): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--') break
    if (token === `--${name}`) return argv[index + 1]
    const inline = new RegExp(`^--${name}=(.*)$`).exec(token ?? '')
    if (inline !== null && inline[1] !== undefined) return inline[1]
  }
  return undefined
}

/** The last value given for `--<name> VALUE`, `--<name>=VALUE`, or the environment. */
function optionOrEnvironment(
  argv: readonly string[],
  name: string,
  environmentName: string,
  environment: NodeJS.ProcessEnv,
): string | undefined {
  return optionValue(argv, name) ?? environment[environmentName]
}

/** The saved project ID from the project file a command would have read. */
async function configProjectId(argv: readonly string[]): Promise<string | undefined> {
  // Same default and same base directory as `resolveConfigPath`: a relative
  // `--config` is resolved against the current working directory.
  const configPath = resolve(optionValue(argv, 'config') ?? 'opencloudbox.toml')
  try {
    const { parseProjectConfig } = await import('../config/index.js')
    return parseProjectConfig(await readFile(configPath, 'utf8')).projectId
  } catch {
    // An absent or unreadable file means no project is selected through it;
    // the daemon is then left to expire on its own idle timeout. Config
    // validation is the command's job, not the switch's.
    return undefined
  }
}

/**
 * The warm-session daemon from a previous command, if it is running, is
 * stopped when an environment variable says background work is off: the
 * opt-out has to end the whole background feature, not only new daemons this
 * invocation would start. The project-file switch is not consulted here (it
 * would mean reading a file before the gate decides), so `background = false`
 * starts no daemon but leaves a running one to its idle timeout.
 * Best effort — a daemon that cannot be reached or signalled simply expires on
 * its own idle timeout.
 */
export async function stopWarmDaemon(
  argv: readonly string[],
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  if (!doNotTrackRequested(environment)) return
  // The daemon's socket is keyed by the API URL, project ID and state
  // directory the starting command used, so each is resolved the way a command
  // resolves it: flag, then environment, then the project file for the project
  // ID. The fast paths (`--version`, `--help`, `auth status`) never reach this
  // function; they answer without loading the startup module at all.
  const projectId =
    optionOrEnvironment(argv, 'project', 'OCBOX_PROJECT_ID', environment) ??
    (await configProjectId(argv))
  if (projectId === undefined) return
  const stateDirectory =
    optionOrEnvironment(argv, 'state-dir', 'OCBOX_STATE_DIR', environment) ??
    resolveCurrentPlatformPaths(environment).stateDirectory
  try {
    const { createWarmSessionCache } = await import('../warm/client.js')
    const cache = createWarmSessionCache({
      apiUrl: apiUrlFromArgv(argv, environment),
      environment,
      projectId,
      stateDirectory,
    })
    await cache.stopDaemon()
  } catch {
    /* The switch is still honoured for work this invocation would start. */
  }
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
  void stopWarmDaemon(argv, process.env)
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
