/**
 * `ocbox auth status` for the ordinary local case, without `@oclif/core` or
 * `zod`.
 *
 * The command reads two small files: the non-secret login metadata
 * (`auth.json`) and the protected credential. Neither grants any server
 * access — every real API call is authenticated and checked by the hosted
 * service on the next request — so answering from disk is safe, and it
 * removes both the framework start and the former hidden identity request.
 *
 * Only the plain "signed in, nothing to repair" path is rendered here. Output
 * goes through `writeFastResult`, a local copy of the one `OutputWriter.result`
 * envelope shape, and the command's own `authStatusLine`, so the human line,
 * the JSON envelope and the exit code are identical. `OutputWriter` itself
 * would drag in `zod` through the typed error model it shares, which is the
 * cost this fast path exists to avoid. Everything else — missing state, stale
 * metadata, an expired access token that needs a refresh, an unreadable
 * credential, `--verify`, any flag this parser does not recreate exactly —
 * returns `undefined` and the real oclif command runs.
 */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { AuthStatusView } from '../auth/service.js'
import { authStatusLine } from '../auth/views.js'
import { resolveCurrentPlatformPaths } from '../platform/paths.js'
import { writeFastResult } from './fast-output.js'

const CLI_CREDENTIAL_PROVIDER = 'ocbox'
const CLI_CREDENTIAL_ACCOUNT_ID = 'default'
/** `DEFAULT_CLIENT_ID` from the auth config; the one the CLI registers as. */
const DEFAULT_CLIENT_ID = 'ocb_cli'
const CANONICAL_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export interface FastAuthStatusInvocation {
  readonly mode: 'human' | 'json' | 'jsonl'
  readonly noColor: boolean
  readonly stateDirectory: string | undefined
}

/**
 * Parses the shapes this renderer reproduces exactly: `auth status` plus
 * `--json`, `--jsonl`, `--no-color` and `--state-dir VALUE|--state-dir=VALUE`,
 * in any order and at most once each. Anything else (including `--verify` and
 * unknown flags, which oclif rejects) returns `undefined`.
 */
export function parseFastAuthStatusArguments(
  argv: readonly string[],
): FastAuthStatusInvocation | undefined {
  const tokens = argv.filter((token) => token.length > 0)
  if (tokens[0] !== 'auth' || tokens[1] !== 'status') return undefined
  let json = false
  let jsonl = false
  let noColor = false
  let stateDirectory: string | undefined
  let sawStateDirectory = false
  for (let index = 2; index < tokens.length; index += 1) {
    const token = tokens[index] as string
    if (token === '--json' && !json) {
      json = true
      continue
    }
    if (token === '--jsonl' && !jsonl) {
      jsonl = true
      continue
    }
    if (token === '--no-color' && !noColor) {
      noColor = true
      continue
    }
    if (token === '--state-dir') {
      const value = tokens[index + 1]
      if (sawStateDirectory || value === undefined) return undefined
      sawStateDirectory = true
      stateDirectory = value
      index += 1
      continue
    }
    if (token.startsWith('--state-dir=') && !sawStateDirectory) {
      sawStateDirectory = true
      stateDirectory = token.slice('--state-dir='.length)
      continue
    }
    return undefined
  }
  if (json && jsonl) return undefined
  return {
    mode: json ? 'json' : jsonl ? 'jsonl' : 'human',
    noColor,
    stateDirectory,
  }
}

/**
 * Parses a JSON file, distinguishing "there is no such file" (`null`) from
 * "it exists but cannot be read or parsed" (`undefined`). Only the former is
 * a fact this renderer can state; the latter belongs to the command's own
 * typed error.
 */
function readJson(path: string): unknown {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function strings(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) return undefined
  if (value.length > 256 || value.some((item: string) => item.length === 0 || item.length > 256)) {
    return undefined
  }
  return value as readonly string[]
}

function timestamp(value: unknown): value is string | null {
  if (value === null) return true
  if (typeof value !== 'string' || !CANONICAL_UTC.test(value)) return false
  const instant = new Date(value)
  return !Number.isNaN(instant.valueOf()) && instant.toISOString() === value
}

interface LoginFacts {
  readonly issuer: string
  readonly clientId: string
  readonly scopes: readonly string[]
  readonly expiresAt: string | null
}

/** The parts of `auth.json` this renderer reads, as loose optional fields. */
interface StoredMetadata {
  readonly schemaVersion?: unknown
  readonly issuer?: unknown
  readonly clientId?: unknown
  readonly expiresAt?: unknown
  readonly updatedAt?: unknown
  readonly scopes?: unknown
  readonly identity?: { kind?: unknown; provider?: unknown; accountId?: unknown } | null
}

/** The parts of the protected credential file this renderer reads. */
interface StoredCredentialFile {
  readonly schemaVersion?: unknown
  readonly key?: { kind?: unknown; provider?: unknown; accountId?: unknown } | null
  readonly credential?: {
    tokenType?: unknown
    accessToken?: unknown
    expiresAt?: unknown
    scopes?: unknown
  } | null
}

/**
 * `auth.json` as `AuthMetadataSchema` validates it. `null` means the file is
 * absent (the logged-out case); `undefined` means it is present but this
 * renderer will not interpret it, so the real command reports its typed error.
 */
function readMetadata(path: string): LoginFacts | null | undefined {
  const parsed = readJson(path)
  if (parsed === null) return null
  if (parsed === undefined || typeof parsed !== 'object') return undefined
  const record = parsed as StoredMetadata
  const identity = record.identity
  if (
    record.schemaVersion !== 1 ||
    typeof record.issuer !== 'string' ||
    record.issuer.length === 0 ||
    record.issuer.length > 512 ||
    typeof record.clientId !== 'string' ||
    record.clientId.length === 0 ||
    record.clientId.length > 128 ||
    !timestamp(record.expiresAt) ||
    typeof record.updatedAt !== 'string' ||
    !timestamp(record.updatedAt) ||
    identity === null ||
    typeof identity !== 'object'
  ) {
    return undefined
  }
  // The CLI stores one fixed credential slot; any other identity is a state
  // the command reports on, not one this renderer will print.
  if (
    identity.kind !== 'hosted-oauth' ||
    identity.provider !== CLI_CREDENTIAL_PROVIDER ||
    identity.accountId !== CLI_CREDENTIAL_ACCOUNT_ID
  ) {
    return undefined
  }
  const scopes = strings(record.scopes)
  if (scopes === undefined) return undefined
  return {
    clientId: record.clientId,
    expiresAt: record.expiresAt as string | null,
    issuer: record.issuer,
    scopes,
  }
}

/**
 * The credential facts from the protected-file fallback: `null` when no
 * credential file exists, `undefined` when the file is present but this
 * renderer will not interpret it (permissions, layout, an OS keychain
 * credential that never lives here).
 *
 * On Unix the store refuses a file whose mode is not 0600 and one that is a
 * symlink; those belong to the command's own protection error, so they return
 * `undefined` rather than a signed-in claim.
 */
function readCredential(
  directory: string,
): { readonly scopes: readonly string[]; readonly expiresAt: string | null } | null | undefined {
  const canonical = `${'hosted-oauth'}\0${CLI_CREDENTIAL_PROVIDER}\0${CLI_CREDENTIAL_ACCOUNT_ID}`
  const name = createHash('sha256').update(canonical).digest('hex')
  const path = join(directory, `${name}.json`)
  if (process.platform !== 'win32') {
    let metadata: Awaited<ReturnType<typeof lstatSync>>
    try {
      metadata = lstatSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      return undefined
    }
    if (metadata.isSymbolicLink() || !metadata.isFile() || (metadata.mode & 0o777) !== 0o600) {
      return undefined
    }
  }
  const parsed = readJson(path)
  if (parsed === null) return null
  if (parsed === undefined || typeof parsed !== 'object') return undefined
  const record = parsed as StoredCredentialFile
  const key = record.key
  const credential = record.credential
  if (
    record.schemaVersion !== 1 ||
    key === null ||
    typeof key !== 'object' ||
    key.kind !== 'hosted-oauth' ||
    key.provider !== CLI_CREDENTIAL_PROVIDER ||
    key.accountId !== CLI_CREDENTIAL_ACCOUNT_ID ||
    credential === null ||
    typeof credential !== 'object'
  ) {
    return undefined
  }
  const scopes = strings(credential.scopes)
  if (
    credential.tokenType !== 'Bearer' ||
    typeof credential.accessToken !== 'string' ||
    credential.accessToken.length === 0 ||
    !timestamp(credential.expiresAt) ||
    scopes === undefined
  ) {
    return undefined
  }
  return { expiresAt: credential.expiresAt as string | null, scopes }
}

/**
 * `normalizeIssuer` without its typed errors: a value it would reject, or
 * would change, is left to the real command so its own error text is used.
 */
function canonicalIssuer(issuer: string): string | undefined {
  if (issuer !== issuer.trim()) return undefined
  let parsed: URL
  try {
    parsed = new URL(issuer)
  } catch {
    return undefined
  }
  const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]']
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    (parsed.protocol === 'http:' && !loopback.includes(parsed.hostname.trim().toLowerCase()))
  ) {
    return undefined
  }
  const normalized = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`
  return normalized === issuer ? normalized : undefined
}

function sameScopes(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const expected = new Set(left)
  return (
    expected.size === left.length &&
    new Set(right).size === right.length &&
    right.every((scope) => expected.has(scope))
  )
}

/**
 * The status view for the two plain states — not logged in, or signed in and
 * current — or `undefined` when the real command would do anything more:
 * clear stale metadata, refresh an expired token, or raise a typed error.
 */
export function localAuthStatus(
  stateDirectory: string,
  credentialDirectory: string | null,
  now: number,
): AuthStatusView | undefined {
  if (credentialDirectory === null) return undefined
  const metadata = readMetadata(join(stateDirectory, 'auth.json'))
  if (metadata === undefined) return undefined
  const credential = readCredential(credentialDirectory)
  if (credential === undefined) return undefined
  if (metadata === null) {
    // No metadata: `status` reports "Not logged in" when no credential is
    // stored, and raises the moved-state error when one is.
    return credential === null ? notLoggedInStatus() : undefined
  }
  if (credential === null) {
    // Stale metadata beside a missing credential is cleared, not printed.
    return undefined
  }
  // `status` refuses a stored issuer, client or scope generation it cannot bind
  // to the credential, and refreshes an expired access token; all belong to the
  // real command.
  if (canonicalIssuer(metadata.issuer) === undefined) return undefined
  if (metadata.clientId !== DEFAULT_CLIENT_ID) return undefined
  if (!sameScopes(metadata.scopes, credential.scopes)) return undefined
  const expiry = credential.expiresAt === null ? null : Date.parse(credential.expiresAt)
  if (expiry !== null && (Number.isNaN(expiry) || expiry <= now)) return undefined
  return {
    accessTokenExpiresAt: credential.expiresAt,
    expired: false,
    expiresAt: credential.expiresAt,
    issuer: metadata.issuer,
    loggedIn: true,
    scopes: credential.scopes,
  }
}

function notLoggedInStatus(): AuthStatusView {
  return {
    accessTokenExpiresAt: null,
    expired: false,
    expiresAt: null,
    issuer: null,
    loggedIn: false,
    scopes: [],
  }
}

/**
 * Runs the local `auth status` when the state is plain and current. Returns
 * the process exit code, or `undefined` when the caller should run oclif.
 */
export function runFastAuthStatus(
  argv: readonly string[],
  options: {
    readonly environment?: NodeJS.ProcessEnv
    readonly now?: number
    readonly stdout?: NodeJS.WriteStream
    readonly stderr?: NodeJS.WriteStream
  } = {},
): number | undefined {
  const invocation = parseFastAuthStatusArguments(argv)
  if (invocation === undefined) return undefined
  const environment = options.environment ?? process.env
  const paths = resolveCurrentPlatformPaths(environment)
  // Environment is an index signature; bracket access is required by TypeScript.
  const fromEnvironment =
    // biome-ignore lint/complexity/useLiteralKeys: environment is an index signature
    environment['OCBOX_STATE_DIR']
  const stateDirectory = resolve(
    invocation.stateDirectory ?? fromEnvironment ?? paths.stateDirectory,
  )
  // The stored identity is fixed to the CLI credential slot, so the metadata
  // check inside `localAuthStatus` is the whole identity check `status` makes.
  const status = localAuthStatus(
    stateDirectory,
    paths.credentialDirectory === null ? null : resolve(paths.credentialDirectory),
    options.now ?? Date.now(),
  )
  if (status === undefined) return undefined
  writeFastResult({
    data: status,
    humanMessage: authStatusLine(status),
    mode: invocation.mode,
    name: 'auth.status',
    now: () => new Date(),
    stdout: options.stdout ?? process.stdout,
  })
  // The command exits 1 when not logged in, so scripts can branch on it.
  return status.loggedIn ? 0 : 1
}
