/**
 * The single off switch for the CLI's background work.
 *
 * This CLI sends no telemetry: no analytics events, crash reports, tracing
 * export or invented request identifiers. The only work it can start on its own
 * is the optional warm-session daemon (a local socket, but its process reads
 * the hosted Session from the API) and the startup version gate (`GET
 * /v1/meta`, a product check that the API's minimum CLI version is met).
 *
 * `DO_NOT_TRACK=1` (the cross-tool convention) or `OCBOX_TELEMETRY=0` starts
 * no daemon and stops one left by an earlier command;
 * `[privacy] background = false` in the project file starts no daemon but does
 * not stop a running one, because the startup stop runs before any project file
 * is read. The two environment variables also skip the version gate for
 * commands that do not talk to the service; a command that does (`ocbox
 * status`, `ocbox exec`, `ocbox update --check`) still makes the request its
 * user asked for, and the gate rides along on that request because it is the
 * check that reports a CLI too old to reach the API. See `startup.ts` for the
 * exact rule. The project-file layer cannot reach the gate either.
 *
 * Precedence, highest first:
 *
 *   1. `DO_NOT_TRACK` — any non-empty value other than `0`, `false`, `off` or
 *      `no` turns background work off.
 *   2. `OCBOX_TELEMETRY` — `0`, `false`, `off` or `no` turns it off.
 *   3. `[privacy] background = false` in the project file (warm daemon only).
 *   4. Otherwise background work is on.
 *
 * Both variables accept the same value set. The first layer that answers
 * decides, and `DO_NOT_TRACK=0` is not an answer: it is the documented way to
 * leave the standard variable at its default, so `OCBOX_TELEMETRY` still gets
 * to speak beneath it. For the same reason `OCBOX_TELEMETRY=1` is an answer
 * that keeps the warm daemon on even under a project file that says
 * `background = false`; only the version gate reads the variables without a
 * project file, because it decides before one is read.
 */

const FALSY = new Set(['0', 'false', 'off', 'no'])

/**
 * One reading of an on/off variable. `undefined` means "not set, or set to
 * nothing", which leaves the decision to the next layer. Any non-empty value
 * outside the false words counts as true, which is the `DO_NOT_TRACK`
 * convention; `OCBOX_TELEMETRY` reads the same way so both variables agree.
 */
function parseOnOff(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === '') return undefined
  return !FALSY.has(normalized)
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
 * The two variables read as one on/off answer: `DO_NOT_TRACK` when it says
 * "off", otherwise `OCBOX_TELEMETRY` when it is set to anything, otherwise
 * `undefined` (neither variable gave an answer). This is the part of the
 * decision the version gate can make, since it runs before any project file is
 * read.
 */
export function environmentBackgroundSetting(
  environment: PrivacyEnvironment = process.env,
): boolean | undefined {
  // Environment is an index signature; bracket access is required by TypeScript.
  // biome-ignore lint/complexity/useLiteralKeys: see explanation above
  if (parseOnOff(environment['DO_NOT_TRACK']) === true) return false
  // biome-ignore lint/complexity/useLiteralKeys: see explanation above
  return parseOnOff(environment['OCBOX_TELEMETRY'])
}

/**
 * True when the two variables, read on their own, ask for no background work.
 * Used by the version gate and the startup daemon stop, which both decide
 * before a project file is read; the project-file layer is not part of this
 * answer.
 */
export function doNotTrackRequested(environment: PrivacyEnvironment = process.env): boolean {
  return environmentBackgroundSetting(environment) === false
}

/**
 * The one answer every background feature asks: may this CLI start work the
 * user did not ask for? The layers are asked in the documented order and the
 * first one that answers decides: the two variables (see
 * `environmentBackgroundSetting`), then the project file's
 * `[privacy] background = false`. A `DO_NOT_TRACK` that says "on" (its false
 * words) is not an answer and falls through like an unset variable.
 */
export function backgroundWorkAllowed(
  options: {
    readonly environment?: PrivacyEnvironment | undefined
    readonly settings?: PrivacySettings | undefined
  } = {},
): boolean {
  const environment = environmentBackgroundSetting(options.environment ?? process.env)
  if (environment !== undefined) return environment
  return !privacyConfigDisablesBackground(options.settings)
}
