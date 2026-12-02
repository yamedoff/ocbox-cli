/**
 * The path shapes the hosted service names in text meant for the caller: web-app
 * pages (`/app/billing`) and API routes (`/v1/sizes`, `GET /v1/projects/{id}`).
 * They say nothing about the caller's machine, so a redaction rule must keep
 * them. Everything else that looks like a slash path stays host-local.
 *
 * This module is a leaf so both redaction definition sites can share it:
 * the output redactor and the public-error schemas.
 */
const API_ROUTE = /^\/v1(?:\/|$)/i
const WEB_PAGE = /^\/app(?:\/|$)/i
const ROUTE_SEGMENT = /^[A-Za-z0-9._~-]+$/
const BRACED_PARAMETER = /^\{[A-Za-z][A-Za-z0-9]*\}$/
const SENTENCE_PUNCTUATION = /[)\].,;:!?`]+$/

/**
 * True when `token` is a server path: `/v1` or `/app`, then any number of plain
 * or `{camelCase}` segments. It must not carry the tricks a local path read as a
 * route would need: `..` or `.` segments, backslashes, `%`-encoding, `?`, `#`,
 * `@`, `:`, or a literal dot in its last segment (that dot names a file on disk).
 * A segment may contain dots only when another segment follows it (a versioned
 * package directory such as `/v1/operations/x.y` is still a route, not a file).
 *
 * A slash-path match stops at whitespace, so a route at the end of a sentence
 * arrives with its punctuation attached (`/v1/sizes).`); the sentence-ending
 * run is stripped before the segments are judged. A query string never is:
 * `/v1/sizes?plan=pro` is not something the hosted service names in a next step.
 */
export function isServerRoutePath(token: string): boolean {
  const path = token.replace(SENTENCE_PUNCTUATION, '')
  if (path === '' || (!API_ROUTE.test(path) && !WEB_PAGE.test(path))) return false
  const segments = path.split('/').slice(1)
  if (segments.length === 0) return false
  for (const [index, segment] of segments.entries()) {
    if (segment === '' || segment === '.' || segment === '..') return false
    if (/[\\%?#@:]/.test(segment)) return false
    if (index === segments.length - 1 && segment.includes('.')) return false
    if (!ROUTE_SEGMENT.test(segment) && !BRACED_PARAMETER.test(segment)) return false
  }
  return true
}
