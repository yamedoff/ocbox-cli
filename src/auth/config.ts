/** Registered public CLI OAuth client and the fixed loopback callback shape. */
export const DEFAULT_CLIENT_ID = 'ocb_cli'
/**
 * Requested permissions: the product scopes the CLI enforces locally at use
 * time, plus `offline_access`, which the authorization server needs to issue a
 * refresh token. `offline_access` is never required of a credential; only the
 * permission scopes above are (see `REQUIRED_SCOPES`).
 */
export const DEFAULT_SCOPES = [
  'source:read',
  'product:read',
  'product:edit',
  'product:run',
  'offline_access',
] as const
/** Permissions a usable credential must attest; `offline_access` is not one. */
export const REQUIRED_SCOPES = [
  'source:read',
  'product:read',
  'product:edit',
  'product:run',
] as const
export const LOOPBACK_HOST = '127.0.0.1'
export const LOOPBACK_PATH = '/callback'

/** Non-secret credential-reference account slot for the single active CLI identity. */
export const CLI_CREDENTIAL_PROVIDER = 'ocbox'
export const CLI_CREDENTIAL_ACCOUNT_ID = 'default'

export const DEFAULT_EXPIRY_SKEW_MILLISECONDS = 30_000
export const DEFAULT_LOGIN_TIMEOUT_MILLISECONDS = 5 * 60_000
export const DEFAULT_HTTP_TIMEOUT_MILLISECONDS = 30_000

/**
 * Protocol endpoints derived from the pinned hosted OpenAPI contract root.
 * This is the surface the hosted data plane (T14) consumes: token issuance,
 * rotation, and revocation only. It deliberately carries no browser
 * authorization page, because the pinned contract publishes none.
 */
export interface HostedProtocolEndpoints {
  readonly issuer: string
  readonly tokenEndpoint: string
  readonly revocationEndpoint: string
  readonly clientId: string
  readonly scopes: readonly string[]
}

/**
 * Full login endpoints: the protocol surface plus the browser authorization
 * page. The page defaults to the canonical T16 consent surface under the
 * configured deployment base; an explicit override may name a separate
 * browser origin.
 */
export interface AuthEndpoints extends HostedProtocolEndpoints {
  readonly authorizationEndpoint: string
}

export interface AuthEndpointOverrides {
  readonly tokenEndpoint?: string | undefined
  readonly revocationEndpoint?: string | undefined
  readonly clientId?: string | undefined
  readonly scopes?: readonly string[] | undefined
}

export interface BrowserAuthorizationEndpointOverride {
  readonly authorizationEndpoint: string
}

/** Hosts for which cleartext http is tolerated (loopback-only development setups). */
const HTTP_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/** Normalizes an issuer base URL and rejects non-http(s) or credentialed forms. */
export function normalizeIssuer(issuer: string): string {
  let parsed: URL
  try {
    parsed = new URL(issuer.trim())
  } catch {
    throw new TypeError('The hosted API URL must be an absolute http(s) URL')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new TypeError('The hosted API URL must use http or https')
  }
  if (
    parsed.protocol === 'http:' &&
    !HTTP_LOOPBACK_HOSTS.has(parsed.hostname.trim().toLowerCase())
  ) {
    // Authorization codes, PKCE verifiers, and token pairs must never cross a
    // non-loopback network hop in cleartext; loopback http stays available for
    // development and integration mocks.
    throw new TypeError('The hosted API URL must use https except on loopback hosts')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new TypeError('The hosted API URL must not embed credentials')
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new TypeError('The hosted API URL must not include a query or fragment')
  }
  const path = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${path}`
}

function joinEndpoint(issuer: string, path: string): string {
  return `${issuer}/${path.replace(/^\/+/, '')}`
}

/**
 * Validates an operator-supplied endpoint override. Protocol endpoint overrides
 * carry codes, verifiers, and refresh material, so they must be absolute
 * uncredentialed, query/fragment-free http(s) URLs, and cleartext http stays
 * restricted to loopback hosts exactly like the issuer itself. When an
 * `expectedApiBase` is supplied the override must stay on that origin and
 * beneath its deployment path; everything else fails closed instead of
 * silently handing token material to a malformed or foreign target.
 */
export function validateEndpointOverride(
  name: string,
  value: string,
  options: { readonly expectedApiBase?: string | undefined } = {},
): void {
  let parsed: URL
  try {
    parsed = new URL(value.trim())
  } catch {
    throw new TypeError(`The ${name} override must be an absolute http(s) URL`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new TypeError(`The ${name} override must use http or https`)
  }
  if (
    parsed.protocol === 'http:' &&
    !HTTP_LOOPBACK_HOSTS.has(parsed.hostname.trim().toLowerCase())
  ) {
    throw new TypeError(`The ${name} override must use https except on loopback hosts`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new TypeError(`The ${name} override must not embed credentials`)
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new TypeError(`The ${name} override must not include a query or fragment`)
  }
  if (options.expectedApiBase !== undefined) {
    const base = new URL(options.expectedApiBase)
    const prefix = base.pathname.replace(/\/+$/, '')
    if (
      parsed.origin !== base.origin ||
      (prefix !== '' && parsed.pathname !== prefix && !parsed.pathname.startsWith(`${prefix}/`))
    ) {
      throw new TypeError(`The ${name} override must stay under the configured hosted API base`)
    }
  }
}

/**
 * The pinned hosted OpenAPI contract serves every operation under `/v1`
 * (`servers: [{url: "/v1"}]`, matching the generated client). Users naturally
 * provide the bare deployment origin, so the version segment is appended here
 * and a caller-supplied trailing `/v1` is normalized away exactly like the
 * generated client does.
 */
export const HOSTED_API_VERSION_SEGMENT = 'v1'

/**
 * Canonical browser consent surface path (S12-5). The OAuth authorization
 * endpoint serves the browser page itself: a request without a browser session
 * is sent on to the product's sign-in page and resumes here, so the CLI opens
 * this address exactly as a standard OAuth client would. The version segment is
 * appended to the deployment base like every other protocol endpoint.
 */
export const BROWSER_AUTHORIZE_PATH = '/v1/auth/oauth2/authorize' as const

function versionedApiBase(normalizedIssuer: string): string {
  return `${normalizedIssuer.replace(/\/v1\/?$/, '')}/${HOSTED_API_VERSION_SEGMENT}`
}

/**
 * The pinned contract route that answers who the presented bearer belongs to.
 * Every caller that reads the identity (login, `auth status --verify`, and the
 * account resolver) builds it through {@link hostedApiUrl}, so the URL model
 * stays one helper instead of per-call string surgery.
 *
 * This is the server's `GET /v1/me` (the product contract publishes it as
 * `/me` under `/v1`); it is not `/v1/auth/me`, so do not "fix" it to that.
 */
export const HOSTED_IDENTITY_PATH = '/v1/me'

/**
 * Joins one pinned `/v1` route onto a configured issuer exactly like the
 * generated client: a trailing `/v1` is stripped once, the deployment subpath
 * is preserved, and the route is appended. The caller still passes the result
 * through its own origin and base-path binding.
 */
export function hostedApiUrl(issuer: string, route: `/${string}`): URL {
  return new URL(`${normalizeIssuer(issuer).replace(/\/v1\/?$/, '')}${route}`)
}

/**
 * Derives the canonical browser authorization page under a deployment base.
 * Accepts the bare origin, the canonical `/v1` server base, or an origin plus
 * deployment subpath, mirroring the generated API client, so the consent page
 * never escapes the configured subpath.
 */
export function defaultBrowserAuthorizeEndpoint(issuer: string): string {
  const normalized = normalizeIssuer(issuer)
  return `${normalized.replace(/\/v1\/?$/, '')}${BROWSER_AUTHORIZE_PATH}`
}

/** Derives the documented protocol endpoints from a single hosted API base URL. */
export function protocolEndpointsFromIssuer(
  issuer: string,
  overrides: AuthEndpointOverrides = {},
): HostedProtocolEndpoints {
  const normalized = normalizeIssuer(issuer)
  const apiBase = versionedApiBase(normalized)
  for (const [name, value] of [
    ['revocationEndpoint', overrides.revocationEndpoint],
    ['tokenEndpoint', overrides.tokenEndpoint],
  ] as const) {
    if (value === undefined) continue
    // Token and revocation endpoints receive codes, verifiers, refresh tokens,
    // and revoke tokens. They therefore stay inside the configured API base,
    // including its deployment subpath, even when a browser page is hosted on
    // another origin.
    validateEndpointOverride(name, value, { expectedApiBase: normalized })
  }
  return {
    clientId: overrides.clientId ?? DEFAULT_CLIENT_ID,
    issuer: normalized,
    revocationEndpoint: overrides.revocationEndpoint ?? joinEndpoint(apiBase, 'auth/oauth2/revoke'),
    scopes: overrides.scopes ?? [...DEFAULT_SCOPES],
    tokenEndpoint: overrides.tokenEndpoint ?? joinEndpoint(apiBase, 'auth/oauth2/token'),
  }
}

/**
 * Resolves the full login endpoints. The browser authorization page defaults
 * to the OAuth authorization endpoint under the configured deployment base
 * (`/v1/auth/oauth2/authorize`, preserving subpaths); an explicit override may
 * name a separate browser origin because only public parameters travel there.
 */
export function authEndpointsFromIssuer(
  issuer: string,
  overrides: AuthEndpointOverrides & Partial<BrowserAuthorizationEndpointOverride> = {},
): AuthEndpoints {
  const authorizationEndpoint =
    typeof overrides.authorizationEndpoint === 'string' &&
    overrides.authorizationEndpoint.trim().length > 0
      ? overrides.authorizationEndpoint
      : defaultBrowserAuthorizeEndpoint(issuer)
  validateEndpointOverride('authorizationEndpoint', authorizationEndpoint)
  return {
    ...protocolEndpointsFromIssuer(issuer, overrides),
    authorizationEndpoint,
  }
}

export interface AuthorizationUrlInput {
  readonly redirectUri: string
  readonly state: string
  readonly codeChallenge: string
}

/**
 * Builds the browser authorization URL with a fixed parameter order so the
 * value is deterministic and testable. It carries no code, verifier, or token.
 */
export function buildAuthorizationUrl(
  endpoints: AuthEndpoints,
  input: AuthorizationUrlInput,
): string {
  const query = new URLSearchParams()
  query.set('response_type', 'code')
  query.set('client_id', endpoints.clientId)
  query.set('redirect_uri', input.redirectUri)
  query.set('scope', endpoints.scopes.join(' '))
  query.set('state', input.state)
  query.set('code_challenge', input.codeChallenge)
  query.set('code_challenge_method', 'S256')
  const separator = endpoints.authorizationEndpoint.includes('?') ? '&' : '?'
  return `${endpoints.authorizationEndpoint}${separator}${query.toString()}`
}
