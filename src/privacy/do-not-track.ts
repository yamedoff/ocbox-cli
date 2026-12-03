/**
 * The single off switch for the CLI's background work.
 *
 * This CLI sends no telemetry: no analytics events, crash reports, tracing
 * export or invented request identifiers. The only work it can start on its own
 * is the optional warm-session daemon (a local socket, but its process reads
 * the hosted Session from the API) and the startup version gate (`GET
 * /v1/meta`, a product check that the API's minimum CLI version is met).
 *
 * `DO_NOT_TRACK=1` (the cross-tool convention) or `OCBOX_TELEMETRY=0`, or
 * `[privacy] background = false` in the project file, starts no daemon and
 * stops one left by an earlier command. It also skips the version gate for
 * commands that do not talk to the service; a command that does (`ocbox
 * status`, `ocbox exec`, `ocbox update --check`) still makes the request its
 * user asked for, and the gate rides along on that request because it is the
 * check that reports a CLI too old to reach the API. See `startup.ts` for the
 * exact rule.
 *
 * Precedence:
 *
 *   1. `DO_NOT_TRACK` — any value other than an explicit "off" counts as set.
 *   2. `OCBOX_TELEMETRY` — `0`, `false`, `off` or `no` turns it off.
 *   3. `[privacy] background = false` in the project file.
 *   4. Otherwise background work is on.
 */

const TRUTHY = new Set(['1', 'true', 'yes', 'on'])
const FALSY = new Set(['0', 'false', 'off', 'no'])

function parseOnOff(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined
  const normalized = value.trim().toLowerCase()
  if (FALSY.has(normalized)) return false
  if (TRUTHY.has(normalized)) return true
  // DO_NOT_TRACK's own convention: any non-empty value counts as opting out.
  return normalized === '' ? undefined : true
}

export interface PrivacyEnvironment {
  readonly [name: string]: string | undefined
}

/** The project-file half of the switch, read from `[privacy] background`. */
export interface PrivacySettings {
  readonly background?: boolean | undefined
}

/** True when a project file explicitly asked for no background work. */
export function privacyConfigDisablesBackground(settings: PrivacySettings | undefined): boolean {
  return settings?.background === false
}

/**
 * True when the user asked for no background network activity. `DO_NOT_TRACK`
 * wins whenever it is set at all; `OCBOX_TELEMETRY` is the CLI-specific
 * spelling and only matters when `DO_NOT_TRACK` is absent.
 */
export function doNotTrackRequested(environment: PrivacyEnvironment = process.env): boolean {
  // Environment is an index signature; bracket access is required by TypeScript.
  // biome-ignore lint/complexity/useLiteralKeys: see explanation above
  const standard = environment['DO_NOT_TRACK']?.trim()
  if (standard !== undefined && standard !== '') {
    return parseOnOff(standard) !== false
  }
  // biome-ignore lint/complexity/useLiteralKeys: see explanation above
  return parseOnOff(environment['OCBOX_TELEMETRY']) === false
}

/**
 * The one answer every background feature asks: may this CLI start work the
 * user did not ask for? Off when `DO_NOT_TRACK` or `OCBOX_TELEMETRY` says so,
 * or when the project file set `[privacy] background = false`.
 */
export function backgroundWorkAllowed(
  options: {
    readonly environment?: PrivacyEnvironment | undefined
    readonly settings?: PrivacySettings | undefined
  } = {},
): boolean {
  if (privacyConfigDisablesBackground(options.settings)) return false
  return !doNotTrackRequested(options.environment ?? process.env)
}
