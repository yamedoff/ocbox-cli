import { OcboxError } from '../errors/index.js'
import { normalizeIssuer } from './config.js'
import { AuthBindingError, LoginRequiredError, newRequestId } from './errors.js'
import type { FetchPort } from './ports.js'
import type { HostedTokenManager } from './token-manager.js'

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS', 'TRACE'])
/**
 * The pinned contract constrains `Idempotency-Key` to 1-128 characters from
 * `[A-Za-z0-9._:-]` (`components.parameters.IdempotencyKey`). A key outside
 * that shape cannot justify a replay/refresh and must never reach the wire.
 */
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
/** Waits before the second and third attempts after a connection that may have been used. */
const RETRY_DELAYS_MILLISECONDS = [100, 300]
/**
 * Failures raised before a connection exists, so the request never left this
 * machine and any method may be sent again. ETIMEDOUT is left out because an
 * established socket can raise it too.
 */
const NEVER_SENT_CODES = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
])
/**
 * Never-sent failures that cannot heal inside a retry budget: a refused port
 * or a negative DNS answer repeats identically on the next attempt
 * milliseconds later, so they fail on the first attempt with the same typed
 * error. EAI_AGAIN, UND_ERR_CONNECT_TIMEOUT, EHOSTUNREACH and ENETUNREACH
 * stay retryable: all four can clear on a fresh attempt — a route (VPN,
 * network change) can come back within the retry window.
 */
const DETERMINISTIC_CONNECT_FAILURES = new Set(['ECONNREFUSED', 'ENOTFOUND'])
/** One sentence telling the caller what to do with an unreachable service. */
const UNREACHABLE_NEXT_STEP =
  'Check the network connection and the configured API URL, then retry the command.'

/** `10000` → `'10 s'`, `5` → `'0.005 s'`: the budget as the caller set it. */
function secondsOf(milliseconds: number): string {
  return String(milliseconds / 1_000)
}

/**
 * undici's connect deadline (`connectTimeout`, default 10e3 ms) raises
 * `UND_ERR_CONNECT_TIMEOUT` once the socket budget runs out. The API request
 * deadline is the same 10 s, so a blackholed host can surface either error
 * first. Reporting both as `PROVIDER_TIMEOUT` for the same budget keeps the
 * outcome deterministic instead of a race between two error shapes.
 */
function isConnectDeadline(error: unknown): boolean {
  return transportCodeOf(error) === 'UND_ERR_CONNECT_TIMEOUT'
}

export interface AuthenticatedRequest {
  readonly method: string
  readonly url: string | URL
  readonly headers?: Readonly<Record<string, string>> | undefined
  readonly body?: string | undefined
  readonly signal?: AbortSignal | undefined
  readonly idempotencyKey?: string | undefined
}

export interface AuthenticatedFetchResult {
  readonly response: Response
  readonly requestId: string | null
  readonly retryAfterSeconds: number | null
}

function retryAfterSecondsOf(response: Response): number | null {
  const header = response.headers.get('retry-after')
  if (header === null) return null
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0 && seconds <= 86_400) return Math.trunc(seconds)
  const date = Date.parse(header)
  if (!Number.isFinite(date)) return null
  const delta = Math.ceil((date - Date.now()) / 1_000)
  return delta >= 0 && delta <= 86_400 ? delta : null
}

function deleteOwnedHeader(headers: Record<string, string>, name: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) delete headers[key]
  }
}

/** Releases a response body that the client will not expose to its caller. */
function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined)
}

export interface AuthenticatedHttpClientOptions {
  /**
   * The stored credential this client attaches. Optional only for a client
   * that exclusively sends explicit tokens through {@link
   * AuthenticatedHttpClient.requestWithToken} (the login identity read, whose
   * token is not in the store yet); `request` refuses to run without one.
   */
  readonly tokens?: HostedTokenManager | undefined
  readonly fetch: FetchPort
  readonly timeoutMilliseconds: number
  /**
   * Certified API base the bearer credential was minted for (derived from the
   * configured hosted endpoints). Mandatory: without it a direct constructor
   * could attach the bearer to any URL. The value is validated like the issuer
   * (absolute uncredentialed http(s), no query/fragment, https off-loopback)
   * and every request URL is refused unless it resolves to the configured
   * origin and normalized base-path subtree. The path check prevents a bearer
   * minted for a subpath deployment from reaching a same-origin sibling app.
   */
  readonly apiOrigin?: string | undefined
  /** Waits between attempts after a transport failure; one attempt more than its length. */
  readonly retryDelaysMilliseconds?: readonly number[] | undefined
}

/**
 * The transport's own failure code, which names a cause and holds no address.
 * Node's fetch wraps every transport failure in a `TypeError('fetch failed')`
 * carrying the cause (verified on Node 22.23.5/undici 6.29.1 and Node
 * 24.20/undici 7.29.0): refused/DNS/reset errors expose `cause.code`
 * (ECONNREFUSED, ENOTFOUND, UND_ERR_SOCKET), and a response body torn
 * mid-read surfaces as `TypeError('terminated')` with the same cause. A URL
 * undici refuses locally (a blocked port) has no code and reads
 * `cause.message === 'bad port'`; that request also never left the machine.
 */
function transportCodeOf(error: unknown): string | null {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : null
}

/** True when the transport rejected the target before any connection was tried. */
function isLocallyBlockedTarget(error: unknown): boolean {
  const cause = (error as { cause?: { message?: unknown } } | null)?.cause
  return typeof cause?.message === 'string' && cause.message === 'bad port'
}

function isReplayable(request: AuthenticatedRequest): boolean {
  return (
    IDEMPOTENT_METHODS.has(request.method.toUpperCase()) || request.idempotencyKey !== undefined
  )
}

/** Resolves after the delay, or at once when the caller cancels. */
function pause(milliseconds: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve()
      return
    }
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, milliseconds)
    signal?.addEventListener('abort', done, { once: true })
  })
}

function assertContractIdempotencyKey(value: string): void {
  if (!IDEMPOTENCY_KEY_PATTERN.test(value)) {
    throw new TypeError('The idempotency key must be 1-128 characters from [A-Za-z0-9._:-]')
  }
}

/**
 * The contract's opaque-token shape (`OPAQUE_TOKEN` in `oauth-client.ts`): a
 * just-issued access token always meets it, and a value outside it can never
 * be a usable bearer, so it is refused before it could reach the wire.
 */
function assertContractAccessToken(value: string): void {
  if (value.length < 16 || value.length > 16_384 || !/^[\x21-\x7e]+$/.test(value)) {
    throw new TypeError('The access token must be an opaque printable token')
  }
}

/** Validates and canonicalizes the configured API base before any token read. */
function certifiedApiBase(apiOrigin: string): URL {
  return new URL(normalizeIssuer(apiOrigin))
}

/**
 * Resolves the wire target and binds it to the certified API origin. Requests
 * must be absolute http(s), uncredentialed, fragment-free, and aimed at exactly
 * the configured origin; otherwise the bearer credential would be sent to an
 * unexpected destination.
 */
function requestTargetOf(request: Pick<AuthenticatedRequest, 'url'>, apiBase: URL): URL {
  let url: URL
  try {
    url = request.url instanceof URL ? request.url : new URL(String(request.url))
  } catch {
    throw new TypeError('The request URL must be an absolute URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new TypeError('The request URL must use http or https')
  }
  if (url.username !== '' || url.password !== '') {
    throw new TypeError('The request URL must not embed credentials')
  }
  if (url.hash !== '') {
    throw new TypeError('The request URL must not include a fragment')
  }
  if (url.origin !== apiBase.origin) {
    throw new AuthBindingError(
      undefined,
      'The request destination is not the configured hosted API; ' +
        're-run `ocbox auth login` with the matching --api-url',
    )
  }
  // URL parsing canonicalizes dot segments before this boundary check. A root
  // deployment binds by origin; a subpath deployment also binds the bearer to
  // that exact path segment or one of its descendants.
  const prefix = apiBase.pathname.replace(/\/+$/, '')
  if (prefix !== '' && url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
    throw new AuthBindingError(
      undefined,
      'The request destination is not under the configured hosted API base; ' +
        're-run `ocbox auth login` with the matching --api-url',
    )
  }
  return url
}

interface TimeoutSignal {
  readonly signal: AbortSignal
  readonly dispose: () => void
  readonly didTimeout: () => boolean
  readonly didCancel: () => boolean
}

function withTimeout(signal: AbortSignal | undefined, milliseconds: number): TimeoutSignal {
  const controller = new AbortController()
  let timedOut = false
  let cancelled = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, milliseconds)
  timer.unref?.()
  const onAbort = (): void => {
    cancelled = true
    controller.abort()
  }
  if (signal !== undefined) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    didCancel: () => cancelled,
    didTimeout: () => timedOut,
    dispose: () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    },
    signal: controller.signal,
  }
}

/**
 * Attaches access tokens only as `Authorization: Bearer`, and only to the
 * configured API origin. Eligibility for rotation and the single retry is
 * derived before any rotation happens: refresh happens exactly when the
 * request could be safely replayed (idempotent/safe methods, or any method
 * carrying a contract-valid idempotency key), and a repeatedly-401ing request
 * clears local material only when no concurrent actor has rotated it since.
 * Redirects are never followed, so bearer material cannot leak to an alternate
 * destination. Refresh reuse or revocation clears material and surfaces a
 * typed login-required error. Caller cancellation and transport timeouts are
 * reported distinctly (`OPERATION_CANCELLED` vs `PROVIDER_TIMEOUT`).
 */
export class AuthenticatedHttpClient {
  readonly #options: AuthenticatedHttpClientOptions
  readonly #apiBase: URL

  constructor(options: AuthenticatedHttpClientOptions) {
    if (!Number.isFinite(options.timeoutMilliseconds) || options.timeoutMilliseconds <= 0) {
      throw new TypeError('The hosted request timeout must be a positive number')
    }
    if (options.apiOrigin === undefined) {
      throw new TypeError('The authenticated HTTP client requires a certified API base')
    }
    this.#options = options
    this.#apiBase = certifiedApiBase(options.apiOrigin)
  }

  /**
   * Sends one request with an explicit bearer instead of the stored
   * credential, through the same origin binding, redirect refusal, timeout,
   * retry, and cancellation handling as {@link request}. It never reads,
   * refreshes, or clears the credential store, so it cannot trigger a rotation
   * or disturb a login that is still committing. `ocbox auth login` uses it to
   * read the new token's `/v1/me` before the credential is written.
   */
  async requestWithToken(
    request: AuthenticatedRequest,
    accessToken: string,
  ): Promise<AuthenticatedFetchResult> {
    assertContractAccessToken(accessToken)
    if (request.idempotencyKey !== undefined) {
      assertContractIdempotencyKey(request.idempotencyKey)
    }
    // Destination binding still happens before the token can reach a URL.
    const target = requestTargetOf(request, this.#apiBase)
    return this.#send(request, target, accessToken)
  }

  async request(request: AuthenticatedRequest): Promise<AuthenticatedFetchResult> {
    // Reject a non-contract idempotency key before it can authorize a retry.
    if (request.idempotencyKey !== undefined) {
      assertContractIdempotencyKey(request.idempotencyKey)
    }
    // Destination binding happens before any credential is read from the store.
    const target = requestTargetOf(request, this.#apiBase)
    const tokens = this.#options.tokens
    if (tokens === undefined) {
      throw new TypeError('This authenticated client has no stored credential to attach')
    }
    const credential = await tokens.getValidCredential(request.signal)
    const usedToken = credential.accessToken
    let result = await this.#send(request, target, usedToken)
    // Rotation plus the retry is only justified when the request is safe to
    // replay: idempotent methods, or any method carrying a contract idempotency
    // key. Derived once, before any rotation, so a non-replayable request never
    // burns a refresh family unnecessarily.
    if (result.response.status === 401 && isReplayable(request)) {
      discardBody(result.response)
      const token = await this.#recover(usedToken, request.signal)
      result = await this.#send(request, target, token)
      if (result.response.status === 401) {
        let cleared: boolean
        try {
          cleared = await tokens.clearIfToken(token, request.signal)
        } catch (error) {
          discardBody(result.response)
          throw error
        }
        if (cleared) {
          discardBody(result.response)
          throw new LoginRequiredError()
        }
        // A concurrent actor rotated to a newer credential while we were
        // retrying; keep it (it may be valid) and surface the 401 truthfully.
      }
    }
    return result
  }

  async #recover(usedToken: string, signal: AbortSignal | undefined): Promise<string> {
    // Binding validation and the generation decision happen together under
    // the shared auth-state gate. A direct store read here could otherwise
    // adopt a token written by a concurrent login without validating its
    // issuer/client/scope metadata.
    const tokens = this.#options.tokens
    if (tokens === undefined) {
      throw new TypeError('This authenticated client has no stored credential to refresh')
    }
    const refreshed = await tokens.refresh({
      rejectedAccessToken: usedToken,
      ...(signal === undefined ? {} : { signal }),
    })
    return refreshed.accessToken
  }

  async #send(
    request: AuthenticatedRequest,
    target: URL,
    token: string,
  ): Promise<AuthenticatedFetchResult> {
    const headers: Record<string, string> = { ...(request.headers ?? {}) }
    // Header ownership: remove every caller-supplied spelling of the managed
    // headers before writing the canonical ones. Keeping a second casing would
    // make undici merge both values into one combined header on the wire
    // (e.g. `Authorization: attacker, Bearer <token>`).
    deleteOwnedHeader(headers, 'authorization')
    deleteOwnedHeader(headers, 'idempotency-key')
    // Index-signature access is required by the Record type; biome's
    // useLiteralKeys suggestion conflicts with the TS4111 compiler rule here.
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    headers['authorization'] = `Bearer ${token}`
    if (request.idempotencyKey !== undefined) {
      headers['idempotency-key'] = request.idempotencyKey
    }
    const delays = this.#options.retryDelaysMilliseconds ?? RETRY_DELAYS_MILLISECONDS
    for (let attempt = 0; ; attempt += 1) {
      const timeout = withTimeout(request.signal, this.#options.timeoutMilliseconds)
      try {
        if (timeout.didCancel() || timeout.didTimeout()) throw this.#transportError(timeout)
        const response = await this.#options.fetch(target, {
          headers,
          method: request.method,
          // Redirects are never followed: the bearer credential travels only to
          // the exact caller-provided, origin-bound target.
          redirect: 'manual',
          ...(request.body === undefined ? {} : { body: request.body }),
          signal: timeout.signal,
        })
        if (timeout.didCancel() || timeout.didTimeout()) {
          discardBody(response)
          throw this.#transportError(timeout)
        }
        if (response.status >= 300 && response.status < 400) {
          discardBody(response)
          throw new OcboxError({
            code: 'PROVIDER_AUTH',
            message: 'The hosted service returned an unexpected redirect',
            requestId: newRequestId(),
          })
        }
        return {
          requestId: response.headers.get('x-request-id'),
          response,
          retryAfterSeconds: retryAfterSecondsOf(response),
        }
      } catch (error) {
        if (error instanceof OcboxError) throw error
        // A timeout may have reached the server and already cost the caller its
        // whole wait, so it is never retried. A request that may have been sent
        // is retried only when replaying it cannot run it twice. A connection
        // failure that repeats identically (refused, negative DNS) is not
        // retried at all: waiting cannot change its answer. The connect
        // deadline is retryable like any never-sent failure, and when it ends
        // the attempts it is reported as the request deadline it shares its
        // value with, so a blackholed host has one deterministic outcome.
        const code = transportCodeOf(error)
        const blocked = isLocallyBlockedTarget(error)
        const deterministic = blocked || (code !== null && DETERMINISTIC_CONNECT_FAILURES.has(code))
        const safe = isReplayable(request) || (code !== null && NEVER_SENT_CODES.has(code))
        if (
          attempt >= delays.length ||
          timeout.didTimeout() ||
          timeout.didCancel() ||
          !safe ||
          deterministic
        ) {
          // A caller cancel that lands as the fetch rejects outranks the
          // connect deadline: it is the caller's own abort, reported as
          // OPERATION_CANCELLED exactly as main did, never as a retryable
          // timeout the caller already refused to wait for.
          if (isConnectDeadline(error) && !timeout.didCancel()) throw this.#deadlineError()
          throw this.#transportError(timeout, code ?? (blocked ? 'bad port' : null), attempt + 1)
        }
      } finally {
        timeout.dispose()
      }
      await pause(delays[attempt] as number, request.signal)
    }
  }

  /** Names the request budget only: no host, URL, or credential material. */
  #deadlineError(): OcboxError {
    return new OcboxError({
      code: 'PROVIDER_TIMEOUT',
      message: `The hosted service did not respond within ${secondsOf(
        this.#options.timeoutMilliseconds,
      )} s`,
      requestId: newRequestId(),
      details: { nextStep: UNREACHABLE_NEXT_STEP },
    })
  }

  #transportError(timeout: TimeoutSignal, code: string | null = null, attempts = 1): OcboxError {
    if (timeout.didTimeout()) return this.#deadlineError()
    if (timeout.didCancel()) {
      return new OcboxError({
        code: 'OPERATION_CANCELLED',
        message: 'The hosted service request was cancelled',
        requestId: newRequestId(),
      })
    }
    const tried = attempts === 1 ? '1 attempt' : `${attempts} attempts`
    return new OcboxError({
      code: 'PROVIDER_UNAVAILABLE',
      message: `The hosted service could not be reached (${code ?? 'connection failed'}, ${tried})`,
      requestId: newRequestId(),
      details: { nextStep: UNREACHABLE_NEXT_STEP },
    })
  }
}
