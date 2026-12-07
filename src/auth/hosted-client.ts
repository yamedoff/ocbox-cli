import {
  type ApiTransport,
  createClient,
  type OpenCloudBoxClient,
} from '../api/generated/client.js'
import { OcboxError } from '../errors/index.js'
import { assertCliVersionSupported } from '../version/gate.js'
import { cliVersion } from '../version/current.js'
import { AuthenticatedHttpClient } from './authenticated-client.js'
import {
  DEFAULT_API_RESPONSE_BODY_TIMEOUT_MILLISECONDS,
  DEFAULT_API_TIMEOUT_MILLISECONDS,
  HOSTED_IDENTITY_PATH,
  type HostedProtocolEndpoints,
  hostedApiUrl,
} from './config.js'
import { AuthBindingError, newRequestId } from './errors.js'
import { identityFromMe } from './identity-contract.js'
import type { FetchPort } from './ports.js'
import type { HostedTokenManager } from './token-manager.js'

const defaultFetch: FetchPort = (input, init) => fetch(input, init)
// The execution contract can retain up to 1 MiB for each output stream; 16 MiB
// leaves room for both streams and worst-case JSON escaping while bounding memory.
const DEFAULT_HOSTED_RESPONSE_LIMIT_BYTES = 16 * 1024 * 1024

export interface AuthenticatedTransportOptions {
  readonly fetch?: FetchPort | undefined
  /**
   * Deadline for one request until its response headers arrive.
   * Body reads have their own `bodyTimeoutMilliseconds` budget.
   */
  readonly timeoutMilliseconds?: number | undefined
  /** Total deadline for reading one response body; defaults to 30 s. */
  readonly bodyTimeoutMilliseconds?: number | undefined
  /** Certified API base the bearer was minted for; defaults to the bound issuer. */
  readonly apiOrigin?: string | undefined
  /** Maximum generated-client response body size; defaults to 16 MiB. */
  readonly maxResponseBytes?: number | undefined
}

/**
 * The login identity read needs the same transport guarantees without a
 * token manager: its access token is not in the store yet, and the read must
 * never trigger a refresh or touch the credential store.
 */
export interface LoginSubjectReaderOptions {
  readonly fetch?: FetchPort | undefined
  /**
   * Deadline for the identity request until its response headers arrive.
   * Defaults to the hosted API deadline; body reads have their own budget.
   */
  readonly timeoutMilliseconds?: number | undefined
  /** Certified API base the just-issued bearer was minted for. */
  readonly apiOrigin: string
  /** Maximum identity response body size; defaults to 16 MiB. */
  readonly maxResponseBytes?: number | undefined
  /** Total deadline for reading the identity body; defaults to the API body budget. */
  readonly bodyTimeoutMilliseconds?: number | undefined
}

/** The login identity read; see `createLoginSubjectReader`. */
export interface LoginSubjectReader {
  readSubject(accessToken: string, signal?: AbortSignal | undefined): Promise<string | null>
}

type HeaderInput = NonNullable<RequestInit['headers']>

function headerValues(headers: HeaderInput | undefined, name: string): string[] {
  if (headers === undefined) return []
  if (headers instanceof Headers) {
    const value = headers.get(name)
    return value === null ? [] : [value]
  }
  if (Array.isArray(headers)) {
    const values: string[] = []
    for (const [key, value] of headers) {
      if (key.toLowerCase() === name) values.push(value)
    }
    return values
  }
  const values: string[] = []
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) {
      const value = headers[key]
      if (typeof value === 'string') values.push(value)
    }
  }
  return values
}

function singleHeaderValue(headers: HeaderInput | undefined, name: string): string | undefined {
  const values = headerValues(headers, name)
  if (values.length > 1) {
    throw new TypeError(`The ${name} header must appear at most once`)
  }
  return values[0]
}

function plainHeaders(headers: HeaderInput | undefined): Record<string, string> {
  const merged: Record<string, string> = {}
  if (headers === undefined) return merged
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      merged[key] = value
    })
    return merged
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) merged[key] = value
    return merged
  }
  for (const key of Object.keys(headers)) {
    const value: string | string[] | undefined = headers[key]
    if (typeof value === 'string') merged[key] = value
    else if (Array.isArray(value) && typeof value[0] === 'string') merged[key] = value[0]
  }
  return merged
}

/** Removes headers whose canonical value is owned by the authenticated layer. */
function withoutManagedHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (headers === undefined) return undefined
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    const normalized = key.toLowerCase()
    if (normalized !== 'authorization' && normalized !== 'idempotency-key') result[key] = value
  }
  return result
}

function responseReadError(
  code: 'OPERATION_CANCELLED' | 'PROVIDER_AUTH' | 'PROVIDER_TIMEOUT' | 'PROVIDER_UNAVAILABLE',
  message: string,
): OcboxError {
  return new OcboxError({ code, message, requestId: newRequestId() })
}

/**
 * Wraps a provider body so generated `response.text()` calls have a byte
 * ceiling, cancellation, and a read deadline. The response is not eagerly
 * read, preserving the transport contract while preventing unbounded
 * buffering. The deadline is a total body budget, starting when the headers
 * have arrived: the request deadline never covers the read.
 */
function boundedResponse(
  response: Response,
  options: {
    readonly maxBytes: number
    readonly signal?: AbortSignal | undefined
    readonly timeoutMilliseconds: number
  },
): Response {
  const reader = response.body?.getReader()
  if (reader === undefined) return response

  let bytes = 0
  let failure: OcboxError | null = null
  let pendingReject: ((error: unknown) => void) | null = null
  let settled = false
  const fail = (error: OcboxError): void => {
    if (failure !== null || settled) return
    failure = error
    void reader.cancel().catch(() => undefined)
    pendingReject?.(error)
  }
  const timer = setTimeout(() => {
    fail(
      responseReadError(
        'PROVIDER_TIMEOUT',
        `The hosted service response body did not complete within ${
          options.timeoutMilliseconds / 1_000
        } s`,
      ),
    )
  }, options.timeoutMilliseconds)
  timer.unref?.()
  const onAbort = (): void => {
    fail(responseReadError('OPERATION_CANCELLED', 'The hosted service response was cancelled'))
  }
  if (options.signal?.aborted === true) onAbort()
  else options.signal?.addEventListener('abort', onAbort, { once: true })
  const contentLength = response.headers.get('content-length')
  if (contentLength !== null) {
    const declaredBytes = Number(contentLength)
    if (Number.isSafeInteger(declaredBytes) && declaredBytes > options.maxBytes) {
      fail(
        responseReadError(
          'PROVIDER_AUTH',
          'The hosted service response exceeded the safe size limit',
        ),
      )
    }
  }

  const cleanup = (): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
  const body = new ReadableStream<Uint8Array>({
    async cancel(reason): Promise<void> {
      cleanup()
      await reader.cancel(reason).catch(() => undefined)
    },
    async pull(controller): Promise<void> {
      if (failure !== null) {
        cleanup()
        controller.error(failure)
        return
      }
      try {
        const chunk = await new Promise<Awaited<ReturnType<typeof reader.read>>>(
          (resolve, reject) => {
            pendingReject = reject
            void reader.read().then(resolve, reject)
          },
        )
        pendingReject = null
        if (chunk.done) {
          cleanup()
          controller.close()
          return
        }
        bytes += chunk.value.byteLength
        if (bytes > options.maxBytes) {
          const error = responseReadError(
            'PROVIDER_AUTH',
            'The hosted service response exceeded the safe size limit',
          )
          fail(error)
          cleanup()
          controller.error(error)
          return
        }
        controller.enqueue(chunk.value)
      } catch (error) {
        pendingReject = null
        cleanup()
        controller.error(
          error instanceof OcboxError
            ? error
            : responseReadError(
                'PROVIDER_UNAVAILABLE',
                'The hosted service response could not be read',
              ),
        )
      }
    },
  })
  return new Response(body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  })
}

/**
 * Adapts the hardened bearer pipeline to the generated client's transport
 * port, so the hosted provider (T14) never reimplements origin binding,
 * replay-safe refresh, redirect refusal, or timeouts. Bearer injection, the
 * single serialized refresh-and-retry for replayable requests, and
 * reuse/revocation clearing all stay inside `AuthenticatedHttpClient`;
 * per-operation idempotency keys flow through from the generated client, and
 * the caller's `AbortSignal` travels with the request.
 */
export function createAuthenticatedTransport(
  tokens: HostedTokenManager,
  options: AuthenticatedTransportOptions = {},
): ApiTransport {
  const apiOrigin = options.apiOrigin ?? tokens.boundIssuer
  if (apiOrigin === undefined) {
    throw new TypeError(
      'An authenticated transport requires an explicit API base or an issuer-bound token manager',
    )
  }
  const timeoutMilliseconds = options.timeoutMilliseconds ?? DEFAULT_API_TIMEOUT_MILLISECONDS
  const bodyTimeoutMilliseconds =
    options.bodyTimeoutMilliseconds ?? DEFAULT_API_RESPONSE_BODY_TIMEOUT_MILLISECONDS
  if (!Number.isFinite(bodyTimeoutMilliseconds) || bodyTimeoutMilliseconds <= 0) {
    throw new TypeError('The hosted response body timeout must be a positive number')
  }
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_HOSTED_RESPONSE_LIMIT_BYTES
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new TypeError('The hosted response limit must be a positive integer')
  }
  const client = new AuthenticatedHttpClient({
    apiOrigin,
    fetch: options.fetch ?? defaultFetch,
    timeoutMilliseconds,
    tokens,
  })
  /** Normalizes Fetch input/init into one authenticated request. */
  const requestOf = (input: string | URL | Request, init: RequestInit) => {
    const request = input instanceof Request ? input : null
    const url = request === null ? input : request.url
    const method = init.method ?? request?.method ?? 'GET'
    // RequestInit headers replace a Request object's headers under Fetch
    // semantics. Resolve one effective set before extracting the replay key
    // so a hidden second source can never influence retry eligibility.
    const effectiveHeaders = init.headers ?? request?.headers
    const idempotencyKey = singleHeaderValue(effectiveHeaders, 'idempotency-key')
    // An explicit null body/signal in RequestInit clears the corresponding
    // Request value. Nullish coalescing would accidentally resurrect a
    // Request body or signal that Fetch semantics say the init replaces.
    const hasInitBody = Object.hasOwn(init, 'body')
    const rawBody = hasInitBody ? init.body : (request?.body ?? undefined)
    const body = rawBody === null ? undefined : rawBody
    if (body !== undefined && typeof body !== 'string') {
      throw new TypeError('The hosted API transport carries JSON string bodies only')
    }
    const hasInitSignal = Object.hasOwn(init, 'signal')
    const rawSignal = hasInitSignal ? init.signal : (request?.signal ?? undefined)
    const signal = rawSignal === null ? undefined : rawSignal
    return {
      request: {
        ...(body === undefined ? {} : { body }),
        headers: plainHeaders(effectiveHeaders),
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        method,
        ...(signal === undefined ? {} : { signal }),
        url: typeof url === 'string' || url instanceof URL ? url : String(url),
      },
      signal,
    }
  }
  return {
    async fetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
      // The startup gate already told the user to update; do not send a request
      // the hosted API will reject, and do not let a local command fail here.
      assertCliVersionSupported()
      const { request: outbound, signal } = requestOf(input, init)
      const result = await client.request(outbound)
      return boundedResponse(result.response, {
        maxBytes: maxResponseBytes,
        ...(signal === undefined ? {} : { signal }),
        timeoutMilliseconds: bodyTimeoutMilliseconds,
      })
    },
  }
}

/**
 * The login identity read. `ocbox auth login` has just received an access
 * token that is not in the credential store yet, so this reader sends it
 * explicitly through the same `AuthenticatedHttpClient` every other call uses:
 * origin and base-path binding, redirect refusal, the standard deadline, and
 * the response-size ceiling. It never reads, refreshes, or clears the
 * credential store, so the read cannot trigger a rotation or disturb the
 * commit that follows. A server user id from `/v1/me` is the only thing kept;
 * an unexpected or unreadable body yields no subject rather than an error.
 *
 * `GET /v1/me` is a hosted API data call, not an OAuth protocol exchange, so
 * it takes the API deadline (10 s until the headers arrive) and the API body
 * budget (30 s from the headers onward) — not the longer OAuth budget, which
 * covers only token exchange, refresh and revoke.
 */
export function createLoginSubjectReader(options: LoginSubjectReaderOptions): LoginSubjectReader {
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_HOSTED_RESPONSE_LIMIT_BYTES
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new TypeError('The hosted response limit must be a positive integer')
  }
  const timeoutMilliseconds = options.timeoutMilliseconds ?? DEFAULT_API_TIMEOUT_MILLISECONDS
  const bodyTimeoutMilliseconds =
    options.bodyTimeoutMilliseconds ?? DEFAULT_API_RESPONSE_BODY_TIMEOUT_MILLISECONDS
  if (!Number.isFinite(bodyTimeoutMilliseconds) || bodyTimeoutMilliseconds <= 0) {
    throw new TypeError('The hosted response body timeout must be a positive number')
  }
  const client = new AuthenticatedHttpClient({
    apiOrigin: options.apiOrigin,
    fetch: options.fetch ?? defaultFetch,
    // One attempt: the read is best effort and must never add the transport's
    // retry delays to a login, so a deadline or a refused connection ends it.
    retryDelaysMilliseconds: [],
    timeoutMilliseconds,
  })
  return {
    async readSubject(accessToken: string, signal?: AbortSignal): Promise<string | null> {
      // The startup gate already told the user to update; do not send a
      // request the hosted API will reject.
      assertCliVersionSupported()
      const result = await client.requestWithToken(
        {
          headers: {
            accept: 'application/json',
            'user-agent': `ocbox-cli/${cliVersion()}`,
          },
          method: 'GET',
          ...(signal === undefined ? {} : { signal }),
          url: hostedApiUrl(options.apiOrigin, HOSTED_IDENTITY_PATH),
        },
        accessToken,
      )
      if (result.response.status !== 200) {
        void result.response.body?.cancel().catch(() => undefined)
        return null
      }
      const response = boundedResponse(result.response, {
        maxBytes: maxResponseBytes,
        ...(signal === undefined ? {} : { signal }),
        timeoutMilliseconds: bodyTimeoutMilliseconds,
      })
      try {
        return identityFromMe((await response.json()) as unknown).subject
      } catch {
        // An unreadable body is not a login failure; the first hosted command
        // retries the identity read and reports its own typed error.
        return null
      }
    },
  }
}

export interface HostedApiClientOptions {
  /** Protocol endpoints sharing the API base, state, identity, and metadata with login. */
  readonly protocol: HostedProtocolEndpoints
  readonly tokens: HostedTokenManager
  readonly fetch?: FetchPort | undefined
  readonly timeoutMilliseconds?: number | undefined
  readonly bodyTimeoutMilliseconds?: number | undefined
  readonly maxResponseBytes?: number | undefined
  readonly headers?: Readonly<Record<string, string>> | undefined
}

/**
 * Composes the generated `/v1` client over the authenticated transport for a
 * single configured API base. The issuer is passed through untouched so the
 * generated client's own `/v1` normalization stays the single URL model;
 * `ApiResult` request IDs and replay flags surface per call, while error
 * catalogue mapping stays with the hosted provider layer.
 */
export function createHostedApiClient(options: HostedApiClientOptions): OpenCloudBoxClient {
  if (
    options.tokens.boundIssuer !== undefined &&
    options.tokens.boundIssuer !== options.protocol.issuer
  ) {
    throw new AuthBindingError(
      undefined,
      'The generated client API base does not match the credential issuance binding',
    )
  }
  const transport = createAuthenticatedTransport(options.tokens, {
    apiOrigin: options.protocol.issuer,
    bodyTimeoutMilliseconds: options.bodyTimeoutMilliseconds,
    fetch: options.fetch,
    maxResponseBytes: options.maxResponseBytes,
    timeoutMilliseconds: options.timeoutMilliseconds,
  })
  const headers = withoutManagedHeaders(options.headers)
  return createClient(options.protocol.issuer, {
    transport,
    ...(headers === undefined ? {} : { headers }),
  })
}
