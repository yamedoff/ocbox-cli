import { newRequestId } from '../../auth/errors.js'
import { serverAuthReason } from '../../auth/server-reasons.js'
import { RequestIdSchema, type RequestId } from '../../domain/ids.js'
import { OcboxError, type OcboxErrorCode, RedactedDetailsSchema } from '../../errors/index.js'
import { OcboxErrorCodeSchema } from '../../errors/codes.js'

export interface ApiFailureInput {
  readonly status: number
  readonly serverCode?: string | undefined
  readonly serverMessage?: string | undefined
  readonly reason?: string | undefined
  readonly reasonCode?: string | undefined
  readonly nextStep?: string | undefined
  readonly limitName?: string | undefined
  readonly limitValue?: number | undefined
  readonly requestId?: string | null | undefined
  readonly responseRequestId?: string | null | undefined
  readonly retryAfterSeconds?: number | null | undefined
  readonly operation?: string | undefined
  readonly notFoundCode?: OcboxErrorCode | undefined
  /**
   * The body was the API Worker's flat sign-in refusal (`AUTH_REFUSED` at the
   * top level). Its `reasonCode` selects fixed CLI text from the closed
   * catalogue, and the server's own message is never displayed.
   */
  readonly flatAuthRefusal?: boolean | undefined
}

/**
 * Preserves the server request ID when it already meets the public ID shape;
 * otherwise mints a local one. Server IDs are opaque strings, while the
 * public catalogue requires UUID/ULID request IDs.
 */
export function toRequestId(requestId: string | null | undefined): RequestId {
  if (typeof requestId === 'string') {
    const parsed = RequestIdSchema.safeParse(requestId)
    if (parsed.success) return parsed.data
  }
  return newRequestId()
}

function safeRequestId(requestId: string | null | undefined): RequestId {
  return toRequestId(requestId)
}

function normalizedCode(code: string | undefined): string {
  return (code ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
}

function catalogueOf(normalized: string): OcboxErrorCode | null {
  if (normalized === '') return null
  const parsed = OcboxErrorCodeSchema.safeParse(normalized)
  return parsed.success ? parsed.data : null
}

const SERVER_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/

function validRetryAfter(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null
  if (!Number.isInteger(value) || value < 0) return null
  return value
}

function validServerRequestId(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  return SERVER_REQUEST_ID_PATTERN.test(value) ? value : null
}

const SAFE_REASON_PATTERN = /^[a-z][a-z0-9_]{0,127}$/

function safeReasonDetail(
  value: string | undefined,
  key: 'reason' | 'reasonCode' | 'limitName',
): string | null {
  if (typeof value !== 'string' || !SAFE_REASON_PATTERN.test(value)) return null
  return RedactedDetailsSchema.safeParse({ [key]: value }).success ? value : null
}

function safeLimitValue(value: number | undefined): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return null
  return value
}

/**
 * Names the enforced limit and its next step in the human message. The writer
 * still appends a `Next:` line for errors without a limit; this keeps the
 * guidance together for refusals that carry `limitName`/`limitValue`.
 */
function withLimitGuidance(
  message: string,
  limitName: string | null,
  limitValue: number | null,
  nextStep: string | null,
): string {
  if (limitName === null && limitValue === null) return message
  const limit =
    limitName !== null && limitValue !== null
      ? `The ${limitName} limit is ${limitValue}.`
      : limitName !== null
        ? `The ${limitName} limit was reached.`
        : `The limit of ${String(limitValue)} was reached.`
  const trimmed = message.trim()
  const base = /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
  const combined = `${base} ${limit}`
  if (nextStep === null || combined.includes(nextStep)) return combined
  const withNext = `${combined} Next: ${nextStep}`
  // The public message is capped at 1000 characters; the writer prints a long
  // next step on its own line when it cannot fit inside the message.
  return withNext.length <= 1_000 ? withNext : combined
}

/**
 * The hosted service writes `nextStep` for two clients: the MCP tools and this
 * CLI. A step that names an MCP tool (`session_create`, `project_list`, …)
 * tells a terminal user nothing, so the known tool names are rewritten to the
 * CLI command that does the same work. Unknown names stay untouched: a tool
 * this table has not learned is better printed verbatim than guessed at.
 */
const MCP_TOOL_COMMANDS: Readonly<Record<string, string>> = {
  execution_cancel: '`ocbox cancel`',
  execution_get: '`ocbox execution get`',
  execution_start: '`ocbox exec`',
  gpu_check: '`ocbox gpu check`',
  operation_cancel: '`ocbox operation cancel`',
  operation_get: '`ocbox operation get`',
  environment_get: '`ocbox environment get`',
  environment_list: '`ocbox environment list`',
  project_create: '`ocbox project create`',
  project_delete: '`ocbox project delete`',
  project_get: '`ocbox project get`',
  project_list: '`ocbox project list`',
  preview_create: '`ocbox preview create`',
  session_create: '`ocbox start --new`',
  session_destroy: '`ocbox destroy`',
  session_get: '`ocbox session get`',
  session_list: '`ocbox session list`',
  session_start: '`ocbox start`',
  session_stop: '`ocbox stop`',
  sizes_list: '`ocbox sizes`',
  snapshot_create: '`ocbox snapshot save`',
  snapshot_delete: '`ocbox snapshot delete`',
  snapshot_list: '`ocbox snapshot list`',
  snapshot_restore: '`ocbox snapshot restore`',
  source_push_files: '`ocbox sync push`',
  source_read_snapshot: '`ocbox sync diff`',
  source_sync_apply: '`ocbox sync push`',
  source_sync_plan: '`ocbox sync push`',
  usage_list: '`ocbox usage list`',
  wallet_get: '`ocbox wallet get`',
}

// Longest first so `session_list` is not rewritten by a shorter prefix match.
const MCP_TOOL_PATTERN = new RegExp(
  `\\b(${Object.keys(MCP_TOOL_COMMANDS)
    .sort((left, right) => right.length - left.length)
    .join('|')})\\b`,
  'g',
)

/** Points a server-authored next step or message at the matching CLI command. */
export function rewriteMcpToolNames(text: string): string {
  return text.replace(MCP_TOOL_PATTERN, (name) => MCP_TOOL_COMMANDS[name] ?? name)
}

/** The refusal fields a hosted error envelope may carry. */
export interface RefusalEnvelope {
  readonly reason?: string | undefined
  readonly reasonCode?: string | undefined
  readonly nextStep?: string | undefined
  readonly limitName?: string | undefined
  readonly limitValue?: number | undefined
  readonly retryAfterSeconds?: number | undefined
}

interface ValidatedRefusalFields {
  readonly nextStep: string | null
  readonly reason: string | null
  readonly reasonCode: string | null
  readonly limitName: string | null
  readonly limitValue: number | null
  readonly retryAfterSeconds: number | null
}

/**
 * Validates and redacts every refusal field a server may supply. The next step
 * is written for the MCP client, so its tool names are pointed at the CLI
 * command first; the rewrite only swaps known tool names and never invents text.
 */
function validatedRefusalFields(input: RefusalEnvelope | ApiFailureInput): ValidatedRefusalFields {
  return {
    nextStep:
      typeof input.nextStep === 'string' &&
      RedactedDetailsSchema.safeParse({ nextStep: input.nextStep }).success
        ? rewriteMcpToolNames(input.nextStep)
        : null,
    reason: safeReasonDetail(input.reason, 'reason'),
    reasonCode: safeReasonDetail(input.reasonCode, 'reasonCode'),
    limitName: safeReasonDetail(input.limitName, 'limitName'),
    limitValue: safeLimitValue(input.limitValue),
    retryAfterSeconds: validRetryAfter(input.retryAfterSeconds),
  }
}

/**
 * Carries a refused create's server envelope onto the admission error the
 * catalogue already classified. The code, provider code, and friendly message
 * stay; the validated refusal fields travel as redacted details and the
 * enforced limit and next step join the human message.
 */
export function withRefusalEnvelope(error: OcboxError, envelope: RefusalEnvelope): OcboxError {
  const refusal = validatedRefusalFields(envelope)
  const details: Record<string, string | number> = {}
  if (refusal.nextStep !== null) {
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    details['nextStep'] = refusal.nextStep
  }
  if (refusal.reason !== null) {
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    details['reason'] = refusal.reason
  }
  if (refusal.reasonCode !== null) {
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    details['reasonCode'] = refusal.reasonCode
  }
  if (refusal.limitName !== null) {
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    details['limitName'] = refusal.limitName
  }
  if (refusal.limitValue !== null) {
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    details['limitValue'] = refusal.limitValue
  }
  if (refusal.retryAfterSeconds !== null) {
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    details['retryAfterSeconds'] = refusal.retryAfterSeconds
  }
  const message = withLimitGuidance(
    error.message,
    refusal.limitName,
    refusal.limitValue,
    refusal.nextStep,
  )
  if (Object.keys(details).length === 0 && message === error.message) return error
  return new OcboxError({
    code: error.code,
    message,
    requestId: error.requestId,
    ...(error.providerCode === undefined ? {} : { providerCode: error.providerCode }),
    ...(Object.keys(details).length === 0 ? {} : { details }),
  })
}

/**
 * Maps hosted HTTP/envelope failures to the stable public catalogue.
 * The pinned contract publishes the same catalogue the CLI owns, so a server
 * code that already names a catalogue entry is preserved exactly; anything
 * else falls back to a status-derived classification. Request IDs are always a
 * valid internal ID while the server request ID survives as redacted
 * `providerRequestId` metadata, and `Retry-After` hints survive as
 * `retryAfterSeconds`, matching the T15 OAuth client convention.
 */
export function mapApiFailureToOcboxError(input: ApiFailureInput): OcboxError {
  const requestId = safeRequestId(input.requestId)
  const code = normalizedCode(input.serverCode)
  const status = input.status
  const preserved = catalogueOf(code)
  const retryAfter = validRetryAfter(input.retryAfterSeconds)
  const serverRequestId =
    validServerRequestId(input.responseRequestId) ??
    validServerRequestId(
      typeof input.requestId === 'string' && RequestIdSchema.safeParse(input.requestId).success
        ? null
        : (input.requestId ?? null),
    )
  const details: Record<string, string | number> = {}
  if (input.operation !== undefined) {
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    details['operation'] = input.operation
  }
  if (retryAfter !== null) {
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    details['retryAfterSeconds'] = retryAfter
  }
  const refusal = validatedRefusalFields(input)
  const { nextStep, limitName, limitValue } = refusal
  if (nextStep !== null) {
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    details['nextStep'] = nextStep
  }
  if (refusal.reason !== null) {
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    details['reason'] = refusal.reason
  }
  if (refusal.reasonCode !== null) {
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    details['reasonCode'] = refusal.reasonCode
  }
  if (limitName !== null) {
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    details['limitName'] = limitName
  }
  if (limitValue !== null) {
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    details['limitValue'] = limitValue
  }
  if (
    serverRequestId !== null &&
    serverRequestId !== requestId &&
    validServerRequestId(serverRequestId) !== null
  ) {
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    details['providerRequestId'] = serverRequestId
  }
  const detailsOrUndefined = Object.keys(details).length === 0 ? undefined : details

  const build = (
    errorCode: OcboxErrorCode,
    fallbackMessage: string,
    providerCode: string | undefined = code === '' ? undefined : code.slice(0, 128),
  ): OcboxError => {
    const base = {
      code: errorCode,
      requestId,
      ...(providerCode === undefined ? {} : { providerCode }),
      ...(detailsOrUndefined === undefined ? {} : { details: detailsOrUndefined }),
    }
    const serverMessage = input.serverMessage
    if (typeof serverMessage === 'string' && serverMessage.trim().length > 0) {
      try {
        return new OcboxError({
          ...base,
          // A server message can also name the MCP tool it is answering; a
          // terminal user needs the CLI command instead.
          message: withLimitGuidance(
            rewriteMcpToolNames(serverMessage),
            limitName,
            limitValue,
            nextStep,
          ),
        })
      } catch {
        // The server message carried unsafe material; never echo it.
      }
    }
    return new OcboxError({
      ...base,
      message: withLimitGuidance(fallbackMessage, limitName, limitValue, nextStep),
    })
  }

  if (input.flatAuthRefusal === true) {
    // The Worker's flat sign-in refusal. Its reasonCode selects fixed CLI
    // text; the body's own message and next step are never displayed.
    const reason = serverAuthReason(input.reasonCode)
    if (reason !== null) {
      // The catalogue's fixed next step travels as redacted details, like the
      // OAuth client does, so the human writer can print it as its own line.
      // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
      details['nextStep'] = reason.nextStep
      // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
      details['reasonCode'] = reason.reasonCode
      const reference =
        serverRequestId !== null && /^req_[a-f0-9]{12}$/.test(serverRequestId)
          ? ` Reference ${serverRequestId}.`
          : ''
      const flatDetails = Object.keys(details).length === 0 ? undefined : details
      return new OcboxError({
        code:
          status === 429
            ? 'PROVIDER_RATE_LIMIT'
            : status >= 500
              ? 'PROVIDER_UNAVAILABLE'
              : status === 403
                ? 'AUTH_FORBIDDEN'
                : 'AUTH_REQUIRED',
        message: `${reason.message} ${reason.nextStep} Reason ${reason.reasonCode}.${reference}`,
        requestId,
        ...(code === '' ? {} : { providerCode: code.slice(0, 128) }),
        ...(flatDetails === undefined ? {} : { details: flatDetails }),
      })
    }
  }
  if (preserved !== null) {
    return build(preserved, fallbackFor(preserved))
  }
  if (code === 'RATE_LIMITED' || status === 429) {
    return build('PROVIDER_RATE_LIMIT', 'The hosted service rate limit was reached')
  }
  if (code === 'SERVICE_UNAVAILABLE' || status === 503) {
    return build('PROVIDER_UNAVAILABLE', 'The hosted service is temporarily unavailable')
  }
  if (status === 401 || code === 'UNAUTHENTICATED' || code === 'INVALID_CLIENT') {
    return build('AUTH_REQUIRED', 'Authentication is required; run `ocbox auth login`')
  }
  if (code === 'INVALID_GRANT') {
    return build('AUTH_REQUIRED', 'Authentication is required; run `ocbox auth login`')
  }
  if (status === 403 || code === 'FORBIDDEN' || code === 'CSRF_TOKEN_INVALID') {
    return build('AUTH_FORBIDDEN', 'The hosted service refused the authenticated request')
  }
  if (status === 404) {
    const notFound = input.notFoundCode ?? 'PROJECT_NOT_FOUND'
    return build(notFound, 'The requested hosted resource was not found')
  }
  if (
    status === 409 ||
    code === 'IDEMPOTENCY_CONFLICT' ||
    code === 'IDEMPOTENCY_IN_PROGRESS' ||
    code === 'SESSION_STATE_CONFLICT' ||
    code === 'OPERATION_NOT_CANCELLABLE' ||
    code === 'EXECUTION_NOT_CANCELLABLE' ||
    code === 'EXECUTION_NOT_COMPLETE' ||
    code === 'SOURCE_CHUNK_CONFLICT'
  ) {
    return build('OPERATION_CONFLICT', 'The hosted operation conflicts with current state')
  }
  if (code === 'SOURCE_INTEGRITY_FAILED') {
    return build('SYNC_INTEGRITY', 'The hosted source checksum did not match')
  }
  if (code === 'SOURCE_INCOMPLETE') {
    return build('SYNC_FAILED', 'The hosted source transfer is incomplete')
  }
  if (code === 'SOURCE_LIMIT_EXCEEDED' || status === 413 || code === 'PAYLOAD_TOO_LARGE') {
    return build('SYNC_TOO_LARGE', 'The hosted source transfer exceeds the size limit')
  }
  if (code.includes('PAYMENT')) {
    return build('PAYMENT_REQUIRED', 'The hosted service requires payment for this action')
  }
  if (code.includes('INSUFFICIENT') || code.includes('CREDITS')) {
    return build('INSUFFICIENT_CREDITS', 'The hosted account has insufficient credits')
  }
  if (code.includes('QUOTA')) {
    return build('PROVIDER_QUOTA', 'The hosted service quota was exceeded')
  }
  if (code.includes('USAGE') || code.includes('LIMIT_EXCEEDED')) {
    return build('USAGE_LIMIT', 'The hosted service usage limit was reached')
  }
  if (
    code === 'VALIDATION_ERROR' ||
    code === 'INVALID_REQUEST' ||
    code === 'INVALID_CURSOR' ||
    code === 'IDEMPOTENCY_KEY_REQUIRED' ||
    status === 400 ||
    status === 422
  ) {
    return build('INVALID_SPEC', 'The hosted service rejected the request')
  }
  if (status === 405 || status === 406) {
    return build('CONFIG_INVALID', 'The hosted service rejected the request method')
  }
  if (status === 504) {
    return build('PROVIDER_TIMEOUT', 'The hosted service did not respond in time')
  }
  if (status === 500) {
    return build('INTERNAL', 'The hosted service returned an unexpected response')
  }
  if (status >= 500) {
    return build('PROVIDER_UNAVAILABLE', 'The hosted service is temporarily unavailable')
  }
  return build('INTERNAL', 'The hosted service returned an unexpected response')
}

function fallbackFor(code: OcboxErrorCode): string {
  switch (code) {
    case 'AUTH_REQUIRED':
      return 'Authentication is required; run `ocbox auth login`'
    case 'AUTH_EXPIRED':
      return 'The hosted credential is no longer valid; run `ocbox auth login` again'
    case 'AUTH_FORBIDDEN':
      return 'The hosted service refused the request'
    case 'PROVIDER_RATE_LIMIT':
      return 'The hosted service is rate limiting requests; retry later'
    case 'PROVIDER_UNAVAILABLE':
      return 'The hosted service is temporarily unavailable; retry later'
    case 'PROVIDER_TIMEOUT':
      return 'The hosted service did not respond in time'
    case 'PROVIDER_QUOTA':
      return 'The hosted account quota has been exhausted'
    case 'PROVIDER_CAPACITY':
      return 'The hosted service has no capacity for this operation'
    case 'PROVIDER_REGION_UNAVAILABLE':
      return 'The requested hosted region is unavailable'
    case 'OPERATION_CONFLICT':
      return 'The hosted resource is already being mutated; retry the command'
    case 'OPERATION_TIMEOUT':
      return 'The hosted operation did not complete before its deadline'
    case 'OPERATION_CANCELLED':
      return 'The hosted operation was cancelled'
    case 'PROJECT_NOT_FOUND':
      return 'The hosted Project was not found'
    case 'ENVIRONMENT_NOT_FOUND':
      return 'The hosted Session was not found'
    case 'SANDBOX_NOT_FOUND':
      return 'The hosted Sandbox was not found'
    case 'SANDBOX_NOT_READY':
      return 'The hosted Sandbox is not ready'
    case 'PAYMENT_REQUIRED':
      return 'The hosted account requires payment before this operation'
    case 'INSUFFICIENT_CREDITS':
      return 'The hosted account has insufficient credits'
    case 'USAGE_LIMIT':
      return 'The hosted account usage limit has been reached'
    case 'SYNC_TOO_LARGE':
      return 'The hosted service rejected the payload as too large'
    case 'SYNC_INTEGRITY':
      return 'The hosted source checksum did not match'
    case 'SYNC_FAILED':
      return 'The hosted source transfer is incomplete'
    case 'INVALID_SPEC':
      return 'The hosted service rejected the request'
    case 'CAPABILITY_UNSUPPORTED':
      return 'The hosted service does not support this capability'
    default:
      return 'The hosted service returned an unexpected response'
  }
}

export interface ErrorEnvelopeLike {
  readonly error?:
    | {
        readonly code?: unknown
        readonly reason?: unknown
        readonly reasonCode?: unknown
        readonly message?: unknown
        readonly nextStep?: unknown
        readonly limitName?: unknown
        readonly limitValue?: unknown
        readonly retryAfterSeconds?: unknown
      }
    | undefined
  readonly requestId?: unknown
}

export function isErrorEnvelopeLike(value: unknown): value is ErrorEnvelopeLike {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  // Index-signature access is required by TS4111; biome's useLiteralKeys
  // suggestion conflicts with the compiler rule here.
  // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
  const error = record['error']
  if (error === null || typeof error !== 'object') return false
  // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
  return typeof (error as Record<string, unknown>)['code'] === 'string'
}

/**
 * The flat refusal the API Worker answers for sign-in and some product errors:
 * `{code, reasonCode, message, nextStep, retryable, requestId}` at the top
 * level, with no `error` wrapper. Sign-in text remains CLI-owned, but other
 * refusal codes keep their safe server reason and next step.
 */
function flatRefusalOf(body: unknown): { readonly code: string } | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null
  const record = body as Record<string, unknown>
  // Index-signature access is required by TS4111; biome's useLiteralKeys
  // suggestion conflicts with the compiler rule here.
  // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
  const code = record['code']
  if (code === 'AUTH_REFUSED' || code === 'RATE_LIMITED') return { code }
  if (typeof code !== 'string') return null
  // A normal resource can have a top-level `code` too. An error-shaped body
  // also carries its message; envelopeOf is only used at failure boundaries.
  // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
  const message = record['message']
  return typeof message === 'string' ? { code } : null
}

/** Extracts the server code/message/next step/requestId/retry hint from a generated body. */
export function envelopeOf(body: unknown): {
  code?: string | undefined
  reason?: string | undefined
  reasonCode?: string | undefined
  message?: string | undefined
  nextStep?: string | undefined
  limitName?: string | undefined
  limitValue?: number | undefined
  requestId?: string | undefined
  retryAfterSeconds?: number | undefined
} {
  if (!isErrorEnvelopeLike(body)) {
    const flat = flatRefusalOf(body)
    if (flat === null) return {}
    const record = body as Record<string, unknown>
    // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
    const requestId = record['requestId']
    if (flat.code === 'AUTH_REFUSED') {
      // Sign-in wording is always the CLI's fixed catalogue (`serverAuthReason`).
      // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
      const reasonCode = record['reasonCode']
      return {
        code: flat.code,
        ...(typeof reasonCode === 'string' ? { reasonCode } : {}),
        ...(typeof requestId === 'string' ? { requestId } : {}),
      }
    }
    // Other flat refusals have exactly the wrapped error's safe field surface.
    return envelopeOf({ error: record, requestId })
  }
  const error = body.error as {
    code?: unknown
    reason?: unknown
    reasonCode?: unknown
    message?: unknown
    nextStep?: unknown
    limitName?: unknown
    limitValue?: unknown
    retryAfterSeconds?: unknown
  }
  const retryAfter =
    typeof error.retryAfterSeconds === 'number' &&
    Number.isInteger(error.retryAfterSeconds) &&
    error.retryAfterSeconds >= 0
      ? error.retryAfterSeconds
      : undefined
  return {
    ...(typeof error.code === 'string' ? { code: error.code } : {}),
    ...(typeof error.reason === 'string' ? { reason: error.reason } : {}),
    ...(typeof error.reasonCode === 'string' ? { reasonCode: error.reasonCode } : {}),
    ...(typeof error.message === 'string' ? { message: error.message } : {}),
    ...(typeof error.nextStep === 'string' ? { nextStep: error.nextStep } : {}),
    ...(typeof error.limitName === 'string' ? { limitName: error.limitName } : {}),
    ...(typeof error.limitValue === 'number' ? { limitValue: error.limitValue } : {}),
    ...(typeof body.requestId === 'string' ? { requestId: body.requestId } : {}),
    ...(retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter }),
  }
}
