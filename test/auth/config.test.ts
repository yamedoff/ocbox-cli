import { describe, expect, it } from 'vitest'
import {
  authEndpointsFromIssuer,
  buildAuthorizationUrl,
  DEFAULT_API_RESPONSE_BODY_TIMEOUT_MILLISECONDS,
  DEFAULT_API_TIMEOUT_MILLISECONDS,
  DEFAULT_CLIENT_ID,
  DEFAULT_HTTP_TIMEOUT_MILLISECONDS,
  normalizeIssuer,
  protocolEndpointsFromIssuer,
} from '../../src/auth/config.js'

const BROWSER_PAGE = 'https://web.example.test/authorize'

describe('auth endpoint configuration', () => {
  it('keeps explicitly narrowed product scopes without adding edit or run', () => {
    const endpoints = authEndpointsFromIssuer('https://api.example.test', {
      scopes: ['product:read'],
    })
    const url = new URL(
      buildAuthorizationUrl(endpoints, {
        codeChallenge: 'challenge-value',
        redirectUri: 'http://127.0.0.1:49152/callback',
        state: 'state-value',
      }),
    )
    expect(url.searchParams.get('scope')).toBe('product:read')
  })

  it('derives the documented protocol endpoints from the issuer under the pinned /v1 contract root', () => {
    const endpoints = protocolEndpointsFromIssuer('https://api.example.test/')
    expect(endpoints.clientId).toBe(DEFAULT_CLIENT_ID)
    expect(endpoints.issuer).toBe('https://api.example.test')
    expect(endpoints.tokenEndpoint).toBe('https://api.example.test/v1/auth/oauth2/token')
    expect(endpoints.revocationEndpoint).toBe('https://api.example.test/v1/auth/oauth2/revoke')
  })

  it('normalizes a caller-supplied trailing /v1 away like the generated client', () => {
    expect(protocolEndpointsFromIssuer('https://api.example.test/v1/').tokenEndpoint).toBe(
      'https://api.example.test/v1/auth/oauth2/token',
    )
    expect(protocolEndpointsFromIssuer('https://api.example.test/deploy/v1').tokenEndpoint).toBe(
      'https://api.example.test/deploy/v1/auth/oauth2/token',
    )
  })

  it('defaults the browser page to the canonical T16 consent surface preserving subpaths', () => {
    expect(authEndpointsFromIssuer('https://api.example.test').authorizationEndpoint).toBe(
      'https://api.example.test/v1/auth/oauth2/authorize',
    )
    expect(authEndpointsFromIssuer('https://api.example.test/deploy').authorizationEndpoint).toBe(
      'https://api.example.test/deploy/v1/auth/oauth2/authorize',
    )
    expect(authEndpointsFromIssuer('https://api.example.test/v1/').authorizationEndpoint).toBe(
      'https://api.example.test/v1/auth/oauth2/authorize',
    )
  })

  it('keeps an explicit cross-origin browser page while protocol endpoints stay on the API base', () => {
    const endpoints = authEndpointsFromIssuer('https://api.example.test', {
      authorizationEndpoint: BROWSER_PAGE,
    })
    expect(endpoints.authorizationEndpoint).toBe(BROWSER_PAGE)
    expect(endpoints.tokenEndpoint).toBe('https://api.example.test/v1/auth/oauth2/token')
  })

  it('rejects credentialed, relative, non-http, and query-bearing issuers', () => {
    expect(() => normalizeIssuer('not-a-url')).toThrow()
    expect(() => normalizeIssuer('ftp://example.test')).toThrow()
    expect(() => normalizeIssuer('https://user:pass@example.test')).toThrow()
    expect(() => normalizeIssuer('https://example.test/?x=1')).toThrow()
  })

  it('allows cleartext http only for loopback issuers and requires https elsewhere', () => {
    expect(normalizeIssuer('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080')
    expect(normalizeIssuer('http://localhost:3000')).toBe('http://localhost:3000')
    expect(() => normalizeIssuer('http://api.example.test')).toThrow(
      /must use https except on loopback/,
    )
    expect(() => normalizeIssuer('http://api.internal.example.test')).toThrow(
      /must use https except on loopback/,
    )
    expect(() => normalizeIssuer('http://192.168.1.10:9000')).toThrow(
      /must use https except on loopback/,
    )
    expect(() => normalizeIssuer('http://[::1]:9000')).not.toThrow()
  })

  it('builds a deterministic authorization URL with no code or verifier', () => {
    const endpoints = authEndpointsFromIssuer('https://api.example.test', {
      authorizationEndpoint: BROWSER_PAGE,
    })
    const url = new URL(
      buildAuthorizationUrl(endpoints, {
        codeChallenge: 'challenge-value',
        redirectUri: 'http://127.0.0.1:49152/callback',
        state: 'state-value',
      }),
    )
    expect(url.origin).toBe('https://web.example.test')
    expect(url.pathname).toBe('/authorize')
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('client_id')).toBe(DEFAULT_CLIENT_ID)
    expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:49152/callback')
    expect(url.searchParams.get('scope')).toBe(
      'source:read product:read product:edit product:run offline_access',
    )
    expect(url.searchParams.get('state')).toBe('state-value')
    expect(url.searchParams.get('code_challenge')).toBe('challenge-value')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.has('code')).toBe(false)
    expect(url.searchParams.has('code_verifier')).toBe(false)
    expect(url.searchParams.has('access_token')).toBe(false)
  })

  it('allows a separate browser authorization origin but binds token/revocation overrides to the issuer origin', () => {
    const endpoints = authEndpointsFromIssuer('https://api.example.test', {
      authorizationEndpoint: 'https://login.example.test/authorize',
    })
    expect(endpoints.authorizationEndpoint).toBe('https://login.example.test/authorize')
    expect(endpoints.tokenEndpoint).toBe('https://api.example.test/v1/auth/oauth2/token')
    expect(endpoints.revocationEndpoint).toBe('https://api.example.test/v1/auth/oauth2/revoke')

    expect(() =>
      protocolEndpointsFromIssuer('https://api.example.test', {
        tokenEndpoint: 'https://evil.example.test/v1/auth/oauth2/token',
      }),
    ).toThrow(/configured hosted API base/)
    expect(() =>
      protocolEndpointsFromIssuer('https://api.example.test', {
        revocationEndpoint: 'https://evil.example.test/v1/auth/oauth2/revoke',
      }),
    ).toThrow(/configured hosted API base/)
  })

  it('accepts same-origin token and revocation overrides', () => {
    const endpoints = protocolEndpointsFromIssuer('https://api.example.test', {
      revocationEndpoint: 'https://api.example.test/v1/custom/revoke',
      tokenEndpoint: 'https://api.example.test/v1/custom/token',
    })
    expect(endpoints.tokenEndpoint).toBe('https://api.example.test/v1/custom/token')
    expect(endpoints.revocationEndpoint).toBe('https://api.example.test/v1/custom/revoke')
  })

  it('rejects same-origin protocol overrides outside a configured deployment subpath', () => {
    expect(() =>
      protocolEndpointsFromIssuer('https://api.example.test/deploy', {
        tokenEndpoint: 'https://api.example.test/other/v1/auth/oauth2/token',
      }),
    ).toThrow(/configured hosted API base/)
  })

  it('rejects credentialed, relative, and query/fragment endpoint overrides', () => {
    expect(() =>
      protocolEndpointsFromIssuer('https://api.example.test', {
        tokenEndpoint: 'https://user:pass@api.example.test/v1/auth/oauth2/token',
      }),
    ).toThrow()
    expect(() =>
      protocolEndpointsFromIssuer('https://api.example.test', {
        tokenEndpoint: 'https://api.example.test/v1/auth/oauth2/token?x=1',
      }),
    ).toThrow()
    expect(() =>
      protocolEndpointsFromIssuer('https://api.example.test', {
        revocationEndpoint: '/auth/oauth2/revoke',
      }),
    ).toThrow()
  })

  it('gives API data calls a shorter deadline than OAuth protocol calls', () => {
    // A hung API must not stall a command for 30 s; token exchange keeps the
    // longer budget for a slow interactive login.
    expect(DEFAULT_API_TIMEOUT_MILLISECONDS).toBe(10_000)
    expect(DEFAULT_HTTP_TIMEOUT_MILLISECONDS).toBe(30_000)
    expect(DEFAULT_API_TIMEOUT_MILLISECONDS).toBeLessThan(DEFAULT_HTTP_TIMEOUT_MILLISECONDS)
    // Every server-side wait the pinned contract documents fits well inside
    // the API deadline: createExecution's completion window is 8000 ms
    // (openapi.yaml, CreateExecutionRequest.wait), and operations are polled,
    // not long-polled.
    expect(DEFAULT_API_TIMEOUT_MILLISECONDS).toBeGreaterThan(8_000)
    // The request deadline shares its value with undici's default connect
    // timeout (10e3); pinned so the transport's UND_ERR_CONNECT_TIMEOUT
    // mapping and this deadline cannot drift apart silently.
    expect(DEFAULT_API_TIMEOUT_MILLISECONDS).toBe(10e3)
  })

  it('gives a response body its own budget, never weaker than the old 30 s read', () => {
    // Before the API deadline was split, one 30 s deadline covered both the
    // request and the read. The body budget must never be shorter: a slow but
    // flowing 16 MiB body that main could read must still be readable.
    expect(DEFAULT_API_RESPONSE_BODY_TIMEOUT_MILLISECONDS).toBe(DEFAULT_HTTP_TIMEOUT_MILLISECONDS)
    expect(DEFAULT_API_RESPONSE_BODY_TIMEOUT_MILLISECONDS).toBeGreaterThanOrEqual(30_000)
  })
})
