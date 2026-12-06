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

/**
 * Field names that carry an opaque secret value. The match is by the field's
 * own canonical name (case, `_` and `-` folded away), never by a substring
 * anywhere in the name: `tokenType`, `tokenEndpoint`, `maxTokens`,
 * `tokenizer` and `accessTokenExpiresAt` are public metadata, not secrets, and
 * a name that merely mentions one of these words is left readable.
 */
const SECRET_FIELD_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'bearer',
  'signingkey',
  'encryptionkey',
  'webhooksecret',
  'secretkey',
  'accesskey',
])
/**
 * Credential nouns a field name may end with. Anchored at the end, so
 * `x-api-key`, `clientSecret`, `db_password` and `awsSecretAccessKey` are
 * secrets while `tokenizer`, `maxTokens`, `tokens`, `secrets`, `credentials`
 * and `secretReferenceIds` are not. A plural container (`tokens`,
 * `credentials`, `secrets`) is deliberately not matched: its children are
 * redacted one by one instead of the whole shape being deleted.
 */
const SECRET_FIELD_SUFFIXES: readonly string[] = [
  'apikey',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'clientsecret',
  'privatekey',
  'passphrase',
  'password',
  'secret',
  'token',
  'credential',
  'accesskey',
  'signingkey',
  'encryptionkey',
]
/**
 * Public metadata whose names mention secrets but whose values are not secret:
 * opaque secret-reference locators and the provider's supported exposure modes.
 * Their string values still pass through the value-level credential checks.
 */
const PUBLIC_METADATA_FIELDS: ReadonlySet<string> = new Set([
  'secretexposuremodes',
  'secretreferenceids',
])
/**
 * Fields whose value is command or source output, not metadata. `command` and
 * `argv` are deliberately absent: the command a run was given is metadata
 * (`execution get --json` and `logs --json` must show it), and a command that
 * itself carries a credential is caught by the value-level check.
 */
const OUTPUT_PAYLOAD_FIELDS: ReadonlySet<string> = new Set([
  'stdout',
  'stderr',
  'commandoutput',
  'rawoutput',
  'sourcecontent',
])
/**
 * A plural container whose children are secret values (`tokens: { access,
 * refresh }`). The container's own name is not a secret name, so its scalar
 * children are redacted by the container's field path; the shape is kept. A
 * bare `keys` is deliberately absent: it is a common public map (`{ keys:
 * { name, algorithm } }`), and a secret child inside it is still caught by its
 * own field name.
 */
const SECRET_CONTAINER_FIELDS: ReadonlySet<string> = new Set([
  'tokens',
  'credentials',
  'secrets',
  'passwords',
  'apikeys',
])
/**
 * The `encoding` object beside an encoded stream names the charset of each
 * stream (`{ stdout: 'utf-8' }`). Its children are metadata, never payload, so
 * the payload rule does not apply inside it.
 */
const ENCODING_METADATA_FIELD = 'encoding'
const CHARSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const BASE64_STREAM_DATA = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const PROVIDER_BYOK_NAME =
  /(?:^|_)(?:API_KEY|ACCESS_KEY|SECRET_KEY|TOKEN|PASSWORD|CREDENTIALS?)(?:$|_)/i
/**
 * Query parameters that carry a secret by name: an OAuth authorization code, a
 * signed URL's key or signature, a bearer token. Matched by canonical name in a
 * URL's query string only, so `code=404` in prose and `page_token` cursors stay
 * readable.
 */
const SENSITIVE_QUERY_PARAMETERS: ReadonlySet<string> = new Set([
  'code',
  'key',
  'sig',
  'signature',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'apikey',
  'secret',
  'password',
  'credential',
  'clientsecret',
  'authorization',
  'jwt',
  'xamzsignature',
  'xamzcredential',
  'xamzsecuritytoken',
])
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

/**
 * The longest header segment decoded. A real JWT header is a few hundred
 * bytes; the cap bounds the work a hostile run of `eyJ` prefixes can cause
 * without rejecting any token a service would issue.
 */
const JWT_HEADER_MAX_LENGTH = 4_096

/**
 * A bare JSON Web Token: three base64url segments whose header decodes to a
 * JSON object naming `alg`. A JWT header is the base64url of a JSON object, so
 * it always starts with `eyJ`; that prefix is the cheap gate, and only a part
 * that passes it is decoded. Padding (`=`) is accepted and stripped by the
 * decoder, so a padded token is still recognised.
 */
function isJwtHeader(part: string): boolean {
  if (!part.startsWith('eyJ') || part.length > JWT_HEADER_MAX_LENGTH) return false
  try {
    const header = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as {
      alg?: unknown
    }
    return typeof header.alg === 'string'
  } catch {
    return false
  }
}

/**
 * The name of a query parameter as the field rules read it. A name may be
 * percent-encoded (`%6bey` is `key`), so it is decoded first; a malformed
 * escape is read literally, which can only make the name less likely to match
 * a secret name, never more. `+` is a space in a query, and the canonical
 * field name folds case, `_` and `-` away.
 */
function queryParameterName(raw: string): string {
  // Fast path: a name already made only of lowercase letters and digits is
  // its own canonical form, so the common `key`, `token`, `page` case costs
  // one pass and no allocation.
  let canonical = raw.length > 0
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    if (!((code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39))) {
      canonical = false
      break
    }
  }
  if (canonical) return raw
  let decoded: string
  try {
    decoded = decodeURIComponent(raw.replaceAll('+', ' '))
  } catch {
    decoded = raw
  }
  return canonicalFieldName(decoded)
}

/**
 * True when a parameter value hides a secret-named parameter behind percent
 * encoding, as a callback URL nested in a query does (`next=https%3A%2F%2F…%
 * 3Ftoken%3D…`). The value is decoded a bounded number of times — a
 * double-encoded URL decodes twice — and each decoded form is read as a query
 * body. A malformed escape stops the walk; the value is then left as it was.
 */
function valueHidesSecretParameter(value: string): boolean {
  // Only a value that carries an encoded `?` or `#` can hide a nested query;
  // a plain value costs one scan for `%` and nothing else.
  if (!value.includes('%')) return false
  let decoded = value
  for (let depth = 0; depth < 4; depth += 1) {
    try {
      decoded = decodeURIComponent(decoded)
    } catch {
      return false
    }
    const question = decoded.indexOf('?')
    const hash = decoded.indexOf('#')
    const start = question === -1 ? hash : hash === -1 ? question : Math.min(question, hash)
    if (start !== -1) {
      // One pass over the body, as `redactQueryBody` reads it: each `=` is
      // found as the walk reaches it, so a body of `&`s with no `=` never
      // searches ahead — the shape that made a per-parameter `indexOf('=')`
      // quadratic.
      const body = decoded.slice(start + 1)
      let parameterStart = 0
      let separator = -1
      for (let index = 0; index <= body.length; index += 1) {
        const code = index === body.length ? 0x26 : body.charCodeAt(index)
        if (code === 0x3d && separator === -1) {
          separator = index
          continue
        }
        if (code !== 0x26) continue
        if (
          separator > parameterStart &&
          SENSITIVE_QUERY_PARAMETERS.has(queryParameterName(body.slice(parameterStart, separator)))
        ) {
          return true
        }
        parameterStart = index + 1
        separator = -1
      }
    }
    if (!decoded.includes('%')) return false
  }
  return false
}

/**
 * Redacts the value of every secret-named parameter in one query or fragment
 * body (`a=1&token=x`), keeping each name and the rest of the text readable.
 * A parameter whose value hides a secret-named parameter behind percent
 * encoding is redacted whole, because the nested URL cannot be rewritten
 * without changing its own encoding. A body with no secret-named parameter is
 * returned unchanged.
 */
function redactQueryBody(body: string): string {
  // The body is read once, character by character, and pieces are collected
  // only when a parameter is redacted. A body with no secret-named parameter —
  // the common case, and the one a hostile body repeats tens of thousands of
  // times — allocates nothing and returns the original string. The scan is a
  // single pass: the `=` of a parameter is found as the walk reaches it, never
  // by searching ahead, so a body of `&`s with no `=` cannot go quadratic.
  let pieces: string[] | null = null
  let cursor = 0
  let parameterStart = 0
  let separator = -1
  for (let index = 0; index <= body.length; index += 1) {
    // The end of the body ends the last parameter, as `&` would.
    const code = index === body.length ? 0x26 : body.charCodeAt(index)
    if (code === 0x3d && separator === -1) {
      separator = index
      continue
    }
    if (code !== 0x26) continue
    if (separator > parameterStart && separator < index) {
      const name = body.slice(parameterStart, separator)
      const value = body.slice(separator + 1, index)
      if (
        SENSITIVE_QUERY_PARAMETERS.has(queryParameterName(name)) ||
        valueHidesSecretParameter(value)
      ) {
        pieces ??= []
        pieces.push(body.slice(cursor, parameterStart), `${name}=${REDACTED_VALUE}`)
        cursor = index
      }
    }
    parameterStart = index + 1
    separator = -1
  }
  if (pieces === null) return body
  pieces.push(body.slice(cursor))
  return pieces.join('')
}

/**
 * Replaces the value of every secret-named query parameter in the text with
 * the redaction marker, keeping the parameter name and the rest of the text
 * readable. Every `?` is read, not only the first, so a second URL in the same
 * sentence is scrubbed too; a `#` after a `?` starts a fragment whose own
 * `name=value` pairs (an OAuth implicit-flow `#access_token=…`) are scrubbed
 * the same way. A text with no secret-named parameter is returned unchanged,
 * so `?code=404` in prose and a `?cursor=…` page stay as they are.
 */
function redactSensitiveQueryValues(value: string): string {
  if (!value.includes('?') && !value.includes('#')) return value
  let result = ''
  let cursor = 0
  // The next `?` and `#` at or after the cursor, cached. Each is re-searched
  // only after the cursor passes it, so a body with tens of thousands of `?`
  // and no `#` costs one search for the missing character, not one per
  // iteration — the shape a per-iteration `indexOf` turns quadratic.
  let nextQuestion = value.indexOf('?')
  let nextHash = value.indexOf('#')
  while (cursor < value.length) {
    if (nextQuestion !== -1 && nextQuestion < cursor) {
      nextQuestion = value.indexOf('?', cursor)
    }
    if (nextHash !== -1 && nextHash < cursor) nextHash = value.indexOf('#', cursor)
    const start =
      nextQuestion === -1
        ? nextHash
        : nextHash === -1
          ? nextQuestion
          : Math.min(nextQuestion, nextHash)
    if (start === -1) break
    // The body runs to the next `?`, `#`, or a character that cannot appear in
    // a query (whitespace, a quote, a bracket). That keeps prose punctuation
    // and the next URL out of this body.
    let end = start + 1
    while (end < value.length) {
      const code = value.charCodeAt(end)
      if (code === 0x3f || code === 0x23 || isQueryTerminator(code)) break
      end += 1
    }
    const body = value.slice(start + 1, end)
    const redacted = redactQueryBody(body)
    result += value.slice(cursor, start + 1) + redacted
    cursor = end
  }
  return cursor === 0 ? value : result + value.slice(cursor)
}

/** True for a character that ends a URL's query in ordinary prose. */
function isQueryTerminator(code: number): boolean {
  return (
    isWhitespaceCode(code) ||
    code === 0x22 ||
    code === 0x27 ||
    code === 0x3c ||
    code === 0x3e ||
    code === 0x28 ||
    code === 0x29 ||
    code === 0x5b ||
    code === 0x5d ||
    code === 0x7b ||
    code === 0x7d ||
    code === 0x60
  )
}

/**
 * The complete text scrub every string output passes: credential-shaped
 * values, secret-named query parameters and bare JWTs. A plain string and a
 * decoded stream both call this, so the two paths cannot drift apart.
 */
function scrubText(value: string): string {
  return redactBareJwts(redactSensitiveQueryValues(redactSecretValues(value)))
}

/**
 * Replaces every bare JWT in the text with the redaction marker. The text is
 * read as maximal runs of base64url characters and dots; inside a run, every
 * `eyJ`-prefixed part that is followed by two non-empty parts is a candidate,
 * and a candidate that decodes to a header naming `alg` is replaced together
 * with its next two parts. The scan is linear: each run is read once, the
 * `eyJ` gate rejects ordinary dotted text without decoding it, and each
 * candidate is decoded once. A token embedded in a longer dotted run
 * (`prefix.<jwt>`) is found; the prose around it stays.
 */
const JWT_RUN = /[A-Za-z0-9_.=-]+/g

function redactBareJwts(value: string): string {
  if (!value.includes('.')) return value
  const pieces: string[] = []
  let cursor = 0
  for (const match of value.matchAll(JWT_RUN)) {
    const span = match[0]
    const spanStart = match.index
    // The dot-separated parts of the run, as offsets inside it.
    const parts: Array<readonly [number, number]> = []
    let partStart = 0
    for (let index = 0; index <= span.length; index += 1) {
      if (index === span.length || span[index] === '.') {
        parts.push([partStart, index])
        partStart = index + 1
      }
    }
    let searchFrom = 0
    // The next `eyJ` at or after a position, cached so the scan never rescans
    // the run: a long run whose only `eyJ` sits at the end costs one search,
    // not one per part.
    let prefixAt = span.indexOf('eyJ')
    while (searchFrom + 2 < parts.length) {
      const [firstStart, firstEnd] = parts[searchFrom] ?? [0, 0]
      const [secondStart, secondEnd] = parts[searchFrom + 1] ?? [0, 0]
      const [thirdStart, thirdEnd] = parts[searchFrom + 2] ?? [0, 0]
      if (prefixAt !== -1 && prefixAt < firstStart) prefixAt = span.indexOf('eyJ', firstStart)
      // A token glued to a preceding word character (`_<jwt>`) is one run
      // part, so the header may start inside it. `eyJ` is the header's own
      // prefix, so the search is for that exact three-character string within
      // the part.
      const headerStart = prefixAt !== -1 && prefixAt < firstEnd ? prefixAt : -1
      if (
        headerStart !== -1 &&
        secondStart < secondEnd &&
        thirdStart < thirdEnd &&
        isJwtHeader(span.slice(headerStart, firstEnd))
      ) {
        pieces.push(value.slice(cursor, spanStart + headerStart), REDACTED_VALUE)
        cursor = spanStart + thirdEnd
        searchFrom += 3
        prefixAt = span.indexOf('eyJ', thirdEnd)
        continue
      }
      searchFrom += 1
    }
  }
  if (cursor === 0) return value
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

/** A field name with case, `_` and `-` folded away, for exact-name comparison. */
function canonicalFieldName(key: string): string {
  return key.replaceAll(/[^A-Za-z0-9]/g, '').toLowerCase()
}

/**
 * True when the key names a field that carries an opaque credential value.
 * The decision reads the field's own name: an exact secret name, or a name
 * ending in a credential noun (`clientSecret`, `x-api-key`, `db_password`).
 * A name that merely contains one of those words — `tokenType`,
 * `tokenEndpoint`, `maxTokens`, `tokenizer`, `accessTokenExpiresAt` — is
 * public metadata and stays readable.
 */
function isSensitiveKey(key: string): boolean {
  const canonical = canonicalFieldName(key)
  if (PUBLIC_METADATA_FIELDS.has(canonical)) return false
  if (SECRET_FIELD_NAMES.has(canonical)) return true
  return SECRET_FIELD_SUFFIXES.some((suffix) => canonical.endsWith(suffix))
}

/** True when the key names command or source output rather than metadata. */
function isOutputPayloadKey(key: string): boolean {
  return OUTPUT_PAYLOAD_FIELDS.has(canonicalFieldName(key))
}

/** True when the key is a plural container whose children are secret values. */
function isSecretContainerKey(key: string): boolean {
  return SECRET_CONTAINER_FIELDS.has(canonicalFieldName(key))
}

/** True when the value is a charset map beside an encoded stream (`{ stdout: 'utf-8' }`). */
function isCharsetMap(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value)
  return (
    entries.length > 0 &&
    entries.every(([, item]) => typeof item === 'string' && CHARSET_NAME.test(item))
  )
}

/**
 * True when an environment variable name conventionally carries provider
 * credentials. Environment names are matched more broadly than object fields:
 * a variable is a leaf setting with no public metadata siblings, so a name
 * containing `TOKEN`, `SECRET`, `PASSWORD`, `API_KEY` or `CREDENTIAL` is a
 * credential by convention (`GITHUB_TOKEN`, `MY_SECRET`, `DB_PASSWORD`).
 */
export function isProviderCredentialEnvironmentName(name: string): boolean {
  if (PROVIDER_BYOK_NAME.test(name)) return true
  const canonical = canonicalFieldName(name)
  return (
    SECRET_FIELD_NAMES.has(canonical) ||
    SECRET_FIELD_SUFFIXES.some((suffix) => canonical.endsWith(suffix)) ||
    /(?:secret|credential|password|passphrase|token|authorization|cookie|apikey|privatekey)/.test(
      canonical,
    )
  )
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
 * The decoded text passes the same complete scrub as a plain string — credential
 * values, secret-named query parameters and bare JWTs — so an encoded stream
 * cannot carry what a plain one would hide. The byte counters move with the
 * redacted payload so they still describe the bytes a consumer decodes from
 * `data`; a payload that is not valid UTF-8 is left as it was, because it
 * cannot be read as text and re-encoding it could corrupt binary output.
 */
function redactEncodedStream(
  value: Readonly<Record<string, unknown>>,
  seen: ReadonlySet<object>,
): JsonValue {
  const nextSeen = new Set(seen)
  nextSeen.add(value)
  const output: Record<string, JsonValue> = {}
  const bytes = Buffer.from(String(value['data']), 'base64')
  const decoded = bytes.toString('utf8')
  // A payload that is not valid UTF-8 cannot be read as text, and re-encoding
  // it would replace the invalid bytes, so it is left exactly as it came.
  const isText = Buffer.from(decoded, 'utf8').equals(bytes)
  const redacted = isText ? scrubText(decoded) : decoded
  const retainedBytes = isText ? Buffer.byteLength(redacted, 'utf8') : bytes.length
  const truncated = value['truncated'] === true
  for (const [key, item] of Object.entries(value)) {
    if (key === 'data') {
      output[key] = isText ? Buffer.from(redacted, 'utf8').toString('base64') : String(item)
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
    if (isOutputPayloadKey(key)) findings.push({ kind: 'command-output', path: itemPath })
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
    return scrubText(hideMainLocalPaths(rewritten))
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

  // A prototype-shaped key (`__proto__`, `constructor`) is data here, never a
  // write target: the output object is built with `Object.defineProperty` on a
  // null-prototype base, so a hostile key can neither pollute `Object.prototype`
  // nor be silently dropped from the answer.
  const output = Object.create(null) as Record<string, JsonValue>
  for (const [key, item] of Object.entries(value)) {
    let redacted: JsonValue
    if (isOutputPayloadKey(key) && isEncodedStream(item)) {
      redacted = redactEncodedStream(item, nextSeen)
    } else if (isOutputPayloadKey(key) || isSensitiveKey(key)) {
      redacted = REDACTED_VALUE
    } else if (canonicalFieldName(key) === ENCODING_METADATA_FIELD && isCharsetMap(item)) {
      // The charset map beside an encoded stream is metadata, not payload. Its
      // children are stream names (`stdout`, `stderr`) whose values are charset
      // labels, so the payload rule must not read them. A secret-named child is
      // still redacted: the map's shape is what makes it metadata, not its
      // keys, so a hostile `{ encoding: { accessToken: 'utf-8' } }` cannot use
      // the passthrough to publish a value verbatim.
      const charsetMap = Object.create(null) as Record<string, JsonValue>
      for (const [stream, charset] of Object.entries(item)) {
        Object.defineProperty(charsetMap, stream, {
          configurable: true,
          enumerable: true,
          value: isSensitiveKey(stream) ? REDACTED_VALUE : (charset as JsonValue),
          writable: true,
        })
      }
      redacted = charsetMap
    } else if (isSecretContainerKey(key) && isSecretContainerValue(item)) {
      // A plural container keeps its shape; its scalar children are the
      // secrets, so each one is redacted by the container's field path. The
      // policy reaches through arrays and nested objects too: `tokens: [v]`
      // and `tokens: { access: [v] }` are the same secret, not a generic
      // value that the field-path rule never sees.
      redacted = redactSecretContainer(item, nextSeen)
    } else {
      redacted = redactForOutput(item, nextSeen)
    }
    Object.defineProperty(output, key, {
      configurable: true,
      enumerable: true,
      value: redacted,
      writable: true,
    })
  }
  return output
}

/** True for a plain object (not an array, Date, Error or other class instance). */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * True for a value a secret-container policy can walk: a plain object or an
 * array. A Date, Error or class instance is not a container of secrets, so it
 * keeps the ordinary rules.
 */
function isSecretContainerValue(value: unknown): value is object {
  return Array.isArray(value) || isPlainRecord(value)
}

/**
 * Redacts a plural secret container's scalar children while keeping its shape.
 * The policy reaches through arrays and nested objects, so `tokens: [v]`,
 * `tokens: { access: [v] }` and `credentials: [{ user, pass }]` all redact
 * their scalar leaves; a nested object or array is never flattened to one
 * marker, and a number that is a counter or lifetime (`expiresIn`) stays
 * readable. A secret-named child keeps its own field-path rule, which redacts
 * the whole child whatever its shape.
 */
function redactSecretContainer(value: object, seen: ReadonlySet<object>): JsonValue {
  const nextSeen = new Set(seen)
  nextSeen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretContainerChild(item, nextSeen))
  }
  const output = Object.create(null) as Record<string, JsonValue>
  for (const [key, item] of Object.entries(value)) {
    const redacted: JsonValue = isSensitiveKey(key)
      ? REDACTED_VALUE
      : redactSecretContainerChild(item, nextSeen)
    Object.defineProperty(output, key, {
      configurable: true,
      enumerable: true,
      value: redacted,
      writable: true,
    })
  }
  return output
}

/**
 * One child of a secret container: a scalar is the secret itself, and a nested
 * object or array keeps the container policy. A number is a counter or
 * lifetime and stays readable; `null` and other non-values keep the ordinary
 * conversion.
 */
function redactSecretContainerChild(item: unknown, seen: ReadonlySet<object>): JsonValue {
  if (typeof item === 'string' || typeof item === 'boolean') return REDACTED_VALUE
  if (item !== null && typeof item === 'object' && !seen.has(item)) {
    if (isSecretContainerValue(item)) return redactSecretContainer(item, seen)
  }
  return redactForOutput(item, seen)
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
