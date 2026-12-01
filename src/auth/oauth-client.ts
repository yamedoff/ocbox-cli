import { z } from 'zod'
import { OcboxError } from '../errors/index.js'
import { serverAuthReason } from './server-reasons.js'
import { assertCliVersionSupported } from '../version/gate.js'
import { normalizeIssuer, validateEndpointOverride } from './config.js'
import { newRequestId } from './errors.js'
import type { FetchPort } from './ports.js'

const MAX_RESPONSE_BYTES = 64 * 1024
/**
 * The protocol parse ceiling is also the wire ceiling: token-pair payloads must
 * parse within `MAX_RESPONSE_BYTES` (64 KiB, matching the pinned contract-shape
 * bound) and a successful revocation response carries no meaningful content, so
 * anything above 64 KiB is detected and discarded (stopped mid-stream) instead
 * of trickling through the socket or being mistaken for success.
 *
 * The server's own error field (`invalid_grant`, `invalid_client`, ...) is an
 * RFC 6749 token; anything outside this alphabet is dropped rather than echoed.
 */
const PROVIDER_CODE_PATTERN = /^[A-Za-z0-9._~:-]{1,64}$/

/**
 * The authorization server's token response, before mapping. The server answers
 * RFC 6749 snake_case; `refresh_token` is optional (it is absent when the client
 * did not ask for `offline_access`), and unknown fields are ignored so a future
 * server addition cannot break an older CLI. Numeric fields accept a string of
 * digits because RFC 6749 says all token-response values are strings; this
 * server sends numbers, and both forms are accepted.
 *
 * Tokens are opaque, but a floor on their length still catches a truncated or
 * nonsense body before it is stored, and the scope vocabulary is closed and
 * lowercase, so a value outside that alphabet is refused rather than carried
 * into status output or scope comparisons.
 */
const OPAQUE_TOKEN = z
  .string()
  .min(16)
  .max(16_384)
  .regex(/^[\x21-\x7e]+$/)
const SCOPE_LIST_PATTERN = /^[a-z0-9._:-]+(?: [a-z0-9._:-]+)*$/
const digitString = z.union([
  z.number(),
  z
    .string()
    .regex(/^[0-9]{1,10}$/)
    .transform((value) => Number(value)),
])
export const ServerTokenResponseSchema = z.object({
  access_token: OPAQUE_TOKEN,
  token_type: z.string().max(32),
  expires_in: digitString.pipe(z.number().int().min(1).max(86_400)),
  scope: z
    .string()
    .max(2_048)
    .refine((value) => value === '' || SCOPE_LIST_PATTERN.test(value))
    .optional(),
  refresh_token: OPAQUE_TOKEN.optional(),
})
export type ServerTokenResponse = z.infer<typeof ServerTokenResponseSchema>

/** The CLI's internal token pair; orchestration and storage use this shape only. */
export interface CliTokenPair {
  readonly accessToken: string
  readonly tokenType: 'Bearer'
  readonly expiresIn: number
  readonly scope: string
  readonly refreshToken?: string | undefined
}

/**
 * Maps the snake_case wire response onto the internal pair. The bearer type is
 * normalized (`token_type` is case-insensitive per RFC 6749); any other scheme
 * is refused because the CLI can only ever present `Bearer`.
 */
export function tokenPairFromServer(response: ServerTokenResponse): CliTokenPair {
  if (response.token_type.trim().toLowerCase() !== 'bearer') {
    throw unsafeMessage('The authentication response named an unsupported token type')
  }
  return {
    accessToken: response.access_token,
    expiresIn: response.expires_in,
    ...(response.refresh_token === undefined ? {} : { refreshToken: response.refresh_token }),
    scope: response.scope ?? '',
    tokenType: 'Bearer',
  }
}

interface ErrorEnvelope {
  readonly error?: unknown
  readonly code?: unknown
  readonly reasonCode?: unknown
  readonly requestId?: unknown
}

/**
 * Reads the server's refusal envelope: `error` is a top-level RFC 6749 string,
 * with `reasonCode`, `message`, `nextStep` and `requestId` beside it.
 */
function errorFromBody(text: string): ErrorEnvelope {
  if (text.length === 0 || text.length > MAX_RESPONSE_BYTES) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const body = parsed as Record<string, unknown>
    return {
      code: body['error'],
      reasonCode: body['reasonCode'],
      requestId: body['requestId'],
    }
  } catch {
    return {}
  }
}

function providerCodeOf(envelope: ErrorEnvelope): string | undefined {
  return typeof envelope.code === 'string' && PROVIDER_CODE_PATTERN.test(envelope.code)
    ? envelope.code
    : undefined
}

function unsafeMessage(message: string): OcboxError {
  return new OcboxError({
    code: 'PROVIDER_AUTH',
    message,
    requestId: newRequestId(),
  })
}

/**
 * Reads at most the protocol ceiling (`MAX_RESPONSE_BYTES`) from the response
 * and cancels the body beyond that, so an oversized stream cannot buffer
 * unboundedly in the CLI process or be mistaken for a valid payload.
 */
async function readBoundedResponseText(response: Response, signal: AbortSignal): Promise<string> {
  const body = response.body
  if (body === null) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder('utf8', { fatal: false })
  let bytes = 0
  let text = ''
  let aborted = signal.aborted
  const onAbort = (): void => {
    aborted = true
    void reader.cancel().catch(() => undefined)
  }
  if (aborted) {
    await reader.cancel().catch(() => undefined)
    throw new Error('Authentication response read was cancelled')
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (aborted || signal.aborted) throw new Error('Authentication response read was cancelled')
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new OversizedResponseError()
      }
      text += decoder.decode(value, { stream: true })
    }
    if (aborted || signal.aborted) throw new Error('Authentication response read was cancelled')
    text += decoder.decode()
    return text
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

class OversizedResponseError extends Error {
  constructor() {
    super('Authentication response exceeded the bounded read size')
    this.name = 'OversizedResponseError'
  }
}

const FORM_HEADERS = {
  accept: 'application/json',
  'content-type': 'application/x-www-form-urlencoded',
} as const

/**
 * The token and revocation endpoints take RFC 6749 form bodies. Values that
 * carry protocol material are already validated before they reach this point,
 * and `URLSearchParams` percent-encodes every field, so no value can inject a
 * field separator.
 */
function formBody(fields: Readonly<Record<string, string>>): string {
  return new URLSearchParams(fields).toString()
}

/**
 * Forces `redirect: 'manual'` on every protocol request. The redirect policy is
 * applied last so a caller-supplied `init` can never override it.
 */
export function withRedirectDisabled(init: RequestInit): RequestInit {
  // OAuth token/revocation endpoints must never hand credentials across a
  // redirect; manual-mode makes any 3xx surface as an opaque failure instead.
  return { ...init, redirect: 'manual' }
}

/**
 * Minimal public-client OAuth protocol client for the CLI token and revocation
 * endpoints. It attaches no credentials to the protocol requests and never
 * lets fetch follow a redirect (manual mode): token, verifier, and refresh
 * material can only ever travel to the validated configured endpoints. It never
 * logs or embeds tokens, codes, or verifiers in errors.
 */
/** Endpoints, client id, transport, and bound timeout for the protocol client. */
export interface CliOAuthClientOptions {
  /** Configured hosted API base used to bind both credential-bearing endpoints. */
  readonly apiBase?: string | undefined
  readonly tokenEndpoint: string
  readonly revocationEndpoint: string
  readonly clientId: string
  readonly fetch: FetchPort
  readonly timeoutMilliseconds: number
}

export interface ExchangeAuthorizationCodeInput {
  readonly code: string
  readonly redirectUri: string
  readonly codeVerifier: string
  readonly signal?: AbortSignal | undefined
}

export interface RefreshInput {
  readonly refreshToken: string
  readonly signal?: AbortSignal | undefined
}

export interface RevokeInput {
  readonly token: string
  readonly signal?: AbortSignal | undefined
}

/** Narrow OAuth protocol port so orchestration can be faked in tests. */
export interface CliOAuthClientPort {
  exchangeAuthorizationCode(input: ExchangeAuthorizationCodeInput): Promise<CliTokenPair>
  refresh(input: RefreshInput): Promise<CliTokenPair>
  revoke(input: RevokeInput): Promise<void>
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

function retryAfterSeconds(response: Response): number | undefined {
  const header = response.headers.get('retry-after')
  if (header === null) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0 && seconds <= 86_400) return Math.trunc(seconds)
  const date = Date.parse(header)
  if (Number.isFinite(date)) {
    const delta = Math.max(0, Math.ceil((date - Date.now()) / 1_000))
    return delta <= 86_400 ? delta : undefined
  }
  return undefined
}

/**
 * Minimal public-client OAuth protocol client for the CLI token and revocation
 * endpoints. It never logs or embeds tokens, codes, or verifiers in errors.
 */
export class CliOAuthClient implements CliOAuthClientPort {
  readonly #options: CliOAuthClientOptions

  constructor(options: CliOAuthClientOptions) {
    if (!Number.isFinite(options.timeoutMilliseconds) || options.timeoutMilliseconds <= 0) {
      throw new TypeError('The authentication timeout must be a positive number')
    }
    const expectedApiBase =
      options.apiBase === undefined ? undefined : normalizeIssuer(options.apiBase)
    validateEndpointOverride('tokenEndpoint', options.tokenEndpoint, { expectedApiBase })
    validateEndpointOverride('revocationEndpoint', options.revocationEndpoint, { expectedApiBase })
    if (
      expectedApiBase === undefined &&
      new URL(options.tokenEndpoint.trim()).origin !==
        new URL(options.revocationEndpoint.trim()).origin
    ) {
      throw new TypeError('The token and revocation endpoints must share one hosted API origin')
    }
    this.#options = {
      ...options,
      revocationEndpoint: options.revocationEndpoint.trim(),
      tokenEndpoint: options.tokenEndpoint.trim(),
    }
  }

  async exchangeAuthorizationCode(input: ExchangeAuthorizationCodeInput): Promise<CliTokenPair> {
    return this.#postToken(
      {
        client_id: this.#options.clientId,
        code: input.code,
        code_verifier: input.codeVerifier,
        grant_type: 'authorization_code',
        redirect_uri: input.redirectUri,
      },
      input.signal,
    )
  }

  async refresh(input: RefreshInput): Promise<CliTokenPair> {
    return this.#postToken(
      {
        client_id: this.#options.clientId,
        grant_type: 'refresh_token',
        refresh_token: input.refreshToken,
      },
      input.signal,
    )
  }

  async revoke(input: RevokeInput): Promise<void> {
    assertCliVersionSupported()
    const timeout = withTimeout(input.signal, this.#options.timeoutMilliseconds)
    try {
      if (timeout.didCancel() || timeout.didTimeout()) throw this.#transportError(timeout)
      const response = await this.#options.fetch(
        this.#options.revocationEndpoint,
        withRedirectDisabled({
          body: formBody({ client_id: this.#options.clientId, token: input.token }),
          headers: FORM_HEADERS,
          method: 'POST',
          signal: timeout.signal,
        }),
      )
      let text = ''
      let readFailed = false
      try {
        text = await readBoundedResponseText(response, timeout.signal)
      } catch {
        readFailed = true
      }
      if (timeout.didTimeout() || timeout.didCancel()) throw this.#transportError(timeout)
      if (!response.ok) throw this.#mapError(response, text)
      // The contract defines no meaningful success content (204/200); a body
      // that cannot be read within the 64 KiB ceiling is a protocol violation,
      // never accepted silently as success.
      if (readFailed) throw unsafeMessage('The revocation response was not understood')
    } catch (error) {
      if (error instanceof OcboxError) throw error
      throw this.#transportError(timeout)
    } finally {
      timeout.dispose()
    }
  }

  async #postToken(
    body: Readonly<Record<string, string>>,
    signal: AbortSignal | undefined,
  ): Promise<CliTokenPair> {
    assertCliVersionSupported()
    const timeout = withTimeout(signal, this.#options.timeoutMilliseconds)
    try {
      if (timeout.didCancel() || timeout.didTimeout()) throw this.#transportError(timeout)
      const response = await this.#options.fetch(
        this.#options.tokenEndpoint,
        withRedirectDisabled({
          body: formBody(body),
          headers: FORM_HEADERS,
          method: 'POST',
          signal: timeout.signal,
        }),
      )
      let text = ''
      let readFailed = false
      try {
        text = await readBoundedResponseText(response, timeout.signal)
      } catch {
        // The bounded read shield (response size/tearing) is not diagnostic;
        // the payload can never be trusted or echoed.
        readFailed = true
      }
      if (timeout.didTimeout() || timeout.didCancel()) throw this.#transportError(timeout)
      if (!response.ok) throw this.#mapError(response, text)
      if (readFailed || text.length === 0) {
        throw unsafeMessage('The authentication response was not understood')
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw unsafeMessage('The authentication response was not understood')
      }
      const result = ServerTokenResponseSchema.safeParse(parsed)
      if (!result.success) throw unsafeMessage('The authentication response was not understood')
      return tokenPairFromServer(result.data)
    } catch (error) {
      if (error instanceof OcboxError) throw error
      throw this.#transportError(timeout)
    } finally {
      timeout.dispose()
    }
  }

  #mapError(response: Response, text: string): OcboxError {
    const envelope = errorFromBody(text)
    const requestId = newRequestId()
    const providerCode = providerCodeOf(envelope)
    const headerRequestId = response.headers.get('x-request-id')
    const retryAfter = retryAfterSeconds(response)
    const reason = serverAuthReason(envelope.reasonCode)
    const details: Record<string, string | number> = {}
    // Index-signature access is required by TS4111 for this redacted details map.
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    if (retryAfter !== undefined) details['retryAfterSeconds'] = retryAfter
    if (headerRequestId !== null && /^[A-Za-z0-9._:-]{1,128}$/.test(headerRequestId)) {
      // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
      details['providerRequestId'] = headerRequestId
    }
    if (reason !== null) {
      details['reasonCode'] = reason.reasonCode
      details['nextStep'] = reason.nextStep
    }
    const base = {
      ...(providerCode === undefined ? {} : { providerCode }),
      ...(Object.keys(details).length === 0 ? {} : { details }),
      requestId,
    }
    if (reason !== null) {
      const reference =
        headerRequestId !== null && /^req_[a-f0-9]{12}$/.test(headerRequestId)
          ? ` Reference ${headerRequestId}.`
          : ''
      return new OcboxError({
        ...base,
        code:
          response.status === 429
            ? 'PROVIDER_RATE_LIMIT'
            : response.status >= 500
              ? 'PROVIDER_UNAVAILABLE'
              : response.status === 403
                ? 'AUTH_FORBIDDEN'
                : 'AUTH_REQUIRED',
        message: `${reason.message} ${reason.nextStep} Reason ${reason.reasonCode}.${reference}`,
      })
    }
    switch (response.status) {
      case 429:
        return new OcboxError({
          ...base,
          code: 'PROVIDER_RATE_LIMIT',
          message: 'The authentication service is rate limiting requests; retry later',
        })
      case 503:
        return new OcboxError({
          ...base,
          code: 'PROVIDER_UNAVAILABLE',
          message: 'The hosted authentication service is temporarily unavailable',
        })
      case 403:
        return new OcboxError({
          ...base,
          code: 'AUTH_FORBIDDEN',
          message: 'The authentication service refused the request',
        })
      case 400:
      case 401:
        return new OcboxError({
          ...base,
          code: 'AUTH_REQUIRED',
          message: 'The authorization grant is not valid; run `ocbox auth login` again',
        })
      default:
        return new OcboxError({
          ...base,
          code: 'PROVIDER_AUTH',
          message: 'The authentication service returned an unexpected response',
        })
    }
  }

  #transportError(timeout: TimeoutSignal): OcboxError {
    if (timeout.didTimeout()) {
      return new OcboxError({
        code: 'PROVIDER_TIMEOUT',
        message: 'The hosted authentication service did not respond in time',
        requestId: newRequestId(),
      })
    }
    if (timeout.didCancel()) {
      return new OcboxError({
        code: 'OPERATION_CANCELLED',
        message: 'The authentication request was cancelled',
        requestId: newRequestId(),
      })
    }
    return new OcboxError({
      code: 'PROVIDER_UNAVAILABLE',
      message: 'The hosted authentication service could not be reached',
      requestId: newRequestId(),
    })
  }
}
