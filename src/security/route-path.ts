/**
 * The local-path and server-route rules both redaction definition sites share:
 * the output redactor (`redactForOutput`, `findSensitiveMaterial`) and the
 * public-error schemas (`RedactedDetailsSchema`, message and provider-code
 * refinement). Classifying in one place is what keeps a backticked path
 * redacted by output and refused by the schema, rather than one of the two.
 *
 * A *route* is one of the templates below: a web-app page or API route the
 * hosted service names in a message or next step. Those describe the service,
 * not the caller's machine, so they are kept. Everything else that looks like a
 * slash path stays host-local.
 */

/**
 * The longest string the public-error schemas accept in a string field. It is
 * the cap `SafeJsonValueSchema` puts on a detail value, and the message and
 * provider-code schemas are smaller still. Callers that take text from outside
 * the process refuse a longer string before classifying it, so a server body of
 * any size costs no more than the field it could end up in.
 */
export const MAX_CLASSIFIED_LENGTH = 4_096

/** True when a string is short enough to be classified. */
export function isClassifiableLength(value: string): boolean {
  return value.length <= MAX_CLASSIFIED_LENGTH
}

/**
 * A host-local token: a Windows drive path (`C:\x`, `C:/x`, `C://x`), a UNC
 * path (`\\host\share` and the POSIX spelling `//host/share`), or a rooted
 * POSIX path. The leading separator the rule consumes (whitespace, `"`, `'`,
 * the backtick that wraps a path in prose, `(` or `=`) stays in the match, so a
 * caller that keeps a token can keep it whole. A bare `/` is a token too.
 *
 * URLs are tokens too, and the scheme decides what they are:
 *
 * - A URL under a scheme that names a hosted place — `http(s):`, `ssh:`,
 *   `git:`, `ws:`, `wss:` and a `+`-compound of one (`git+ssh:`) — is not a
 *   host-local token *unless what follows the `://` is itself a local path*.
 *   The service links to its own pages over https, and a git remote names a
 *   repository on a server, not the caller's disk; a trailing slash changes
 *   nothing: `ssh://git@host` and `ssh://git@host/` are the same origin. But a
 *   hosted scheme may still carry a path on the caller's own disk — a drive
 *   path (`https://C:/Users/Ada`, `https://host/C:/Users/Ada`), a UNC path
 *   (`https://\\server\share`) or a home path (`https://~/x`) — so the part
 *   after the `://` is read for a local path form, and so is each *value* in
 *   its query and fragment. What follows an authority (`https://host/home/ada`)
 *   is a path on that host and stays visible; a query value that is another
 *   hosted page (`https://example.com/view?u=https://other.example/x`) keeps
 *   its target visible too. But a query or fragment value that is a local path
 *   is a place on this disk: `https://host/x?path=C:\Users\Ada` and
 *   `https://host/v1/sizes#aC:\Users\Ada` are host-local. A value is read by
 *   the same rule a bare token is, so a `scheme://` in it is never read as a
 *   drive letter.
 * - Any other scheme (`file:`, `smb:`, `ftp:`, `vscode:`, `nfs:` and every
 *   unknown one) names a disk somewhere, so the URL is a token with or without
 *   a path: `smb://host` and `smb://host/` are both redacted. `file:` with a
 *   single slash (`file:/home/ada`) is the same location spelled without an
 *   authority, so it is a token too. A scheme run past 32 characters is not one
 *   any browser accepts; the token is then read by the drive/UNC forms, which
 *   find nothing, exactly as the old single rule did.
 *
 * A home-relative path (`~/x`, `~/.ssh/id_rsa`, `~root/x`) names a place on the
 * caller's disk too, so it is host-local as well.
 *
 * The matcher is a hand-written scanner rather than one regular expression. A
 * scheme alternative whose run backtracks (`[A-Za-z][A-Za-z0-9+.-]+:\/\/`)
 * retries at every `.` and `-` of a long `a.a.a…` string that never reaches
 * `://`, which is quadratic: 200 KB cost seconds and 1 MiB minutes. The
 * scanner advances at least one character per step and jumps over each token it
 * finds, so its cost is linear in the input; the scheme run is also bounded to
 * 32 characters, which no real scheme exceeds.
 */
export interface HostPathMatch {
  /** The matched text, including a consumed leading separator. */
  readonly token: string
  readonly index: number
}

/**
 * The whitespace characters `\s` covers, by code point. The set holds exactly
 * the characters `/^\s$/` matches over the whole Unicode range.
 */
const WHITESPACE_CODES = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005,
  0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
])

/**
 * The separators a token may begin after, kept in the match: every character
 * `/^\s$/` matches — an ASCII space and tab, but also U+00A0, U+1680, U+2028,
 * U+3000, U+FEFF and the rest — plus the quotes and punctuation the old
 * lookbehind accepted. A path preceded by a non-breaking space is a token
 * exactly as one preceded by an ASCII space is. Every whitespace character is
 * one UTF-16 code unit, so `text[index - 1]` names it whole.
 */
const HOST_PATH_SEPARATORS = new Set([
  ...Array.from(WHITESPACE_CODES, (code) => String.fromCharCode(code)),
  '"',
  "'",
  '`',
  '(',
  '=',
])
const LEADING_SEPARATOR = /^[\s"'`(=]+/
const TRAILING_BACKTICK = /`$/

/**
 * True when the code unit is whitespace as JavaScript defines it — exactly the
 * characters `/^\s$/` matches. Shared with the credential-URL scan, whose
 * userinfo stops at whitespace, `/` and `@`.
 */
export function isWhitespaceCode(code: number): boolean {
  return WHITESPACE_CODES.has(code)
}

/**
 * True when the code point ends a token body: whitespace or a quote. The code
 * point is read directly, so a scan over a long body does not allocate a
 * string per character.
 */
function isDelimiterCode(code: number): boolean {
  return code === 0x22 || code === 0x27 || WHITESPACE_CODES.has(code)
}

/** True for `[A-Za-z]`, the first character a URL scheme may start with. */
export function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)
}

function isAsciiAlphanumeric(code: number): boolean {
  return isAsciiLetter(code) || (code >= 0x30 && code <= 0x39)
}

/**
 * `[A-Za-z0-9+.-]`, a URL scheme character. Shared with the credential-URL
 * scan, which reads an unbounded scheme run.
 */
export function isSchemeCharacter(code: number): boolean {
  return isAsciiAlphanumeric(code) || code === 0x2b || code === 0x2e || code === 0x2d
}

/** The longest scheme run the scanner reads, colon excluded. */
const MAX_SCHEME_LENGTH = 32

/**
 * Schemes that name a hosted place rather than a disk. A URL under one of these
 * is a host-local token only when what follows the `://` is itself a local path
 * (see `isHostLocalToken`). A `+`-compound scheme (`git+ssh:`) is judged by its
 * last segment.
 *
 * The list holds real network schemes only. An ordinary English word that
 * happens to end in one of them (`oauth`, `auth`, `news`, `views`, `k8s`, …) is
 * not a scheme any client accepts, and listing it here used to hide a local
 * path behind it: `oauth://C:/Users/Ada` was read as a hosted place and stayed
 * visible. A scheme whose name ends in a digit (`ssh2:`) is not a scheme a
 * client accepts either, and is not listed for the same reason.
 *
 * False positives are costly the other way round: `https://` may not contain a
 * drive path like `s://` or a UNC path, so any letter sequence ending in a
 * scheme name has to be set aside as a whole.
 */
const NETWORK_SCHEMES = new Set(['http', 'https', 'ssh', 'git', 'ws', 'wss'])

/**
 * Reads the scheme run that starts at `index`: a letter followed by up to
 * `MAX_SCHEME_LENGTH - 1` scheme characters, then `:`. Returns the colon's
 * index, or null when the run does not end in a colon.
 */
function readScheme(text: string, index: number): number | null {
  if (!isAsciiLetter(text.charCodeAt(index))) return null
  const limit = Math.min(text.length, index + MAX_SCHEME_LENGTH)
  let cursor = index + 1
  while (cursor < limit && isSchemeCharacter(text.charCodeAt(cursor))) cursor += 1
  return text.charCodeAt(cursor) === 0x3a ? cursor : null
}

/** Reads `[^\s"']*` from `start`, stopping at whitespace, `"` or `'`. */
function readDelimited(text: string, start: number): number {
  let cursor = start
  while (cursor < text.length) {
    if (isDelimiterCode(text.charCodeAt(cursor))) break
    cursor += 1
  }
  return cursor
}

/**
 * The scheme a token path starts with, lowercased and without the colon. The
 * run is bounded exactly as the scanner bounds it, so the scanner and this rule
 * cannot disagree about whether a token is a URL. A run past the bound is not a
 * scheme any browser accepts; the token is then read by the drive/UNC/POSIX
 * forms, which is also what the old single rule did with it.
 */
function schemeOf(path: string): string | null {
  const match = /^([A-Za-z][A-Za-z0-9+.-]{0,31}):/.exec(path)
  return match === null ? null : (match[1] as string).toLowerCase()
}

/** The last segment of a `+`-compound scheme (`git+ssh` -> `ssh`). */
function schemeFamily(scheme: string): string {
  const plus = scheme.lastIndexOf('+')
  return plus === -1 ? scheme : scheme.slice(plus + 1)
}

/** A drive path or UNC path's leading form, for the base rule. */
const DRIVE_PATH_ANYWHERE = /[A-Za-z]:[\\/]/
const UNC_POSIX_PREFIX = /^\/\/[^/\s]+\//
const UNC_WINDOWS = /^\\\\[^\\]+\\/
const ROOTED_POSIX = /^\/(?!\/)/
/**
 * A home-relative path: `~/x`, `~/.ssh/id_rsa` and the `~user/x` spelling. The
 * `~` starts the path, so it may only follow a separator the rule consumes, and
 * a bare `~` (an approximation sign in prose) is not one. A user name starts
 * with a letter or `_`, as POSIX user names do, so a ratio written with a tilde
 * (`~5/6 of the total`) stays visible.
 */
const HOME_RELATIVE = /^~(?:[A-Za-z_][A-Za-z0-9._-]*[\\/]|[\\/])/

/**
 * True when a path names a place on a disk: a drive path (anywhere, so
 * `aC:\Users\Ada` is caught), a UNC path in either spelling, a rooted POSIX
 * path, or a home-relative path. A bare `/` is a rooted POSIX path too.
 */
function isLocalPathForm(path: string): boolean {
  return (
    DRIVE_PATH_ANYWHERE.test(path) ||
    UNC_WINDOWS.test(path) ||
    UNC_POSIX_PREFIX.test(path) ||
    ROOTED_POSIX.test(path) ||
    HOME_RELATIVE.test(path)
  )
}

/** A UNC path's leading form anywhere in a string (`\\host\share`). */
const UNC_WINDOWS_ANYWHERE = /\\\\[^\\]+\\/

/**
 * True when a string written after a hosted scheme's `://` names a drive path
 * or a UNC path. A drive path counts anywhere in the URL's path — as the whole
 * remainder (`https://C:/Users/Ada`) or as a later segment
 * (`https://host/C:/Users/Ada`) — as it did under main's rule. The one shape
 * that is not a drive path is a `scheme://` tail: `letter://` preceded by a
 * word character (`https://host/a/https://b`), where the `s` is the last letter
 * of the inner scheme and not a drive letter. A single-slash `letter:/` is
 * never a scheme tail (a drive path with one separator is main's `C:/`).
 *
 * The run is read once, left to right, so the caller pays for it once per
 * string.
 */
function hasDriveOrUncPath(path: string): boolean {
  if (UNC_WINDOWS_ANYWHERE.test(path)) return true
  for (let index = 0; index + 2 < path.length; index += 1) {
    if (!isAsciiLetter(path.charCodeAt(index))) continue
    if (path.charCodeAt(index + 1) !== 0x3a) continue
    const next = path.charCodeAt(index + 2)
    if (next !== 0x2f && next !== 0x5c) continue
    const doubled = next === 0x2f && index + 3 < path.length && path.charCodeAt(index + 3) === 0x2f
    if (doubled && index > 0 && isAsciiAlphanumeric(path.charCodeAt(index - 1))) continue
    return true
  }
  return false
}

/**
 * The end of the URL's path: the first `?` (query) or `#` (fragment), if any,
 * or the whole string. What follows is the query or fragment, which is read
 * separately (see `hasLocalPathInValues`).
 */
function urlPathEnd(rest: string): number {
  const query = rest.indexOf('?')
  const fragment = rest.indexOf('#')
  if (query === -1 && fragment === -1) return rest.length
  if (query === -1) return fragment
  if (fragment === -1) return query
  return Math.min(query, fragment)
}

/** The deepest query the rule follows before it stops; see `MAX_NESTED_URL_DEPTH`. */
const MAX_NESTED_URL_DEPTH = 16

/**
 * True when a URL's path, or a query or fragment *value*, names a place on the
 * caller's disk. `text` is the path part of a URL whose `scheme://` (and, at a
 * query value, the value's own scheme and authority) has been taken off.
 *
 * The path's authority rules still apply: a path that starts with `/` or `~`
 * was written without an authority (`ssh:///home/ada`, `https://~/x`), so it
 * is read as a bare token's path; otherwise the first segment is an authority
 * (`host`, `user@host:port`) and a drive or UNC path anywhere in what follows
 * names the caller's disk.
 *
 * A query or fragment is split into its `&`-separated parameters, and each
 * parameter into a name and a value at its first `=`; only the *values* are
 * read, because a parameter's name is a label (`?path=…`) and never a
 * location. A value is read by the same rule, so a nested URL is read as a URL
 * (`?u=https://other.example/x` stays visible) and a nested query is followed
 * (`?u=https://b?x=/c` is host-local) up to `MAX_NESTED_URL_DEPTH` levels.
 *
 * Every character belongs to one piece and is looked at a constant number of
 * times, so the cost is linear in the string.
 */
function isLocalPathInUrl(text: string, depth = 0): boolean {
  if (text === '') return false
  const pathEnd = urlPathEnd(text)
  const path = text.slice(0, pathEnd)
  if (path !== '') {
    if (path.startsWith('/') || path.startsWith('~')) {
      if (isLocalPathForm(path)) return true
    } else if (hasDriveOrUncPath(path)) {
      return true
    } else if (hasLocalPathAfterEquals(path, depth)) {
      // A drive path on the far side of an `=` in the path is a path too:
      // `https+git://views.ws=/flowssh2` has one after the authority. The
      // path is never read as a bare value: `localhost:8080` is an authority,
      // and the `localhost:` in it is not a scheme.
      return true
    }
  }
  if (pathEnd === text.length) return false
  // The query or fragment, without the `?` or `#` that opens it.
  return hasLocalPathInValues(text.slice(pathEnd + 1), depth)
}

/**
 * True when a URL path holds an `=` whose value names a place on the caller's
 * disk (`https+git://views.ws=/flowssh2`). Only the value side of an `=` is
 * read: the authority before it (`views.ws`, `host:443`) is a host name, and a
 * host name is never a scheme or a drive path. A path with no `=` costs one
 * pass.
 */
function hasLocalPathAfterEquals(path: string, depth: number): boolean {
  // One forward walk over the path; `indexOf` from each parameter's start
  // would rescan a long run of `&`s up to a distant `=`, which is quadratic.
  let cursor = 0
  let equals = -1
  while (cursor <= path.length) {
    const code = cursor < path.length ? path.charCodeAt(cursor) : 0x26
    if (code === 0x26) {
      if (equals !== -1 && isLocalPathValue(path, equals + 1, cursor, depth)) return true
      equals = -1
    } else if (equals === -1 && code === 0x3d) {
      equals = cursor
    }
    cursor += 1
  }
  return false
}

/**
 * True when a query, fragment, or URL path's text holds a parameter whose
 * value names a place on the caller's disk. The text is split at each `&` into
 * parameters, and each parameter at its first `=` into a name and a value;
 * names are not read, because a parameter's name is a label (`?path=…`) and
 * never a location.
 *
 * A value after `=` is read by the full value rule — every local-path form
 * counts there, `=` being main's separator (`?next=/home/ada` is a place on
 * this disk). A parameter with no `=` is a bare piece, and there the rule
 * mirrors main exactly: main's token rule sees a rooted POSIX path only after
 * one of its separators (`=`, a space, a quote, `(`), and neither `#` nor `&`
 * is one, so `#/home/ada` names no place on this disk and stays visible. A
 * drive path in the same fragment (`#aC:\\Users\\Ada`) is caught, because
 * main's drive form needs no separator; a piece that is a whole URL is read as
 * a URL (`#https://other.example/x` is another page).
 *
 * Each parameter is found by one forward walk — `indexOf` from the current
 * position would rescan the whole string on every parameter, which is
 * quadratic in the number of parameters — and each character is looked at a
 * constant number of times.
 */
function hasLocalPathInValues(text: string, depth: number): boolean {
  let parameterStart = 0
  while (parameterStart <= text.length) {
    // Read the parameter up to its `&`, noting the first `=`.
    let parameterEnd = parameterStart
    let equals = -1
    while (parameterEnd < text.length) {
      const code = text.charCodeAt(parameterEnd)
      if (code === 0x26) break
      if (equals === -1 && code === 0x3d) equals = parameterEnd
      parameterEnd += 1
    }
    if (equals !== -1) {
      if (isLocalPathValue(text, equals + 1, parameterEnd, depth)) return true
    } else if (parameterStart < parameterEnd) {
      if (isLocalPathInBarePiece(text, parameterStart, parameterEnd, depth)) return true
    }
    parameterStart = parameterEnd + 1
  }
  return false
}

/**
 * True when a query or fragment parameter with no `=` names a place on the
 * caller's disk. Main's token rule saw such a piece as part of one run, so:
 *
 * - a drive path (`#aC:\Users\Ada`) or a UNC path (`#\\server\share`) is
 *   caught anywhere in the piece, both forms needing no separator;
 * - a rooted POSIX path is caught only when it opens the piece after the `?`
 *   or `#` — neither `#` nor `&` is a separator main's rule accepts, and a
 *   `/` after another character has no separator before it (`#/home/ada`
 *   stays visible, as it did on main);
 * - a home path and a URL are read from the piece's start, a home path
 *   needing the separator main required.
 */
function isLocalPathInBarePiece(text: string, start: number, end: number, depth: number): boolean {
  const first = text.charCodeAt(start)
  const rooted = first === 0x2f && text.charCodeAt(start + 1) !== 0x2f
  if (!rooted && isLocalPathValue(text, start, end, depth)) return true
  return hasDriveOrUncPath(text.slice(start, end))
}

/**
 * True when the value `text[start, end)` names a place on the caller's disk.
 * `start` is just after the `=` between a parameter's name and its value, or
 * the start of a bare query or fragment piece.
 *
 * A value that is a URL — hosted or not — is read by the URL rule: another
 * hosted page stays visible, while a disk scheme (`ftp://`) is host-local. The
 * scheme run is read from this value's start only, so a `host:port` in the
 * middle is never a scheme. A drive path (`C:\\Users\\Ada`, `aC:\\Users\\Ada`)
 * or a UNC path is host-local anywhere in the value; a rooted POSIX path or a
 * home path counts at the value's start, where main's separator rule would
 * have seen it.
 */
function isLocalPathValue(text: string, start: number, end: number, depth: number): boolean {
  if (start >= end) return false
  const length = end - start
  const scheme = valueScheme(text, start, end)
  // A one-letter "scheme" is a drive letter (`C:/…`), exactly as on the token
  // rule: only a run of two or more characters names a scheme at all.
  if (scheme !== null && scheme.length > 1) {
    const schemeEnd = start + scheme.length + 3
    if (!NETWORK_SCHEMES.has(schemeFamily(scheme))) return true
    return depth < MAX_NESTED_URL_DEPTH && isLocalPathInUrl(text.slice(schemeEnd, end), depth + 1)
  }
  const first = text.charCodeAt(start)
  // A value that starts with `//` is the POSIX UNC spelling; one that starts
  // with a single `/` is a rooted POSIX path. A bare `/` names nothing, as it
  // does not at the end of text.
  if (first === 0x2f) {
    if (length > 1 && text.charCodeAt(start + 1) === 0x2f) return true
    return length > 1 && isLocalPathForm(text.slice(start, end))
  }
  if (first === 0x7e && HOME_RELATIVE.test(text.slice(start, end))) return true
  return hasDriveOrUncPath(text.slice(start, end))
}

/**
 * The scheme run `[A-Za-z][A-Za-z0-9+.-]{0,31}:` that starts at `start` and
 * ends before `end`, lowercased and without the colon, or null. It applies the
 * same bound `schemeOf` does, without allocating a string for the whole value.
 */
function valueScheme(text: string, start: number, end: number): string | null {
  if (!isAsciiLetter(text.charCodeAt(start))) return null
  const limit = Math.min(end, start + MAX_SCHEME_LENGTH)
  let cursor = start + 1
  while (cursor < limit && isSchemeCharacter(text.charCodeAt(cursor))) cursor += 1
  if (text.charCodeAt(cursor) !== 0x3a) return null
  return text.slice(start, cursor).toLowerCase()
}

/**
 * True when a token names a place on a disk. Every token the scanner emits is a
 * candidate; this is the base rule, and it is shared by both definition sites so
 * output and the schema cannot disagree.
 */
export function isHostLocalToken(token: string): boolean {
  const path = token.replace(LEADING_SEPARATOR, '').replace(TRAILING_BACKTICK, '')
  if (path === '') return false

  const scheme = schemeOf(path)
  if (scheme !== null && scheme.length > 1) {
    if (!NETWORK_SCHEMES.has(schemeFamily(scheme))) return true
    // A hosted scheme may still carry a local path: `https://C:/Users/Ada`,
    // `https://\\server\share` and `ssh:///home/ada` all name a place on the
    // caller's disk. Only the URL's path is read — never its query or fragment
    // — and an empty remainder names no path at all.
    const rest = path.slice(scheme.length + 3)
    return rest !== '' && isLocalPathInUrl(rest)
  }

  // Main's base rule, unchanged apart from the POSIX UNC spelling: a drive path
  // anywhere (so `aC:\Users\Ada` is still caught), a UNC path, or a rooted
  // POSIX token, a bare `/` included. The scheme check above already returned
  // for any URL, so `s://` inside `https://` is never read as a drive path.
  return isLocalPathForm(path)
}

/**
 * Finds the host-path candidates in `text`, left to right. Alternatives are
 * tried in the order the old single rule used — a URL with a scheme before the
 * drive-path forms that would read its `x://` — and the scanner jumps past each
 * token, so no position is scanned twice.
 */
export function findHostPathMatches(text: string): HostPathMatch[] {
  const matches: HostPathMatch[] = []
  let index = 0
  while (index < text.length) {
    const match = matchAt(text, index)
    if (match === null) {
      index += 1
      continue
    }
    matches.push(match)
    index = match.index + match.token.length
  }
  return matches
}

function matchAt(text: string, index: number): HostPathMatch | null {
  const code = text.charCodeAt(index)
  const precededByWord = index > 0 && isAsciiAlphanumeric(text.charCodeAt(index - 1))

  // Scheme token: `scheme://…`, read as one token whenever a path character
  // follows the `//`. A drive path with a doubled separator (`C://x`) is left
  // to the drive form below, as the old lookbehind did.
  if (!precededByWord && isAsciiLetter(code)) {
    const colon = readScheme(text, index)
    if (colon !== null) {
      const scheme = text.slice(index, colon).toLowerCase()
      if (text.startsWith('//', colon + 1)) {
        const afterSlashes = colon + 3
        if (
          colon - index > 0 &&
          (afterSlashes >= text.length || !isDelimiterCode(text.charCodeAt(afterSlashes)))
        ) {
          return { token: text.slice(index, readDelimited(text, afterSlashes)), index }
        }
      } else if (text.charCodeAt(colon + 1) === 0x2f) {
        // A scheme with a single slash: `file:/home/ada` is the same location
        // spelled without an authority, and `ssh2:/home/ada` is the same path
        // under a scheme no client accepts. Both name a place on a disk, so
        // both are tokens. A hosted scheme takes no token here — the scan moves
        // on and the forward-slash drive form reads the `s:/home/ada` inside
        // it, so `http:/home/ada` is still host-local, the same answer main's
        // rule gave it. The scheme run is bounded, so this reads at most 33
        // characters before it decides.
        const end = readDelimited(text, colon + 1)
        if (end > colon + 1 && !NETWORK_SCHEMES.has(schemeFamily(scheme))) {
          return { token: text.slice(index, end), index }
        }
      }
    }
  }

  // Drive path, backslash form: `C:\…`, anywhere (a longer word may precede it).
  if (
    isAsciiLetter(code) &&
    text.charCodeAt(index + 1) === 0x3a &&
    text.charCodeAt(index + 2) === 0x5c
  ) {
    return { token: text.slice(index, readDelimited(text, index)), index }
  }

  // Drive path, forward-slash form: `C:/x`, skipping a doubled separator so
  // `https://x` is never read as the drive path `s://x`.
  if (
    isAsciiLetter(code) &&
    text.charCodeAt(index + 1) === 0x3a &&
    text.charCodeAt(index + 2) === 0x2f &&
    text.charCodeAt(index + 3) !== 0x2f
  ) {
    return { token: text.slice(index, readDelimited(text, index)), index }
  }

  // Drive path with a doubled separator: `C://x`. A leading word character
  // rules it out, so the `s://` of an already-consumed `https://` is not read
  // as a drive path.
  if (
    !precededByWord &&
    isAsciiLetter(code) &&
    text.charCodeAt(index + 1) === 0x3a &&
    text.charCodeAt(index + 2) === 0x2f &&
    text.charCodeAt(index + 3) === 0x2f
  ) {
    return { token: text.slice(index, readDelimited(text, index)), index }
  }

  // UNC path, backslash spelling: `\\host\share`. The host is `[^\\]+`, so a
  // space in it is allowed (`\\MY FILESERVER\project`).
  if (code === 0x5c && text.charCodeAt(index + 1) === 0x5c) {
    // The host run stops at the backslash that starts the share and at
    // nothing else, so a space or a quote in the host name stays
    // (`\\MY FILESERVER\project`). The share body is then delimited as a path
    // body normally is.
    let cursor = index + 2
    while (cursor < text.length && text.charCodeAt(cursor) !== 0x5c) {
      cursor += 1
    }
    if (cursor > index + 2 && text.charCodeAt(cursor) === 0x5c) {
      return { token: text.slice(index, readDelimited(text, cursor)), index }
    }
  }

  // UNC path, POSIX spelling: `//server/share`. It starts a token, so the `//`
  // of an allowed `scheme://` URL is never taken for one, and it needs a second
  // segment, so a bare `//` or a `///` run stays alone.
  if (
    !precededByWord &&
    code === 0x2f &&
    text.charCodeAt(index + 1) === 0x2f &&
    (index === 0 || HOST_PATH_SEPARATORS.has(text[index - 1] as string))
  ) {
    let cursor = index + 2
    while (
      cursor < text.length &&
      text.charCodeAt(cursor) !== 0x2f &&
      !isDelimiterCode(text.charCodeAt(cursor))
    ) {
      cursor += 1
    }
    if (cursor > index + 2 && text.charCodeAt(cursor) === 0x2f) {
      return { token: text.slice(index, readDelimited(text, index)), index }
    }
  }

  // Home-relative path: `~/x`, `~/.ssh/id_rsa`, `~root/x`. It starts a token,
  // so it may only follow a separator the rule consumes, and the `~` must be
  // followed by a path segment (`~/x`, `~user/x`). A user name starts with a
  // letter or `_`, as POSIX user names do, so `~5/6` in a ratio stays visible.
  if (
    !precededByWord &&
    code === 0x7e &&
    (index === 0 || HOST_PATH_SEPARATORS.has(text[index - 1] as string))
  ) {
    const end = readDelimited(text, index + 1)
    const rest = text.slice(index + 1, end)
    if (rest.startsWith('/') || /^[A-Za-z_][A-Za-z0-9._-]*\//.test(rest)) {
      return { token: text.slice(index, end), index }
    }
  }

  // Rooted POSIX path at a separator: `(?:^|[\s"'`(=])/(?!/)…`, with the
  // separator kept in the match, as before. At index 0 there is no separator,
  // so the slash must be the first character; elsewhere the separator is at
  // `index - 1` and the slash at `index`. A bare `/` only counts at the end of
  // the text, which is what main's `(?:\S|$)` amounted to.
  const slash = index === 0 ? 0 : index
  if (
    (index === 0 || HOST_PATH_SEPARATORS.has(text[index - 1] as string)) &&
    text.charCodeAt(slash) === 0x2f &&
    text.charCodeAt(slash + 1) !== 0x2f
  ) {
    const end = readDelimited(text, slash + 1)
    if (end > slash + 1 || end === text.length) {
      const start = index === 0 ? 0 : index - 1
      return { token: text.slice(start, end), index: start }
    }
  }

  return null
}

/**
 * Replaces every host-path token `replace` chooses to replace, leaving the rest
 * of the text alone. The replacer gets the token exactly as matched, including
 * a leading separator and any trailing backtick.
 */
export function replaceHostPathTokens(text: string, replace: (token: string) => string): string {
  if (!text.includes('/') && !text.includes('\\') && !text.includes(':')) return text
  const matches = findHostPathMatches(text)
  if (matches.length === 0) return text
  // The pieces are collected and joined once: appending to a string one piece
  // at a time copies the whole result every time, which is quadratic in the
  // number of tokens a long body holds.
  const pieces: string[] = []
  let cursor = 0
  for (const match of matches) {
    pieces.push(text.slice(cursor, match.index), replace(match.token))
    cursor = match.index + match.token.length
  }
  pieces.push(text.slice(cursor))
  return pieces.join('')
}

/**
 * The route templates the hosted service names in next steps and messages,
 * taken from the product's failure catalogue and this repo's vendored
 * `openapi/openapi.yaml`, plus the web-app pages the service links to. The list
 * is explicit and case-sensitive: a slash path is a route only when it matches
 * one of these shapes, so `/app/elsewhere`, `/app/home/ada/.ssh/id_rsa` and
 * `/v1/home/alice/x` remain host-local paths.
 */
const ROUTE_TEMPLATES: readonly string[] = [
  // Web-app pages the service links to.
  '/app/billing',
  '/app/environments',
  '/app/projects',
  '/app/sessions',
  // Hosted API routes from the vendored `openapi/openapi.yaml` (served under
  // `/v1`).
  '/v1/auth/cli/authorize',
  '/v1/auth/cli/token',
  '/v1/auth/github/callback',
  '/v1/auth/github/start',
  '/v1/auth/magic-links',
  '/v1/auth/magic-links/consume',
  '/v1/auth/me',
  '/v1/auth/revoke',
  '/v1/auth/sessions/current',
  '/v1/auth/sessions/current/renew',
  '/v1/billing/checkout',
  '/v1/billing/checkout/{attemptId}',
  '/v1/billing/grants/onboarding',
  '/v1/billing/ledger',
  '/v1/billing/lots',
  '/v1/billing/payments/reconcile',
  '/v1/billing/rate-cards',
  '/v1/billing/reconciliation',
  '/v1/billing/reservations',
  '/v1/billing/reservations/{reservationId}/release',
  '/v1/billing/reservations/{reservationId}/settle',
  '/v1/billing/usage',
  '/v1/billing/wallet',
  '/v1/billing/webhooks/dodo',
  '/v1/environments/{environmentId}',
  '/v1/environments/{environmentId}/configuration',
  '/v1/environments/{environmentId}/secret-references',
  '/v1/executions/{executionId}',
  '/v1/executions/{executionId}/cancel',
  '/v1/executions/{executionId}/events',
  '/v1/executions/{executionId}/result',
  '/v1/github/installations',
  '/v1/github/installations/{installationId}',
  '/v1/github/installations/{installationId}/source',
  '/v1/gpu-check',
  '/v1/operations',
  '/v1/operations/{operationId}',
  '/v1/operations/{operationId}/cancel',
  '/v1/previews/{previewId}',
  '/v1/projects',
  '/v1/projects/{projectId}',
  '/v1/projects/{projectId}/environments',
  '/v1/projects/{projectId}/sessions',
  '/v1/secret-references/{secretReferenceId}',
  '/v1/secret-references/{secretReferenceId}/reconcile',
  '/v1/secret-references/{secretReferenceId}/rotate',
  '/v1/sessions',
  '/v1/sessions/{sessionId}',
  '/v1/sessions/{sessionId}/destroy',
  '/v1/sessions/{sessionId}/executions',
  '/v1/sessions/{sessionId}/pause',
  '/v1/sessions/{sessionId}/previews',
  '/v1/sessions/{sessionId}/source/cas/apply',
  '/v1/sessions/{sessionId}/source/cas/check',
  '/v1/sessions/{sessionId}/source/cas/fast',
  '/v1/sessions/{sessionId}/source/cas/plan',
  '/v1/sessions/{sessionId}/source/cas/pull',
  '/v1/sessions/{sessionId}/source/cas/snapshot',
  '/v1/sessions/{sessionId}/source/cas/snapshot/page',
  '/v1/sessions/{sessionId}/source/files',
  '/v1/sessions/{sessionId}/source/manifests',
  '/v1/sessions/{sessionId}/start',
  '/v1/sessions/{sessionId}/stop',
  '/v1/sizes',
  '/v1/source/manifests/{manifestId}/checksum',
  '/v1/source/manifests/{manifestId}/chunks/{chunkIndex}',
  // Routes the product's next steps name that the pinned vendored contract
  // predates or omits: the owner-wide billing summary and its portal, the
  // OAuth endpoints documented in docs/auth.md, the identity and version-gate
  // reads, and the Session snapshot routes the handwritten client calls.
  '/v1/auth/oauth2/authorize',
  '/v1/auth/oauth2/revoke',
  '/v1/auth/oauth2/token',
  '/v1/billing',
  '/v1/billing/portal',
  '/v1/me',
  '/v1/meta',
  '/v1/sessions/{sessionId}/snapshots',
  '/v1/sessions/{sessionId}/snapshots/{snapshotId}',
  '/v1/sessions/{sessionId}/snapshots/{snapshotId}/restore',
]

/** A template segment such as `{projectId}` that stands for one identifier. */
const PARAMETER_SEGMENT = /^\{[A-Za-z][A-Za-z0-9]*\}$/
/**
 * The identifier a `{parameter}` segment stands for: letters, digits, `_` and
 * `-` only. That covers UUIDs, ULIDs and the `ses_`/`casdo_`/`cssnap_` prefixed
 * IDs in the vendored contract, and it cannot spell a dotted file name, a
 * traversal segment, or a path separator.
 */
const IDENTIFIER_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/
const SENTENCE_END = /[)\].,;:!?`]+$/

/**
 * Removes the sentence punctuation a slash-path token carries because the rule
 * stops at whitespace (`/v1/sizes),`, `/v1/billing.`). At most one period may
 * be removed: `/app/billing..` is a file name, not the billing page, so a run
 * with two or more periods is left alone.
 */
function withoutSentenceEnd(token: string): string {
  const run = SENTENCE_END.exec(token)?.[0]
  if (run === undefined) return token
  const periods = run.split('.').length - 1
  if (periods > 1) return token
  return token.slice(0, token.length - run.length)
}

/**
 * The templates split into their segments once, so a scan over a long body
 * does not split every template again for every token it finds.
 */
const ROUTE_TEMPLATE_SEGMENTS: readonly (readonly string[])[] = ROUTE_TEMPLATES.map((template) =>
  template.split('/'),
)

function matchesTemplate(actual: readonly string[], expected: readonly string[]): boolean {
  // One optional trailing slash names the same route (`/app/billing/`,
  // `/v1/sizes/`); two or more stay host-local so `/v1/sizes//` is not a page.
  const segments =
    actual.length === expected.length + 1 && actual.at(-1) === '' ? actual.slice(0, -1) : actual
  if (expected.length !== segments.length) return false
  return expected.every((segment, index) => {
    const value = segments[index] ?? ''
    if (!PARAMETER_SEGMENT.test(segment)) return segment === value
    // The service writes the placeholder verbatim in its next steps
    // (`/v1/projects/{projectId}/environments`) and substitutes a real ID only
    // in paths it built itself, so both forms name the same route.
    return PARAMETER_SEGMENT.test(value) || IDENTIFIER_SEGMENT.test(value)
  })
}

/**
 * True when `token` — a match from `findHostPathMatches`, which may still carry
 * the leading separator the rule consumed and the trailing sentence punctuation
 * it stopped at — names one of the server route templates. The comparison is
 * case-sensitive and segment-exact.
 */
export function isServerRouteToken(token: string): boolean {
  return isServerRoutePath(token.replace(LEADING_SEPARATOR, '').replace(TRAILING_BACKTICK, ''))
}

/** True when a bare path names one of the server route templates. */
export function isServerRoutePath(path: string): boolean {
  const withoutEnd = withoutSentenceEnd(path)
  const actual = withoutEnd.split('/')
  return ROUTE_TEMPLATE_SEGMENTS.some((expected) => matchesTemplate(actual, expected))
}

/**
 * True when the value would leak a host-local path once server routes are set
 * aside. Both redaction definition sites go through this function (the schema
 * directly, output through the same matcher and `isHostLocalToken`), so a path
 * the schema refuses is exactly a path output redacts. The base rule runs on
 * each token, not on the raw text, so a hosted URL is never read as the drive
 * path `s:/…`, and a URL under a network scheme (`http(s):`, `ssh:`, `git:`,
 * `ws:`, `wss:`) is never a token at all.
 */
export function hasHostLocalPath(value: string): boolean {
  return findHostPathMatches(value).some(
    (match) => !isServerRouteToken(match.token) && isHostLocalToken(match.token),
  )
}
