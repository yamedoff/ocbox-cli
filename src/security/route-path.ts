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
 * A host-local token: a Windows drive path (`C:\x`, `C:/x`, `C://x`), a UNC
 * path (`\\host\share`), or a rooted POSIX path. The leading separator the rule
 * consumes (whitespace, `"`, `'`, the backtick that wraps a path in prose, `(`
 * or `=`) stays in the match, so a caller that keeps a token can keep it whole.
 * A bare `/` is a token too.
 *
 * Two URL shapes are tokens as well:
 *
 * - A non-http(s) URL with a scheme, `://` and a path (`file:///home/ada`,
 *   `ftp://host/pub/x`, `smb://host/share`) names a location outside the hosted
 *   service at best and the caller's own filesystem at worst, so it stays a
 *   host-local token. The scheme alternative requires two or more characters so
 *   `C://x` is read as a drive path, not as the one-letter scheme `C`, and a
 *   path so a scheme-only origin (`wss://gateway.example`) is not swept up. Plain
 *   `http://` and `https://` URLs are deliberately not tokens: the service
 *   links to its own pages over https, and K13 keeps those intact.
 * - `file:` with a single slash (`file:/home/ada`) is the same location spelled
 *   without an authority, so it is a token too.
 *
 * The single-slash drive form skips a following `/` so `https://x` is never
 * read as the drive path `s://x`; the `//` drive form has the same guard as a
 * lookbehind, which also keeps it out of every longer scheme. A drive path that
 * merely ends a longer word (`aC:\Users\Ada`) stays caught by the backslash
 * form, exactly as main had it.
 */
export const HOST_PATH_TOKEN =
  /(?:(?<![A-Za-z0-9])(?!https?:\/\/)[A-Za-z][A-Za-z0-9+.-]+:\/\/[^\s"']*\/[^\s"']*|(?<![A-Za-z0-9])file:\/[^\s"']+|[A-Za-z]:\\[^\s"']*|[A-Za-z]:\/(?!\/)[^\s"']*|(?<![A-Za-z0-9])[A-Za-z]:\/\/[^\s"']*|\\\\[^\\]+\\[^\s"']*|(?:^|[\s"'`(=])\/(?!\/)(?:[^\s"']+|$))/gi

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
const LEADING_SEPARATOR = /^[\s"'`(=]+/
/** A backtick closes the code span a path was wrapped in; the rule stopped at it. */
const TRAILING_BACKTICK = /`$/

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

function matchesTemplate(path: string, template: string): boolean {
  const expected = template.split('/')
  const actual = path.split('/')
  // One optional trailing slash names the same route (`/app/billing/`,
  // `/v1/sizes/`); two or more stay host-local so `/v1/sizes//` is not a page.
  if (actual.length === expected.length + 1 && actual.at(-1) === '') actual.pop()
  if (expected.length !== actual.length) return false
  return expected.every((segment, index) => {
    const value = actual[index] ?? ''
    if (!PARAMETER_SEGMENT.test(segment)) return segment === value
    // The service writes the placeholder verbatim in its next steps
    // (`/v1/projects/{projectId}/environments`) and substitutes a real ID only
    // in paths it built itself, so both forms name the same route.
    return PARAMETER_SEGMENT.test(value) || IDENTIFIER_SEGMENT.test(value)
  })
}

/**
 * True when `token` — a `HOST_PATH_TOKEN` match, which may still carry the
 * leading separator the rule consumed and the trailing sentence punctuation it
 * stopped at — names one of the server route templates. The comparison is
 * case-sensitive and segment-exact.
 */
export function isServerRouteToken(token: string): boolean {
  return isServerRoutePath(token.replace(LEADING_SEPARATOR, '').replace(TRAILING_BACKTICK, ''))
}

/** True when a bare path names one of the server route templates. */
export function isServerRoutePath(path: string): boolean {
  const withoutEnd = withoutSentenceEnd(path)
  return ROUTE_TEMPLATES.some((template) => matchesTemplate(withoutEnd, template))
}

/**
 * The rule main applied to every candidate string, widened by the two shapes
 * K13's token rule used to let through: a drive path with a doubled separator
 * (`C://foo`) and any non-http(s) URL that carries a path (`file:///home/ada`,
 * `ftp://host/pub/x`). The rest is main's, unchanged: a drive path anywhere (so
 * a value that merely ends in one, like `aC:\Users\Ada`, is still caught), a UNC
 * path, or a rooted POSIX token at a separator, a bare `/` included.
 *
 * `https?://` must be set aside explicitly: `https://host/x` contains
 * `s://host/x`, and main's case-insensitive drive-path alternative reads that
 * as the drive path `s://…`. The token rule already excludes a `http(s)://`
 * that starts a token; a URL written mid-word (`abchttps://x`) is left to the
 * base rule, which does not match it either.
 */
export const LOCAL_PATH_BASE =
  /(?:(?<![A-Za-z0-9])(?!https?:\/\/)[A-Za-z][A-Za-z0-9+.-]+:\/\/|(?<![A-Za-z0-9])file:\/|[A-Za-z]:[\\/]|\\\\[^\\]+\\|(?:^|[\s"'`(=])\/(?!\/)(?:\S|$))/i

/**
 * True when the value would leak a host-local path once server routes are set
 * aside. Both redaction definition sites go through this function (the schema
 * directly, output through the same token rule and `isServerRouteToken`), so a
 * path the schema refuses is exactly a path output redacts. The base rule runs
 * on each token, not on the raw text: a public URL is deliberately not a token,
 * so `https://…` is never read as the drive path `s:/…`.
 */
export function hasHostLocalPath(value: string): boolean {
  return [...value.matchAll(HOST_PATH_TOKEN)].some(
    (match) => !isServerRouteToken(match[0]) && LOCAL_PATH_BASE.test(match[0]),
  )
}
