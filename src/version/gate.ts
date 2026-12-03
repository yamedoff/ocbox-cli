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
  /**
   * Set when the API answered with an HTTP error status instead of a meta
   * document. A 401 or 404 only says this deployment has no public meta route:
   * the gate stays open and asks again.
   */
  readonly refusedStatus?: number | undefined
  /** How long the answer may be reused, from its `Cache-Control` or the contract. */
  readonly maxAgeMilliseconds?: number | undefined
}

interface OutdatedState {
  readonly minimumVersion: string
  readonly message: string
}

let outdated: OutdatedState | undefined
let installed: string | undefined

/**
 * Records the version `ocbox update` just installed. The startup gate starts
 * beside the command, so its answer describes the copy that was running when
 * the process started; the notice is recomputed from this version afterwards.
 * The stale verdict is dropped with it: it was about a copy that is gone.
 */
export function noteInstalledVersion(version: string): void {
  installed = version
  outdated = undefined
}

/**
 * The version this process is effectively running: the one `ocbox update`
 * installed, when it did, otherwise the version it started with.
 */
export function installedVersion(): string {
  return installed ?? cliVersion()
}

/** Test-only reset for the process-scoped gate state. */
export function resetVersionGate(): void {
  outdated = undefined
  installed = undefined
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

/** How long the contract lets the meta answer be reused. */
export const API_META_MAX_AGE_MILLISECONDS = 5 * 60 * 1000

const MAX_TIMER_MILLISECONDS = 2 ** 31 - 1

/**
 * The answer's own lifetime, from its `Cache-Control: max-age` (the public
 * `/meta` response names `public, max-age=300`), bounded by the contract's
 * five minutes so a deployment cannot pin a stale minimum for longer.
 * `no-store` or `no-cache` means ask every command; no header means the
 * contract's default.
 */
function metaMaxAgeMilliseconds(response: Response): number {
  const cacheControl = response.headers.get('cache-control')
  if (cacheControl === null) return API_META_MAX_AGE_MILLISECONDS
  const directives = cacheControl.split(',').map((directive) => directive.trim().toLowerCase())
  if (directives.includes('no-store') || directives.includes('no-cache')) return 0
  const maxAge = directives
    .map((directive) => /^max-age\s*=\s*"?(\d+)"?$/.exec(directive))
    .find((match) => match !== null)?.[1]
  if (maxAge === undefined) return API_META_MAX_AGE_MILLISECONDS
  return Math.min(Number(maxAge) * 1000, API_META_MAX_AGE_MILLISECONDS, MAX_TIMER_MILLISECONDS)
}

/**
 * The contract's `ApiMeta`: an object with `minCliVersion`, a semantic version
 * string. Unknown fields are ignored, because a newer server may add them.
 */
export function parseApiMeta(body: unknown): string | undefined {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined
  const value = (body as { minCliVersion?: unknown }).minCliVersion
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return parseVersion(trimmed) === undefined ? undefined : trimmed
}

/**
 * Reads `minCliVersion` from the API's public `GET /meta`. Anything other than
 * a well-formed answer leaves the gate open: an unreachable API, one without
 * the route, or one whose answer cannot be read must never block local work or
 * a command the API itself would accept. The request carries no credential —
 * the route is public — and the CLI has none to send before a command starts.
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
  let maxAgeMilliseconds: number | undefined
  // The caller's early-abort and the request's own timeout both apply; either
  // one cancels the meta request and the gate stays open.
  const timeout = AbortSignal.timeout(options.timeoutMilliseconds ?? API_META_TIMEOUT_MILLISECONDS)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([timeout, options.signal])
  try {
    // No `authorization` header: the route is public, so a credential is never
    // needed, and sending one (which this gate cannot obtain before a command
    // starts anyway) would only leak a token to a gate that has no use for it.
    const response = await fetchImpl(`${apiBase(apiUrl)}${API_META_PATH}`, {
      headers: {
        accept: 'application/json',
        'user-agent': `ocbox-cli/${currentVersion}`,
      },
      signal,
    })
    if (!response.ok) {
      // A 401 or 404 means this deployment serves no public meta route (a 401
      // is what an authentication-first router answers for an unknown path, a
      // 404 what an edge that only routes known paths answers); any other
      // error is transient. Neither is a verdict about this CLI, so the gate
      // stays open and the next command asks again.
      outdated = undefined
      return { status: 'unknown', currentVersion, refusedStatus: response.status }
    }
    maxAgeMilliseconds = metaMaxAgeMilliseconds(response)
    const body: unknown = await response.json()
    minimumVersion = parseApiMeta(body)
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
    return { status: 'current', currentVersion, minimumVersion, maxAgeMilliseconds }
  }
  const message = outdatedVersionMessage(currentVersion, minimumVersion)
  outdated = { minimumVersion, message }
  return { status: 'outdated', currentVersion, minimumVersion, message, maxAgeMilliseconds }
}

/**
 * The default lifetime of a cached meta answer, used when the answer names no
 * `Cache-Control` lifetime. The served route names `public, max-age=300` and
 * the contract fixes the same five minutes, so a longer guess would only make
 * the CLI keep a stale minimum after a release raised it.
 */
export const VERSION_GATE_CACHE_MILLISECONDS = API_META_MAX_AGE_MILLISECONDS

export interface CachedVersionGateOptions extends VersionGateOptions {
  readonly cacheFile: string
  readonly now?: (() => number) | undefined
  /** Overrides the answer's own `Cache-Control` lifetime, for tests. */
  readonly maxAgeMilliseconds?: number | undefined
}

interface VersionGateCacheEntry {
  readonly apiBase: string
  readonly cliVersion: string
  readonly minCliVersion: string
  /** How long this answer may be reused, from its `Cache-Control` or the contract. */
  readonly maxAgeMilliseconds?: number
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
      !Number.isFinite(entry.checkedAt) ||
      typeof entry.minCliVersion !== 'string' ||
      parseVersion(entry.minCliVersion) === undefined
    )
      return undefined
    return entry as VersionGateCacheEntry
  } catch {
    return undefined
  }
}

/**
 * The lifetime to reuse a cached answer for: never longer than the contract's
 * five minutes, and never longer than the deployment asked for.
 */
function cacheLifetimeMilliseconds(maxAge: number | undefined): number {
  if (maxAge === undefined || !Number.isFinite(maxAge) || maxAge < 0) {
    return API_META_MAX_AGE_MILLISECONDS
  }
  return Math.min(maxAge, API_META_MAX_AGE_MILLISECONDS)
}

/**
 * The version gate with a small on-disk cache. Asking `/v1/meta` before every
 * command added a full round trip (up to the 500 ms timeout) to each
 * invocation; the minimum version changes on releases, not per command, so a
 * successful answer is reused for the answer's own `Cache-Control` lifetime,
 * which is `public, max-age=300` (five minutes) on the served route and never
 * more than the contract's five minutes. The cache is keyed by API base and
 * the running CLI version, so `ocbox update` or a different API re-asks at
 * once. Only a successful answer is cached: a 401, 404, other HTTP error,
 * timeout or dropped connection asks again next command, because none of them
 * is a verdict about this CLI. A broken cache file, including one written by an
 * older CLI that remembered refusals, is treated as absent, which re-asks once.
 */
export async function checkCliVersionGateCached(
  options: CachedVersionGateOptions,
): Promise<VersionGateResult> {
  const currentVersion = options.currentVersion ?? cliVersion()
  const base = apiBase(options.apiUrl ?? DEFAULT_API_URL)
  const now = options.now ?? Date.now
  if (parseVersion(currentVersion) !== undefined) {
    const cached = await readGateCache(options.cacheFile)
    const age = cached === undefined ? Number.POSITIVE_INFINITY : now() - cached.checkedAt
    if (
      cached !== undefined &&
      cached.apiBase === base &&
      cached.cliVersion === currentVersion &&
      age >= 0 &&
      age < cacheLifetimeMilliseconds(options.maxAgeMilliseconds ?? cached.maxAgeMilliseconds)
    ) {
      const minimumVersion = cached.minCliVersion
      if (!isVersionOlder(currentVersion, minimumVersion)) {
        outdated = undefined
        return { status: 'current', currentVersion, minimumVersion }
      }
      const message = outdatedVersionMessage(currentVersion, minimumVersion)
      outdated = { minimumVersion, message }
      return { status: 'outdated', currentVersion, minimumVersion, message }
    }
  }
  const result = await checkCliVersionGate({ ...options, currentVersion })
  // A `no-store` (or zero-lifetime) answer forbids keeping the value at all,
  // so it is not written either.
  if (
    result.minimumVersion !== undefined &&
    cacheLifetimeMilliseconds(result.maxAgeMilliseconds) > 0
  ) {
    const entry: VersionGateCacheEntry = {
      apiBase: base,
      checkedAt: now(),
      cliVersion: currentVersion,
      minCliVersion: result.minimumVersion,
      ...(result.maxAgeMilliseconds === undefined
        ? {}
        : { maxAgeMilliseconds: result.maxAgeMilliseconds }),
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
 * The one notice the gate prints, built from the version this process is
 * running now. `ocbox update` replaces the package under the running process,
 * so the answer computed at startup (and its message) can name a version that
 * no longer exists; the caller re-derives the sentence from the result here,
 * and the freshly installed version decides whether it is still true.
 */
export function gateNotice(
  result: { readonly status: string; readonly minimumVersion?: string | undefined },
  currentVersion: string = installedVersion(),
): string | undefined {
  if (result.status !== 'outdated' || result.minimumVersion === undefined) return undefined
  if (!isVersionOlder(currentVersion, result.minimumVersion)) return undefined
  return outdatedVersionMessage(currentVersion, result.minimumVersion)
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
