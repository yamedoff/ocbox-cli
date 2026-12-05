import {
  hasHostLocalPath,
  hideMainLocalPaths,
  isAsciiLetter,
  isClassifiableLength,
  isHostLocalToken,
  isSchemeCharacter,
  isServerRouteToken,
  isWhitespaceCode,
  mainLocalPathSpans,
  replaceHostPathTokens,
} from './route-path.js'

/** JSON values accepted by output, logging, and telemetry boundaries. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

export const REDACTED_VALUE = '[REDACTED]'
export const REDACTED_LOCAL_PATH = '[LOCAL_PATH]'

const SENSITIVE_KEY =
  /(?:secret|credential|password|passphrase|token|authorization|cookie|api[_-]?key|private[_-]?key)/i
/**
 * Public metadata whose names mention secrets but whose values are not secret:
 * opaque secret-reference locators and the provider's supported exposure modes.
 * Their string values still pass through the value-level credential checks.
 */
const PUBLIC_METADATA_KEY = /^(?:secretExposureModes|secretReferenceIds)$/
const COMMAND_OUTPUT_KEY =
  /^(?:command|argv|stdout|stderr|command[_-]?output|raw[_-]?output|source[_-]?content)$/i
const BASE64_STREAM_DATA = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const PROVIDER_BYOK_NAME =
  /(?:^|_)(?:API_KEY|ACCESS_KEY|SECRET_KEY|TOKEN|PASSWORD|CREDENTIALS?)(?:$|_)/i
// The credential-shaped alternatives that are safe to write as one regular
// expression. A credential URL (`scheme://user:pass@host`) is *not* one of
// them: its scheme run has to be read whatever its length, and an unbounded
// `[a-z][a-z0-9+.-]*:\/\/` is quadratic — it retries at every `.` and `-` of a
// long `a.a.a…` string that never reaches `://`. It is matched by a linear
// scanner instead (`scanCredentialUrls`), and `hasSecretValue` is the only
// check callers make.
const SECRET_VALUE =
  /(?:-----BEGIN [A-Z ]+PRIVATE KEY-----|\bsk-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{8,}|\bAKIA[A-Z0-9]{12,}|\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*|(?:(?:proxy-)?authorization|(?:set-)?cookie|password|token|secret|api[_-]?key)\s*[:=]\s*\S+)/i
/** A span of the text that a credential URL covers, `scheme://…@` included. */
interface CredentialUrlSpan {
  readonly start: number
  readonly end: number
}

/**
 * The end (exclusive) of the credential URL whose `:` is at `colon`, or `-1`
 * when no userinfo and `@` follow it. `colon` must be the `:` that ends a
 * scheme run and must be followed by `//`. The userinfo run — `[^\s/@]+`, then
 * an `@` — is read once, so a caller that asks about several starts in one
 * scheme run pays for this read once.
 */
function credentialUrlEnd(value: string, colon: number): number {
  if (value.charCodeAt(colon + 1) !== 0x2f || value.charCodeAt(colon + 2) !== 0x2f) return -1
  const length = value.length
  const userinfoStart = colon + 3
  let userinfoEnd = userinfoStart
  while (userinfoEnd < length) {
    const code = value.charCodeAt(userinfoEnd)
    if (isWhitespaceCode(code) || code === 0x2f || code === 0x40) break
    userinfoEnd += 1
  }
  if (userinfoEnd === userinfoStart || value.charCodeAt(userinfoEnd) !== 0x40) return -1
  // A `:` with a character on each side. The password may contain colons, so
  // any colon before the `@` with a character before it and one after it
  // works; the last such colon settles it.
  const separator = value.lastIndexOf(':', userinfoEnd - 2)
  if (separator <= userinfoStart) return -1
  return userinfoEnd + 1
}

/**
 * Scans `value` for credential URLs — `scheme://user:pass@host` — and calls
 * `visit` with each span, left to right, until `visit` returns false. The
 * scheme run is read without a bound: a scheme longer than any real one still
 * puts a username and password on screen, and a run that never reaches `://`
 * costs one pass over the run and nothing more. The scheme run before a `://`
 * is walked back at most once, so unlike the regular expression this
 * replaces, the scan cannot backtrack and its cost is linear in the input.
 *
 * A URL is `[A-Za-z][A-Za-z0-9+.-]*://`, then a userinfo run of at least one
 * character with no whitespace, `/` or `@`, with a `:` that has at least one
 * character on each side, then `@` — exactly what
 * `[a-z][a-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@` matched with the `i` flag.
 * A span starts at the first letter of the scheme run, which is the earliest
 * position the regular expression could have started a match at.
 */
function scanCredentialUrls(value: string, visit: (span: CredentialUrlSpan) => boolean): void {
  const length = value.length
  let search = 0
  while (search < length) {
    const colon = value.indexOf('://', search)
    if (colon === -1) return
    search = colon + 3
    let runStart = colon
    while (runStart > 0 && isSchemeCharacter(value.charCodeAt(runStart - 1))) runStart -= 1
    let start = runStart
    while (start < colon && !isAsciiLetter(value.charCodeAt(start))) start += 1
    if (start === colon) continue
    const end = credentialUrlEnd(value, colon)
    if (end === -1) continue
    if (!visit({ end, start })) return
  }
}

/** True when the value holds a credential-shaped string, a URL's included. */
function hasSecretValue(value: string): boolean {
  if (SECRET_VALUE.test(value)) return true
  let found = false
  scanCredentialUrls(value, () => {
    found = true
    return false
  })
  return found
}

/**
 * Replaces every credential-shaped string with the redaction marker. This
 * walks the text the way the single global regular expression it replaces
 * did: at each position the regular expression's alternatives are tried
 * first, then the URL alternative. A match is replaced whole and the walk
 * resumes after it, exactly as `String.replace` with a global regular
 * expression does, so a later match that starts inside an earlier one is
 * skipped, and a URL that starts inside an earlier match is never tried —
 * both as the one regular expression had it.
 *
 * The URL test at a position is the bounded part: a letter starts a valid URL
 * only when the scheme run after it reaches a `:` followed by `//`. That run
 * and its userinfo are read once and the answer is reused for every later
 * position inside the same run, so the walk stays linear even when a long
 * run ends in `://` with no credentials after it.
 */
function redactSecretValues(value: string): string {
  const sticky = new RegExp(SECRET_VALUE.source, 'giy')
  const pieces: string[] = []
  let cursor = 0
  let index = 0
  // The state of the scheme run the walk is inside: positions up to `runLimit`
  // share the `:` at `runColon`, and `runEnd` is the credential URL's end (or
  // -1 when the run ends in `:` with no credential after it).
  let runLimit = 0
  let runColon = -1
  let runEnd = -1
  while (index < value.length) {
    sticky.lastIndex = index
    const match = sticky.exec(value)
    if (match !== null) {
      pieces.push(value.slice(cursor, index), REDACTED_VALUE)
      index = sticky.lastIndex
      cursor = index
      continue
    }
    if (index >= runLimit) {
      // Read the scheme run that starts here (or at the next scheme
      // character): every position from `index` up to the run's colon shares
      // the same answer, so the run and its userinfo are read once.
      let cursorRun = index
      while (cursorRun < value.length && isSchemeCharacter(value.charCodeAt(cursorRun))) {
        cursorRun += 1
      }
      runColon = cursorRun
      runEnd = -1
      if (value.charCodeAt(cursorRun) === 0x3a) runEnd = credentialUrlEnd(value, cursorRun)
      runLimit = runEnd === -1 ? cursorRun + 1 : runEnd
    }
    if (
      runEnd !== -1 &&
      isAsciiLetter(value.charCodeAt(index)) &&
      // The scheme run must run from this letter to the `:` — a letter before
      // a non-scheme character cannot reach `://` from here.
      index < runColon
    ) {
      pieces.push(value.slice(cursor, index), REDACTED_VALUE)
      index = runEnd
      cursor = index
      continue
    }
    index += 1
  }
  pieces.push(value.slice(cursor))
  return pieces.join('')
}

export type SensitiveMaterialKind =
  | 'command-output'
  | 'credential-field'
  | 'credential-value'
  | 'local-path'
  | 'provider-byok'

export interface SensitiveMaterialFinding {
  readonly kind: SensitiveMaterialKind
  readonly path: readonly (string | number)[]
}

function normalizedKey(key: string): string {
  return key.replaceAll(/[^A-Za-z0-9_-]/g, '_')
}

/** True when the key names a field that carries credential material. */
function isSensitiveKey(key: string): boolean {
  const normalized = normalizedKey(key)
  if (PUBLIC_METADATA_KEY.test(normalized)) return false
  return SENSITIVE_KEY.test(normalized)
}

/** True when an environment variable name conventionally carries provider credentials. */
export function isProviderCredentialEnvironmentName(name: string): boolean {
  return PROVIDER_BYOK_NAME.test(name) || SENSITIVE_KEY.test(normalizedKey(name))
}

/** True when the value is a base64 stream object, as `exec --json` emits. */
function isEncodedStream(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const { encoding, data } = value as { encoding?: unknown; data?: unknown }
  return encoding === 'base64' && typeof data === 'string' && BASE64_STREAM_DATA.test(data)
}

/**
 * Keeps the encoded stream shape but redacts secret-shaped values in its decoded
 * text. Only the `data` payload is touched; the other fields keep normal rules.
 * The byte counters move with the redacted payload so they still describe the
 * bytes a consumer decodes from `data`.
 */
function redactEncodedStream(
  value: Readonly<Record<string, unknown>>,
  seen: ReadonlySet<object>,
): JsonValue {
  const nextSeen = new Set(seen)
  nextSeen.add(value)
  const output: Record<string, JsonValue> = {}
  const decoded = Buffer.from(String(value['data']), 'base64').toString('utf8')
  const redacted = redactSecretValues(decoded)
  const retainedBytes = Buffer.byteLength(redacted, 'utf8')
  const truncated = value['truncated'] === true
  for (const [key, item] of Object.entries(value)) {
    if (key === 'data') {
      output[key] = Buffer.from(redacted, 'utf8').toString('base64')
    } else if (key === 'retainedBytes' && typeof item === 'number') {
      output[key] = retainedBytes
    } else if (key === 'totalBytes' && typeof item === 'number') {
      // A truncated stream keeps the total the command produced; an
      // untruncated stream has no other total than its redacted bytes.
      output[key] = truncated ? Math.max(item, retainedBytes) : retainedBytes
    } else {
      output[key] = redactForOutput(item, nextSeen)
    }
  }
  return output
}

/**
 * Finds material that must not cross persistence or telemetry boundaries.
 * Findings contain schema paths only; the sensitive values are never copied.
 */
export function findSensitiveMaterial(
  value: unknown,
  path: readonly (string | number)[] = [],
  seen: ReadonlySet<object> = new Set<object>(),
): readonly SensitiveMaterialFinding[] {
  if (typeof value === 'string') {
    const findings: SensitiveMaterialFinding[] = []
    if (hasSecretValue(value)) findings.push({ kind: 'credential-value', path })
    // A string past the field cap is refused as host-local, the same refusal
    // the public-error schema makes. The path scan is skipped for it — the cap
    // exists to bound that scan — but `redactForOutput` still scans it. A
    // finding is a refusal, and nothing that long can be published. Main's
    // backstop applies here too: persistence accepts nothing output or the
    // public-error boundary would refuse.
    if (
      !isClassifiableLength(value) ||
      hasHostLocalPath(value) ||
      mainLocalPathSpans(value).length > 0
    ) {
      findings.push({ kind: 'local-path', path })
    }
    return findings
  }
  if (value === null || typeof value !== 'object') return []
  if (seen.has(value)) return []

  const nextSeen = new Set(seen)
  nextSeen.add(value)
  const findings: SensitiveMaterialFinding[] = []

  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      findings.push(...findSensitiveMaterial(item, [...path, index], nextSeen))
    }
    return findings
  }

  for (const [key, item] of Object.entries(value)) {
    const itemPath = [...path, key]
    if (COMMAND_OUTPUT_KEY.test(key)) findings.push({ kind: 'command-output', path: itemPath })
    if (isSensitiveKey(key)) {
      findings.push({ kind: 'credential-field', path: itemPath })
    }
    if (isProviderCredentialEnvironmentName(key)) {
      findings.push({ kind: 'provider-byok', path: itemPath })
    }
    findings.push(...findSensitiveMaterial(item, itemPath, nextSeen))
  }
  return findings
}

/**
 * Recursively converts arbitrary values into safe JSON. Credential fields,
 * command output, token-shaped strings, and host-local paths are redacted.
 */
export function redactForOutput(value: unknown, seen: ReadonlySet<object> = new Set()): JsonValue {
  if (value === null) return null
  if (typeof value === 'string') {
    if (hasSecretValue(value)) return REDACTED_VALUE
    // One rule for every token, as on main: a hosted URL that names no place
    // on this disk (an issuer, an ordinary page) is left alone, and any token
    // that does is replaced whole. A URL with one local query value is
    // therefore hidden whole too; hiding it all is the safe side, and "any
    // span found" and "replace the token" cannot disagree.
    const rewritten = replaceHostPathTokens(value, (token) =>
      isHostLocalToken(token) && !isServerRouteToken(token) ? REDACTED_LOCAL_PATH : token,
    )
    // The backstop: main's frozen rule over this head's own output, so a token
    // this head's scanner missed is still hidden. A leak against main is
    // impossible by construction apart from the DECIDE-1 route widenings; see
    // `hideMainLocalPaths`.
    return hideMainLocalPaths(rewritten)
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
    return null
  }
  if (seen.has(value)) return '[CIRCULAR]'

  const nextSeen = new Set(seen)
  nextSeen.add(value)
  if (Array.isArray(value)) return value.map((item) => redactForOutput(item, nextSeen))
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactForOutput(value.message, nextSeen),
    }
  }

  const output: Record<string, JsonValue> = {}
  for (const [key, item] of Object.entries(value)) {
    if (COMMAND_OUTPUT_KEY.test(key) && isEncodedStream(item)) {
      output[key] = redactEncodedStream(item, nextSeen)
    } else if (COMMAND_OUTPUT_KEY.test(key) || isSensitiveKey(key)) {
      output[key] = REDACTED_VALUE
    } else {
      output[key] = redactForOutput(item, nextSeen)
    }
  }
  return output
}

const TELEMETRY_FIELDS = new Set([
  'schemaVersion',
  'event',
  'provider',
  'code',
  'success',
  'retryable',
  'requestId',
  'operationId',
  'sessionId',
  'sandboxId',
  'executionId',
  'durationMilliseconds',
  'count',
  'bytes',
  'clientVersion',
])

/**
 * Telemetry is a flat allowlist, not a copy of user-visible output. Arbitrary
 * objects, names, commands and environment/source metadata are never captured.
 */
export function sanitizeTelemetryPayload(value: unknown): JsonValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key, item]) =>
        TELEMETRY_FIELDS.has(key) &&
        (typeof item === 'boolean' ||
          (typeof item === 'number' && Number.isFinite(item)) ||
          (typeof item === 'string' &&
            item.length <= 128 &&
            /^[A-Za-z0-9._:-]+$/.test(item) &&
            !hasSecretValue(item))),
    ),
  ) as JsonValue
}
