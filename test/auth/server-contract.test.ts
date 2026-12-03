import { describe, expect, it } from 'vitest'
import {
  CliOAuthClient,
  ServerTokenResponseSchema,
  tokenPairFromServer,
} from '../../src/auth/oauth-client.js'
import { identityFromMe, ServerMeSchema, UnreadableIdentityError } from '../../src/auth/identity.js'
import { serverAuthReason } from '../../src/auth/server-reasons.js'
import type { FetchPort } from '../../src/auth/ports.js'
import { OcboxError } from '../../src/errors/index.js'

/**
 * Golden contract tests for the S12 Better Auth OAuth server.
 *
 * Every literal below is copied from a real response of the server-side flow
 * (the `test/s12-oauth.test.ts` assertions and the `scripts/probes/s12-cli-oauth.mjs`
 * probe in the product repo), including the fields the CLI does not use. A
 * future server change that breaks the CLI now breaks these tests first, in the
 * repository, instead of breaking a user's sign-in against the hosted API.
 */

/** The token answer the server sends for `grant_type=authorization_code` (and for refresh). */
const SERVER_TOKEN_RESPONSE = {
  access_token: 'fake-access-token-fixture-000000',
  expires_in: 900,
  expires_at: 1_893_000_900,
  token_type: 'Bearer',
  refresh_token: 'fake-refresh-token-fixture-0000',
  scope: 'product:read product:run offline_access',
}

/** `GET /v1/me` with a bearer token, exactly as `resolveActor` shapes it. */
const SERVER_ME_RESPONSE = {
  actor: {
    userId: 'u3Pq7Rt9Vw2Xy5Za8Bc1De4Fg',
    email: 'cli-oauth@probes.opencloudbox.dev',
    role: 'user',
    via: 'bearer',
    clientId: 'ocb_cli',
    scopes: ['product:read', 'product:run', 'offline_access'],
  },
}

/**
 * The body a real bearer call answers once the server publishes the token's
 * expiry: `Actor.expiresAt` is `new Date(exp * 1000).toISOString()`
 * (`workers/api/src/auth/actor.ts`), an ISO-8601 instant, not Unix seconds.
 */
const SERVER_ME_RESPONSE_WITH_EXPIRY = {
  actor: {
    ...SERVER_ME_RESPONSE.actor,
    expiresAt: '2026-12-02T15:34:56.000Z',
  },
}

/** The refusal envelope `translateJson` builds for an OAuth error. */
const SERVER_REFUSAL = {
  error: 'invalid_grant',
  code: 'AUTH_REFUSED',
  reasonCode: 'auth_grant_invalid',
  message: 'That sign-in code or refresh token is no longer valid.',
  nextStep: 'Run `ocbox login` again.',
  retryable: false,
  requestId: 'req_123456abcdef',
}

function clientAnswering(body: unknown, status = 200): CliOAuthClient {
  const fetch: FetchPort = () =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        headers: { 'content-type': 'application/json' },
        status,
      }),
    )
  return new CliOAuthClient({
    apiBase: 'https://api.test',
    clientId: 'ocb_cli',
    fetch,
    revocationEndpoint: 'https://api.test/v1/auth/oauth2/revoke',
    timeoutMilliseconds: 1_000,
    tokenEndpoint: 'https://api.test/v1/auth/oauth2/token',
  })
}

describe('golden: server token response', () => {
  it('parses the real snake_case body and maps it to the internal pair', () => {
    const parsed = ServerTokenResponseSchema.parse(SERVER_TOKEN_RESPONSE)
    expect(tokenPairFromServer(parsed)).toEqual({
      accessToken: SERVER_TOKEN_RESPONSE.access_token,
      expiresIn: 900,
      refreshToken: SERVER_TOKEN_RESPONSE.refresh_token,
      scope: 'product:read product:run offline_access',
      tokenType: 'Bearer',
    })
  })

  it('ignores fields the CLI does not use', () => {
    const parsed = ServerTokenResponseSchema.parse({
      ...SERVER_TOKEN_RESPONSE,
      id_token: 'header.payload.signature',
      future_field: { nested: true },
    })
    expect(tokenPairFromServer(parsed).accessToken).toBe(SERVER_TOKEN_RESPONSE.access_token)
  })

  it('accepts a string expires_in, as RFC 6749 allows', () => {
    const parsed = ServerTokenResponseSchema.parse({
      ...SERVER_TOKEN_RESPONSE,
      expires_in: '900',
    })
    expect(parsed.expires_in).toBe(900)
  })

  it('accepts a response without a refresh token', () => {
    const { refresh_token: _omitted, ...withoutRefresh } = SERVER_TOKEN_RESPONSE
    const parsed = ServerTokenResponseSchema.parse(withoutRefresh)
    expect(tokenPairFromServer(parsed)).not.toHaveProperty('refreshToken')
  })

  it('normalizes a lowercase token_type and refuses a non-bearer scheme', () => {
    expect(
      tokenPairFromServer(
        ServerTokenResponseSchema.parse({ ...SERVER_TOKEN_RESPONSE, token_type: 'bearer' }),
      ).tokenType,
    ).toBe('Bearer')
    expect(() =>
      tokenPairFromServer(
        ServerTokenResponseSchema.parse({ ...SERVER_TOKEN_RESPONSE, token_type: 'DPoP' }),
      ),
    ).toThrow(OcboxError)
  })

  it('reads the real body end to end through the OAuth client', async () => {
    const client = clientAnswering(SERVER_TOKEN_RESPONSE)
    await expect(
      client.exchangeAuthorizationCode({
        code: 'c'.repeat(32),
        codeVerifier: 'v'.repeat(43),
        redirectUri: 'http://127.0.0.1:53682/callback',
      }),
    ).resolves.toMatchObject({
      accessToken: SERVER_TOKEN_RESPONSE.access_token,
      expiresIn: 900,
      refreshToken: SERVER_TOKEN_RESPONSE.refresh_token,
    })
  })
})

describe('golden: server identity response', () => {
  it('maps actor.userId to the subject and keeps the scopes', () => {
    const parsed = ServerMeSchema.parse(SERVER_ME_RESPONSE)
    expect(identityFromMe(parsed)).toEqual({
      expiresAt: null,
      scopes: ['product:read', 'product:run', 'offline_access'],
      subject: SERVER_ME_RESPONSE.actor.userId,
    })
  })

  it('reads the ISO-8601 expiresAt a bearer call carries', () => {
    const identity = identityFromMe(SERVER_ME_RESPONSE_WITH_EXPIRY)
    expect(identity.expiresAt).toBe('2026-12-02T15:34:56.000Z')
  })

  it('refuses a numeric expiresAt: the server answers an ISO-8601 string', () => {
    expect(() =>
      identityFromMe({ actor: { ...SERVER_ME_RESPONSE.actor, expiresAt: 1_893_000_900 } }),
    ).toThrow(OcboxError)
  })

  it('names an unreadable identity body with a typed error, not a silent fallback', () => {
    const error = (() => {
      try {
        identityFromMe({ actor: { ...SERVER_ME_RESPONSE.actor, expiresAt: 'not-a-timestamp' } })
        return null
      } catch (caught) {
        return caught
      }
    })()
    expect(error).toBeInstanceOf(UnreadableIdentityError)
    expect((error as OcboxError).code).toBe('PROVIDER_AUTH')
    expect((error as OcboxError).message).toContain('ISO-8601')
  })

  it('accepts a browser-session actor, where scopes is the string "all"', () => {
    const identity = identityFromMe({
      actor: {
        userId: 'u3Pq7Rt9Vw2Xy5Za8Bc1De4Fg',
        email: 'person@example.dev',
        role: 'user',
        via: 'session',
        scopes: 'all',
      },
    })
    expect(identity.subject).toBe('u3Pq7Rt9Vw2Xy5Za8Bc1De4Fg')
    expect(identity.scopes).toEqual([])
  })

  it('refuses a body that is not the actor shape', () => {
    expect(() => identityFromMe({ subject: 'user-a', audience: 'cli' })).toThrow(OcboxError)
    expect(() => identityFromMe({ actor: { email: 'no-id@example.dev' } })).toThrow(OcboxError)
  })
})

describe('golden: server refusals', () => {
  it('maps every reason code the server can emit for the CLI lane', () => {
    for (const reasonCode of [
      'auth_grant_invalid',
      'auth_token_invalid',
      'auth_scope_missing',
      'auth_client_unknown',
      'auth_request_invalid',
      'auth_redirect_not_allowed',
      'auth_consent_denied',
      'auth_session_required',
      'auth_account_suspended',
      'auth_unavailable',
    ])
      expect(serverAuthReason(reasonCode), reasonCode).not.toBeNull()
  })

  it('falls back to the status mapping for a code it does not know', () => {
    expect(serverAuthReason('auth_brand_new_cause')).toBeNull()
  })

  it('reads the real refusal body through the OAuth client without echoing the server text', async () => {
    const client = clientAnswering(SERVER_REFUSAL, 400)
    const error = await client
      .refresh({ refreshToken: 'r'.repeat(32) })
      .catch((value: unknown) => value)
    expect(error).toBeInstanceOf(OcboxError)
    expect((error as OcboxError).code).toBe('AUTH_REQUIRED')
    expect((error as OcboxError).providerCode).toBe('invalid_grant')
    expect((error as OcboxError).message).toContain('no longer valid')
    expect((error as OcboxError).message).not.toContain(SERVER_REFUSAL.message)
  })
})
