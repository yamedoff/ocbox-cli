import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { newRequestId } from '../auth/errors.js'
import { OcboxError } from '../errors/index.js'
import { DEFAULT_API_URL } from '../providers/ocbox/defaults.js'
import { cliVersion } from './current.js'
import { isVersionOlder, parseVersion } from './version.js'

/** Path the hosted API answers with its client-compatibility contract. */
export const API_META_PATH = '/v1/meta'
export const API_META_TIMEOUT_MILLISECONDS = 500

/** Distinguishes a gate refusal from a genuine missing server capability. */
export const CLI_OUTDATED_REASON_CODE = 'cli_outdated'

export interface VersionGateOptions {
  readonly apiUrl?: string | undefined
  readonly currentVersion?: string | undefined
  readonly fetch?: typeof globalThis.fetch | undefined
  readonly timeoutMilliseconds?: number | undefined
  /** Aborts the meta request early; startup uses it once the command is done. */
  readonly signal?: AbortSignal | undefined
}

export interface VersionGateResult {
  readonly status: 'current' | 'outdated' | 'unknown' | 'skipped'
  readonly currentVersion: string
  readonly minimumVersion?: string | undefined
  readonly message?: string | undefined
  /** Set when the API answered with an HTTP error status instead of a meta document. */
  readonly refusedStatus?: number | undefined
}

interface OutdatedState {
  readonly minimumVersion: string
  readonly message: string
}

let outdated: OutdatedState | undefined

/** Test-only reset for the process-scoped gate state. */
export function resetVersionGate(): void {
  outdated = undefined
}

/**
 * One clear sentence naming the exact command that fixes an old CLI. This is
 * the only text the gate prints, so it must stay copy-pasteable.
 */
export function outdatedVersionMessage(currentVersion: string, minimumVersion: string): string {
  return (
    `ocbox ${currentVersion} is older than the minimum supported version ` +
    `${minimumVersion}; run: ocbox update`
  )
}

function apiBase(apiUrl: string): string {
  // The issuer is normally an origin, but tolerate a base that already ends in
  // `/v1`, exactly as the sizes request does.
  return apiUrl
    .trim()
    .replace(/\/v1\/?$/, '')
    .replace(/\/+$/, '')
}

/**
 * Reads `minCliVersion` from the API's meta answer. Anything other than a
 * well-formed answer leaves the gate open: an unreachable or older API must
 * never block local work or a command the API itself would accept.
 */
export async function checkCliVersionGate(
  options: VersionGateOptions = {},
): Promise<VersionGateResult> {
  const currentVersion = options.currentVersion ?? cliVersion()
  const apiUrl = options.apiUrl ?? DEFAULT_API_URL
  if (parseVersion(currentVersion) === undefined) {
    outdated = undefined
    return { status: 'skipped', currentVersion }
  }
  const fetchImpl = options.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    outdated = undefined
    return { status: 'unknown', currentVersion }
  }
  let minimumVersion: string | undefined
  // The caller's early-abort and the request's own timeout both apply; either
  // one cancels the meta request and the gate stays open.
  const timeout = AbortSignal.timeout(options.timeoutMilliseconds ?? API_META_TIMEOUT_MILLISECONDS)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([timeout, options.signal])
  try {
    const response = await fetchImpl(`${apiBase(apiUrl)}${API_META_PATH}`, {
      headers: {
        accept: 'application/json',
        'user-agent': `ocbox-cli/${currentVersion}`,
      },
      signal,
    })
    if (!response.ok) {
      outdated = undefined
      return { status: 'unknown', currentVersion, refusedStatus: response.status }
    }
    const body: unknown = await response.json()
    if (body !== null && typeof body === 'object' && 'minCliVersion' in body) {
      const value = (body as { minCliVersion?: unknown }).minCliVersion
      if (typeof value === 'string' && parseVersion(value) !== undefined) {
        minimumVersion = value.trim()
      }
    }
  } catch {
    outdated = undefined
    return { status: 'unknown', currentVersion }
  }
  if (minimumVersion === undefined) {
    outdated = undefined
    return { status: 'unknown', currentVersion }
  }
  if (!isVersionOlder(currentVersion, minimumVersion)) {
    outdated = undefined
    return { status: 'current', currentVersion, minimumVersion }
  }
  const message = outdatedVersionMessage(currentVersion, minimumVersion)
  outdated = { minimumVersion, message }
  return { status: 'outdated', currentVersion, minimumVersion, message }
}

/** How long a successful meta answer is reused before the CLI asks again. */
export const VERSION_GATE_CACHE_MILLISECONDS = 6 * 60 * 60 * 1000

export interface CachedVersionGateOptions extends VersionGateOptions {
  readonly cacheFile: string
  readonly now?: (() => number) | undefined
  readonly maxAgeMilliseconds?: number | undefined
}

/**
 * How long a refusal (the API answered, but not with a meta document) is
 * remembered. The hosted API answers an unauthenticated `/v1/meta` with 401
 * and has no meta route to answer an authenticated one, so without this every
 * command paid the round trip again and learned nothing.
 */
export const VERSION_GATE_REFUSAL_CACHE_MILLISECONDS = 60 * 60 * 1000

/**
 * A refusal is remembered only when it is a definite answer about the route.
 * A timeout, a dropped connection, a 5xx, 408 or 429 are transient: asking
 * again next command is the right thing, so they are not cached.
 */
function isDefiniteRefusal(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429
}

interface VersionGateCacheEntry {
  readonly apiBase: string
  readonly cliVersion: string
  /** Present for a successful answer, absent for a remembered refusal. */
  readonly minCliVersion?: string
  /** Present for a remembered refusal: the HTTP status the API answered. */
  readonly refusedStatus?: number
  readonly checkedAt: number
}

async function readGateCache(path: string): Promise<VersionGateCacheEntry | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return undefined
    const entry = parsed as Partial<VersionGateCacheEntry>
    if (
      typeof entry.apiBase !== 'string' ||
      typeof entry.cliVersion !== 'string' ||
      typeof entry.checkedAt !== 'number' ||
      !Number.isFinite(entry.checkedAt)
    )
      return undefined
    const answered =
      typeof entry.minCliVersion === 'string' && parseVersion(entry.minCliVersion) !== undefined
    const refused =
      typeof entry.refusedStatus === 'number' && isDefiniteRefusal(entry.refusedStatus)
    return answered || refused ? (entry as VersionGateCacheEntry) : undefined
  } catch {
    return undefined
  }
}

/**
 * The version gate with a small on-disk cache. Asking `/v1/meta` before every
 * command added a full round trip (up to the 500 ms timeout) to each
 * invocation; the minimum version changes on releases, not per command, so a
 * successful answer is reused for `VERSION_GATE_CACHE_MILLISECONDS`. The cache
 * is keyed by API base and the running CLI version, so `ocbox update` or a
 * different API re-asks at once. A definite HTTP refusal (a 4xx other than 408
 * and 429) is remembered for a shorter time; timeouts, dropped connections and
 * 5xx answers are never cached. A broken cache file is treated as absent.
 */
export async function checkCliVersionGateCached(
  options: CachedVersionGateOptions,
): Promise<VersionGateResult> {
  const currentVersion = options.currentVersion ?? cliVersion()
  const base = apiBase(options.apiUrl ?? DEFAULT_API_URL)
  const now = options.now ?? Date.now
  const maxAge = options.maxAgeMilliseconds ?? VERSION_GATE_CACHE_MILLISECONDS
  if (parseVersion(currentVersion) !== undefined) {
    const cached = await readGateCache(options.cacheFile)
    const age = cached === undefined ? Number.POSITIVE_INFINITY : now() - cached.checkedAt
    if (
      cached !== undefined &&
      cached.apiBase === base &&
      cached.cliVersion === currentVersion &&
      age >= 0
    ) {
      const minimumVersion = cached.minCliVersion
      if (minimumVersion === undefined) {
        // A remembered refusal leaves the gate open, exactly as a fresh one would.
        if (age < Math.min(maxAge, VERSION_GATE_REFUSAL_CACHE_MILLISECONDS)) {
          outdated = undefined
          return { status: 'unknown', currentVersion, refusedStatus: cached.refusedStatus }
        }
      } else if (age < maxAge) {
        if (!isVersionOlder(currentVersion, minimumVersion)) {
          outdated = undefined
          return { status: 'current', currentVersion, minimumVersion }
        }
        const message = outdatedVersionMessage(currentVersion, minimumVersion)
        outdated = { minimumVersion, message }
        return { status: 'outdated', currentVersion, minimumVersion, message }
      }
    }
  }
  const result = await checkCliVersionGate({ ...options, currentVersion })
  const remember =
    result.minimumVersion !== undefined ||
    (result.refusedStatus !== undefined && isDefiniteRefusal(result.refusedStatus))
  if (remember) {
    const entry: VersionGateCacheEntry = {
      apiBase: base,
      checkedAt: now(),
      cliVersion: currentVersion,
      ...(result.minimumVersion !== undefined
        ? { minCliVersion: result.minimumVersion }
        : { refusedStatus: result.refusedStatus as number }),
    }
    try {
      await mkdir(dirname(options.cacheFile), { recursive: true })
      const temporary = `${options.cacheFile}.${process.pid}.tmp`
      await writeFile(temporary, `${JSON.stringify(entry)}\n`)
      await rename(temporary, options.cacheFile)
    } catch {
      /* A cache that cannot be written only costs the next command a request. */
    }
  }
  return result
}

/**
 * Refuses an API request once the startup gate has established that this CLI
 * is below the server's minimum. Local commands never call this, so they keep
 * their exit status while still printing the startup notice.
 */
export function assertCliVersionSupported(): void {
  if (outdated === undefined) return
  throw new OcboxError({
    code: 'CAPABILITY_UNSUPPORTED',
    // The startup notice already prints the full sentence; a short transport
    // error here keeps one clear line instead of repeating it.
    message: 'Update ocbox before using the hosted API; run: ocbox update',
    details: { reasonCode: CLI_OUTDATED_REASON_CODE },
    requestId: newRequestId(),
  })
}

/** True for the gate's own refusal, which is not a missing server capability. */
export function isCliOutdatedError(error: unknown): boolean {
  return (
    error instanceof OcboxError &&
    error.code === 'CAPABILITY_UNSUPPORTED' &&
    error.details?.['reasonCode'] === CLI_OUTDATED_REASON_CODE
  )
}

/** Resolves the API base from the raw command line before oclif parses flags. */
export function apiUrlFromArgv(
  argv: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
): string {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined || token === '--') break
    const inline = /^--api-url=(.*)$/.exec(token)
    if (inline !== null && inline[1] !== undefined) return inline[1]
    if (token === '--api-url') return argv[index + 1] ?? DEFAULT_API_URL
  }
  // Environment is an index signature; bracket access is required by TypeScript.
  // biome-ignore lint/complexity/useLiteralKeys: see explanation above
  return environment['OCBOX_API_URL'] ?? DEFAULT_API_URL
}
