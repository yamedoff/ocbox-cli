import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error The generator is a plain .mjs script without declarations.
import { generateClient, loadContract } from '../../scripts/lib/openapi-contract.mjs'
import {
  type ActorResponse,
  type ApiMeta,
  type AuthRefusal,
  type AuthorizeRequest,
  createClient,
  type ErrorEnvelope,
  type OAuthTokenError,
  type OAuthTokenRequest,
  type OAuthTokenResponse,
  type OpenCloudBoxClient,
  type SignOutResult,
} from '../../src/api/generated/client.js'

/**
 * The generated client is produced from the pinned contract, so these tests
 * sit on both sides of it: the emitted signatures must carry the declared
 * response and request shapes, and the methods must serialize a body in the
 * media type the operation declares.
 *
 * The form assertions use a recording transport: it takes a copy of every
 * request and answers a fixed JSON body, so the method, URL, content type and
 * encoded body are proved without a server or a network.
 */

interface RecordedRequest {
  readonly url: string
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string | null
}

function recordingTransport(
  answer: unknown,
  status = 200,
): {
  requests: RecordedRequest[]
  transport: { fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> }
} {
  const requests: RecordedRequest[] = []
  return {
    requests,
    transport: {
      fetch(input, init) {
        const url = input instanceof URL ? input.toString() : String(input)
        requests.push({
          body: typeof init?.body === 'string' ? init.body : null,
          headers: { ...(init?.headers as Record<string, string>) },
          method: init?.method ?? 'GET',
          url,
        })
        return Promise.resolve(
          new Response(JSON.stringify(answer), {
            headers: { 'x-request-id': 'req_generated' },
            status,
          }),
        )
      },
    },
  }
}

/** Collapses whitespace so a signature formatted across lines still matches. */
function normalized(text: string): string {
  return text.replace(/\s+/g, ' ')
}

/** The single recorded request, or a failure the assertion names clearly. */
function onlyRequest(requests: readonly RecordedRequest[]): RecordedRequest {
  expect(requests).toHaveLength(1)
  const first = requests[0]
  if (first === undefined) throw new Error('the transport recorded no request')
  return first
}

/** The generated source as the pinned contract produces it right now. */
function generatedSource(): string {
  return generateClient(loadContract())
}

describe('generated response types', () => {
  it('types getMe with the declared actor response and its refusal', () => {
    const source = normalized(generatedSource())
    expect(source).toContain(
      'getMe(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<ActorResponse | ErrorEnvelope | AuthRefusal>>',
    )
    // The refusal envelope every route falls back to must stay in the union.
    expect(source).toContain(
      'getMeta(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<ApiMeta | ErrorEnvelope>>',
    )
  })

  it('types the billing methods with their declared success bodies', () => {
    const source = normalized(generatedSource())
    expect(source).toContain(
      'getBilling(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<BillingState | ErrorEnvelope>>',
    )
    expect(source).toContain(
      'createBillingCheckout(args: { readonly body: BillingCheckoutRequest; readonly signal?: AbortSignal }): Promise<ApiResult<BillingUrl | ErrorEnvelope>>',
    )
    expect(source).toContain(
      'createBillingLimitRequest(args: { readonly body: BillingLimitRequestCreate; readonly signal?: AbortSignal }): Promise<ApiResult<BillingLimitRequestAccepted | ErrorEnvelope>>',
    )
  })

  it('types the OAuth methods with their declared bodies and answers', () => {
    const source = normalized(generatedSource())
    expect(source).toContain(
      'authorizeOAuthForm(args: { readonly body: AuthorizeRequest; readonly signal?: AbortSignal }): Promise<ApiResult<AuthorizeHop | ErrorEnvelope | AuthRefusal>>',
    )
    expect(source).toContain(
      'exchangeOAuthToken(args: { readonly body: OAuthTokenRequest; readonly signal?: AbortSignal }): Promise<ApiResult<OAuthTokenResponse | ErrorEnvelope | OAuthTokenError | AuthRefusal>>',
    )
    expect(source).toContain(
      'revokeOAuthToken(args: { readonly body: OAuthRevokeRequest; readonly signal?: AbortSignal }): Promise<ApiResult<null | ErrorEnvelope | OAuthTokenError | AuthRefusal>>',
    )
  })

  it('keeps the committed client equal to the generator output', () => {
    const committed = readFileSync(
      join(process.cwd(), 'src', 'api', 'generated', 'client.ts'),
      'utf8',
    )
    expect(committed).toBe(generatedSource())
  })
})

// Type-level proofs checked by `pnpm run typecheck`: the body types the
// generated signatures give these methods. `Equal` compares the resolved
// types, so a regression back to `unknown` fails compilation.
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

type GetMeBody = Awaited<ReturnType<OpenCloudBoxClient['getMe']>>['body']
type _GetMeBody = Expect<Equal<GetMeBody, ActorResponse | ErrorEnvelope | AuthRefusal>>
type GetMetaBody = Awaited<ReturnType<OpenCloudBoxClient['getMeta']>>['body']
type _GetMetaBody = Expect<Equal<GetMetaBody, ApiMeta | ErrorEnvelope>>
type SignOutBody = Awaited<ReturnType<OpenCloudBoxClient['signOut']>>['body']
type _SignOutBody = Expect<Equal<SignOutBody, SignOutResult | ErrorEnvelope | AuthRefusal>>
type ExchangeBody = Awaited<ReturnType<OpenCloudBoxClient['exchangeOAuthToken']>>['body']
type _ExchangeBody = Expect<
  Equal<ExchangeBody, OAuthTokenResponse | ErrorEnvelope | OAuthTokenError | AuthRefusal>
>

describe('generated form bodies', () => {
  /** The bearer-free client over the recording transport. */
  function clientFor(answer: unknown) {
    const recorder = recordingTransport(answer)
    return {
      client: createClient('https://api.example.test', { transport: recorder.transport }),
      recorder,
    }
  }

  it('sends exchangeOAuthToken as an application/x-www-form-urlencoded body', async () => {
    const { client, recorder } = clientFor({ access_token: 'a', token_type: 'Bearer' })
    const body: OAuthTokenRequest = {
      code: 'code_123',
      code_verifier: 'v'.repeat(43),
      grant_type: 'authorization_code',
      redirect_uri: 'http://127.0.0.1:43210/callback',
    }
    await client.exchangeOAuthToken({ body })

    const request = onlyRequest(recorder.requests)
    expect(request.method).toBe('POST')
    expect(new URL(request.url).pathname).toBe('/v1/auth/oauth2/token')
    expect(request.headers['content-type']).toBe('application/x-www-form-urlencoded')
    const form = new URLSearchParams(request.body ?? '')
    expect(form.get('grant_type')).toBe('authorization_code')
    expect(form.get('code')).toBe('code_123')
    expect(form.get('code_verifier')).toBe('v'.repeat(43))
    expect(form.get('redirect_uri')).toBe('http://127.0.0.1:43210/callback')
    // An absent optional field is skipped, never sent as the string "undefined".
    expect(form.has('refresh_token')).toBe(false)
    expect(form.has('client_secret')).toBe(false)
  })

  it('sends authorizeOAuthForm as a form body with the declared fields', async () => {
    const { client, recorder } = clientFor({ redirect: true, url: 'https://signin.example.test' })
    const body: AuthorizeRequest = {
      client_id: 'ocb_cli',
      code_challenge: 'c'.repeat(43),
      code_challenge_method: 'S256',
      redirect_uri: 'http://127.0.0.1:43210/callback',
      response_type: 'code',
      state: 'st_1',
    }
    await client.authorizeOAuthForm({ body })

    const request = onlyRequest(recorder.requests)
    expect(request.method).toBe('POST')
    expect(new URL(request.url).pathname).toBe('/v1/auth/oauth2/authorize')
    expect(request.headers['content-type']).toBe('application/x-www-form-urlencoded')
    const form = new URLSearchParams(request.body ?? '')
    expect(form.get('client_id')).toBe('ocb_cli')
    expect(form.get('code_challenge')).toBe('c'.repeat(43))
    expect(form.get('code_challenge_method')).toBe('S256')
    expect(form.get('response_type')).toBe('code')
    expect(form.has('scope')).toBe(false)
    expect(form.has('oauth_query')).toBe(false)
  })

  it('sends revokeOAuthToken as a form body, percent-encoding values', async () => {
    const { client, recorder } = clientFor(null)
    await client.revokeOAuthToken({
      body: { client_id: 'ocb_cli', token: 'token with spaces&separators' },
    })

    const request = onlyRequest(recorder.requests)
    expect(request.method).toBe('POST')
    expect(new URL(request.url).pathname).toBe('/v1/auth/oauth2/revoke')
    expect(request.headers['content-type']).toBe('application/x-www-form-urlencoded')
    const form = new URLSearchParams(request.body ?? '')
    expect(form.get('client_id')).toBe('ocb_cli')
    expect(form.get('token')).toBe('token with spaces&separators')
    expect(form.has('token_type_hint')).toBe(false)
  })

  it('keeps JSON bodies as JSON', async () => {
    const { client, recorder } = clientFor({ url: 'https://billing.example.test' })
    await client.createBillingCheckout({ body: { product: 'credit' } })

    const request = onlyRequest(recorder.requests)
    expect(request.method).toBe('POST')
    expect(new URL(request.url).pathname).toBe('/v1/billing/checkout')
    expect(request.headers['content-type']).toBe('application/json')
    expect(JSON.parse(request.body ?? 'null')).toEqual({ product: 'credit' })
  })

  it('repeats an array form field once per item', () => {
    const document = {
      components: { schemas: {} },
      info: { title: 'Synthetic', version: '0.0.0' },
      openapi: '3.1.0',
      paths: {
        '/things': {
          post: {
            operationId: 'createThing',
            requestBody: {
              content: {
                'application/x-www-form-urlencoded': {
                  schema: {
                    properties: {
                      tag: { items: { type: 'string' }, type: 'array' },
                      title: { type: 'string' },
                    },
                    required: ['title'],
                    type: 'object',
                  },
                },
              },
              required: true,
            },
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    }
    const source = generateClient({
      document,
      provenance: { sourceCommit: 'synthetic' },
      sha256: '0'.repeat(64),
    })
    expect(source).toContain('for (const value of args.body.tag) form.append("tag", String(value))')
    expect(source).toContain('form.set("title", String(args.body.title))')
    // A declared body is required, so the argument object itself is required.
    expect(source).toContain(
      'async createThing(args: { readonly body: { readonly tag?: readonly string[]; readonly title: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal })',
    )
  })
})
