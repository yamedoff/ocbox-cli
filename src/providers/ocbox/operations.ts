import type {
  OpenCloudBoxClient,
  Operation as HostedOperation,
} from '../../api/generated/client.js'
import { OcboxError } from '../../errors/index.js'
import { newRequestId } from '../../auth/errors.js'
import { RequestIdSchema } from '../../domain/ids.js'
import { IdempotencyKeySchema } from '../../domain/ids.js'
import {
  envelopeOf,
  mapApiFailureToOcboxError,
  toRequestId,
  withRefusalEnvelope,
} from '../../api/client/errors.js'
import type { OcboxApiClient } from '../../api/client/client.js'
import { admissionError } from './requested-spec.js'
import {
  DEFAULT_RETRY_POLICY,
  Deadline,
  type RetryPolicy,
  resolvePollDelayMilliseconds,
  sleepWithSignal,
  parseRetryAfterSeconds,
} from './retry.js'
import {
  HostedOperationSchema,
  isTerminalOperationState,
  type HostedOperationState,
} from './wire.js'

export const DEFAULT_SOURCE_APPLY_POLL_MILLISECONDS = 1_000

/**
 * Steady cadence for lifecycle waits while the server answers cleanly. Pure
 * exponential backoff from 250 ms meant a box that was ready after 2 s was
 * only seen after the 4 s sleep; failures and Retry-After hints still back
 * off through the retry policy.
 */
export const DEFAULT_HEALTHY_POLL_MILLISECONDS = 250

/**
 * Healthy-poll cadence for `start --new`: about 63 serial polls at a fixed
 * interval made the median create wait 3 s and the tail 25 s. The first
 * question is asked almost at once and each clean "still running" answer
 * stretches the next wait, capped near a second, so a box that is ready
 * quickly is seen quickly and a slow one is not hammered.
 */
export const DEFAULT_CREATE_POLL_MILLISECONDS = 125
export const DEFAULT_CREATE_POLL_MAX_MILLISECONDS = 1_000
/** The factor each clean poll multiplies the previous wait by, before the cap. */
export const CREATE_POLL_GROWTH = 1.6

/** Ceiling for a grown healthy cadence; the base is the caller's first wait. */
export const DEFAULT_HEALTHY_POLL_MAX_MILLISECONDS = 1_000

/**
 * The next healthy-poll wait: start at the base, grow by `CREATE_POLL_GROWTH`,
 * cap at the ceiling. `current` is the wait that preceded the answer being
 * handled, and `undefined` when no poll has slept yet.
 */
export function nextHealthyPollMilliseconds(
  current: number | undefined,
  base: number = DEFAULT_CREATE_POLL_MILLISECONDS,
  maximum: number = DEFAULT_HEALTHY_POLL_MAX_MILLISECONDS,
): number {
  if (current === undefined) return Math.min(base, maximum)
  return Math.min(Math.round(current * CREATE_POLL_GROWTH), maximum)
}

function nextHealthyPollWait(
  current: number | undefined,
  options: Pick<WaitOperationOptions, 'healthyPollMilliseconds' | 'healthyPollMaxMilliseconds'>,
): number {
  const base = options.healthyPollMilliseconds ?? DEFAULT_HEALTHY_POLL_MILLISECONDS
  const maximum = options.healthyPollMaxMilliseconds ?? DEFAULT_HEALTHY_POLL_MAX_MILLISECONDS
  return nextHealthyPollMilliseconds(current, Math.min(base, maximum), maximum)
}

/**
 * A server-provided wait for the next poll, when the Operation carries one.
 * The vendored contract publishes no such field today, so this reads only the
 * additive `pollAfterMilliseconds` the wire schema accepts and otherwise
 * returns null, leaving the client's cadence in charge. A hint from
 * `error.retryAfterSeconds` is applied by the retry path below, not here.
 */
function operationPollHint(operation: HostedOperation): number | null {
  const value = (operation as { pollAfterMilliseconds?: number | undefined }).pollAfterMilliseconds
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.min(Math.trunc(value), DEFAULT_HEALTHY_POLL_MAX_MILLISECONDS)
    : null
}

export interface WaitOperationOptions {
  /** Let the caller map terminal failures for its command. */
  readonly returnTerminalFailure?: boolean | undefined
  readonly deadlineMilliseconds?: number | undefined
  readonly maxWaitMilliseconds?: number | undefined
  readonly pollMilliseconds?: number | undefined
  /**
   * Opt in to a healthy-poll cadence: the first wait is this value and each
   * clean answer grows it (see `nextHealthyPollMilliseconds`); failures still
   * back off through the retry policy.
   */
  readonly healthyPollMilliseconds?: number | undefined
  /** Ceiling for the grown healthy cadence; defaults to `DEFAULT_HEALTHY_POLL_MAX_MILLISECONDS`. */
  readonly healthyPollMaxMilliseconds?: number | undefined
  readonly signal?: AbortSignal | undefined
  readonly sleep?: ((milliseconds: number) => Promise<void>) | undefined
  readonly now?: (() => number) | undefined
  readonly store?: OperationCheckpointStore | undefined
  readonly policy?: RetryPolicy | undefined
  readonly random?: (() => number) | undefined
  readonly createId?: (() => string) | undefined
}

/**
 * Durable checkpoint written after every poll. A restarted CLI can reload the
 * last observed Operation state (and retry attempt) and either return a
 * terminal result without any network call or resume polling where it stopped.
 */
export interface OperationCheckpoint {
  readonly operationId: string
  readonly state: HostedOperationState | null
  readonly progress: number
  readonly requestId: string | null
  readonly attempt: number
  readonly operation: HostedOperation | null
}

export interface OperationCheckpointStore {
  load(operationId: string): Promise<OperationCheckpoint | null>
  save(checkpoint: OperationCheckpoint): Promise<void>
}

/**
 * Explicit durability contract for a checkpoint store. `ephemeral` keeps
 * checkpoints process-local, so a CLI restart re-polls from scratch; `durable`
 * is only claimed when a restart-surviving store is explicitly supplied.
 */
export type OperationCheckpointDurability = 'durable' | 'ephemeral'

/** Deterministic in-memory store used by tests and ephemeral CLI invocations. */
export class MemoryOperationCheckpointStore implements OperationCheckpointStore {
  readonly #entries = new Map<string, OperationCheckpoint>()

  load(operationId: string): Promise<OperationCheckpoint | null> {
    return Promise.resolve(this.#entries.get(operationId) ?? null)
  }

  save(checkpoint: OperationCheckpoint): Promise<void> {
    this.#entries.set(checkpoint.operationId, checkpoint)
    return Promise.resolve()
  }
}

const DEFAULT_DEADLINE_MS = 5 * 60_000

function freshRequestId(createId: (() => string) | undefined): ReturnType<typeof newRequestId> {
  if (createId === undefined) return newRequestId()
  const parsed = RequestIdSchema.safeParse(createId())
  return parsed.success ? parsed.data : newRequestId()
}

function cancelledError(createId: (() => string) | undefined): OcboxError {
  return new OcboxError({
    code: 'OPERATION_CANCELLED',
    message: 'The hosted operation wait was cancelled',
    requestId: freshRequestId(createId),
  })
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted ?? false
}

function throwIfCancelled(
  signal: AbortSignal | undefined,
  createId: (() => string) | undefined,
): void {
  if (isAborted(signal)) throw cancelledError(createId)
}

const defaultSleep = (milliseconds: number): Promise<void> => sleepWithSignal(milliseconds)

async function abortableSleep(
  sleep: (milliseconds: number) => Promise<void>,
  milliseconds: number,
  signal: AbortSignal | undefined,
  createId: (() => string) | undefined,
): Promise<void> {
  if (isAborted(signal)) throw cancelledError(createId)
  try {
    if (sleep === defaultSleep) {
      await sleepWithSignal(milliseconds, signal)
    } else {
      await sleep(milliseconds)
    }
  } catch (error) {
    if (isAborted(signal)) throw cancelledError(createId)
    if (error instanceof Error && error.name === 'AbortError') throw cancelledError(createId)
    throw error
  }
  if (isAborted(signal)) throw cancelledError(createId)
}

function retryAfterOf(body: unknown): number | null {
  if (body === null || typeof body !== 'object') return null
  const error = (body as { error?: unknown }).error
  if (error === null || typeof error !== 'object') return null
  const value = (error as { retryAfterSeconds?: unknown }).retryAfterSeconds
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

/**
 * Transient gateway/server statuses that a long poll should ride out even
 * though the generic mapping classifies a bare 500 as a non-retryable
 * `INTERNAL`. Bounds are enforced by the poll deadline, not by these statuses.
 */
const TRANSIENT_POLL_STATUSES: ReadonlySet<number> = new Set([500, 502])

function pollFailureRetryable(mapped: OcboxError, status: number): boolean {
  return mapped.retryable || TRANSIENT_POLL_STATUSES.has(status)
}

const NON_CANCELLABLE_SERVER_CODES: ReadonlySet<string> = new Set([
  'OPERATION_NOT_CANCELLABLE',
  'EXECUTION_NOT_CANCELLABLE',
])

function normalizedServerCode(code: string | undefined): string {
  return (code ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
}

/**
 * Maps a terminal Operation state to the same error the live poll path throws,
 * so a checkpoint replay of `failed`/`cancelled` can never be reported as a
 * success. Returns null for `succeeded` (and any non-terminal state).
 */
function terminalFailureOf(operation: HostedOperation): OcboxError | null {
  if (operation.state === 'cancelled') {
    return new OcboxError({
      code: 'OPERATION_CANCELLED',
      message: 'The hosted operation was cancelled',
      requestId: toRequestId(operation.requestId),
      ...(operation.error === null ? {} : { providerCode: operation.error.code.slice(0, 128) }),
    })
  }
  if (operation.state === 'failed') {
    const error = operation.error
    // The Operation's error names the refusal's closed reason twice: `reasonCode`
    // carries the product catalogue code, while `reason` only carries the subset
    // the public provider enum shares. Read either, so a refusal outside this
    // CLI's admission list still keeps its limit, next step and retry hint.
    const admission = admissionError(
      error?.reasonCode ?? error?.reason,
      toRequestId(operation.requestId),
    )
    if (admission !== undefined) return withRefusalEnvelope(admission, error ?? {})
    // A reason this CLI's admission table does not know is still the server's
    // refusal, not an unexpected response: every refusal field the error carries
    // travels into the details instead of being dropped here.
    return mapApiFailureToOcboxError({
      operation: `operation:${operation.kind}`,
      requestId: operation.requestId,
      responseRequestId: operation.requestId,
      retryAfterSeconds: error?.retryAfterSeconds ?? null,
      serverCode: error?.code,
      serverMessage: error?.message,
      reason: error?.reason,
      reasonCode: error?.reasonCode,
      nextStep: error?.nextStep,
      limitName: error?.limitName,
      limitValue: error?.limitValue,
      status: 422,
    })
  }
  return null
}

/**
 * Durable operation waiter. Polling is stateless by operation ID, so a CLI
 * restart can resume with the same ID, and a checkpoint store lets a restart
 * return a terminal result without any network call. It obeys server retry
 * hints, applies bounded exponential backoff with jitter, enforces a
 * wall-clock deadline, validates the wire shape and operation identity, and
 * maps terminal failures losslessly with request IDs preserved.
 */
export async function waitForHostedOperation(
  api: OcboxApiClient,
  operationId: string,
  options: WaitOperationOptions = {},
): Promise<{
  operation: HostedOperation
  requestId: string | null
  replay: boolean
  fromCheckpoint: boolean
}> {
  const deadlineMs =
    options.deadlineMilliseconds ?? options.maxWaitMilliseconds ?? DEFAULT_DEADLINE_MS
  const policy: RetryPolicy =
    options.policy ??
    (options.pollMilliseconds === undefined
      ? DEFAULT_RETRY_POLICY
      : {
          baseMilliseconds: options.pollMilliseconds,
          jitterRatio: 0.2,
          maxMilliseconds: 10_000,
          multiplier: 2,
        })
  const random = options.random ?? Math.random
  const sleep = options.sleep ?? defaultSleep
  const now = options.now ?? Date.now
  const createId = options.createId
  const checkpoint = (await options.store?.load(operationId)) ?? null
  if (
    checkpoint !== null &&
    checkpoint.operation !== null &&
    checkpoint.state !== null &&
    isTerminalOperationState(checkpoint.state)
  ) {
    const failure = options.returnTerminalFailure ? null : terminalFailureOf(checkpoint.operation)
    if (failure !== null) throw failure
    return {
      fromCheckpoint: true,
      operation: checkpoint.operation,
      replay: false,
      requestId: checkpoint.requestId,
    }
  }
  const deadline = new Deadline(deadlineMs, now)
  let attempt = checkpoint?.attempt ?? 0
  // Carry the latest known Operation forward so a retryable poll failure
  // persists real progress instead of clobbering the checkpoint with the
  // load-time snapshot (which may be null).
  let latestState: HostedOperationState | null = checkpoint?.state ?? null
  let latestProgress = checkpoint?.progress ?? 0
  let latestRequestId: string | null = checkpoint?.requestId ?? null
  let latestOperation: HostedOperation | null = checkpoint?.operation ?? null
  // The current healthy wait for a create; `undefined` until the first poll.
  let healthyWait: number | undefined
  const save = async (): Promise<void> => {
    await options.store?.save({
      attempt,
      operation: latestOperation,
      operationId,
      progress: latestProgress,
      requestId: latestRequestId,
      state: latestState,
    })
  }

  for (;;) {
    throwIfCancelled(options.signal, createId)
    if (deadline.exceeded()) {
      throw new OcboxError({
        code: 'OPERATION_TIMEOUT',
        message: 'The hosted operation did not complete in time',
        requestId: freshRequestId(createId),
        details: { operationId },
      })
    }
    attempt += 1
    let result: Awaited<ReturnType<OcboxApiClient['generated']['getOperation']>>
    try {
      result = await api.generated.getOperation({
        path: { operationId },
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
    } catch (error) {
      if (options.signal?.aborted === true) throw cancelledError(createId)
      if (
        options.healthyPollMilliseconds === undefined ||
        !(error instanceof OcboxError) ||
        !error.retryable
      )
        throw error
      await save()
      await abortableSleep(
        sleep,
        Math.min(
          resolvePollDelayMilliseconds({ attempt, policy, random, retryAfterSeconds: null }),
          deadline.remainingMilliseconds(),
        ),
        options.signal,
        createId,
      )
      continue
    }
    if (result.status < 200 || result.status >= 300) {
      const envelope = envelopeOf(result.body)
      const mapped = mapApiFailureToOcboxError({
        operation: 'getOperation',
        requestId: result.requestId ?? envelope.requestId ?? null,
        responseRequestId: envelope.requestId ?? result.requestId ?? null,
        retryAfterSeconds:
          parseRetryAfterSeconds(result.retryAfter) ??
          envelope.retryAfterSeconds ??
          retryAfterOf(result.body),
        serverCode: envelope.code,
        serverMessage: envelope.message,
        nextStep: envelope.nextStep,
        status: result.status,
      })
      if (pollFailureRetryable(mapped, result.status)) {
        await save()
        const delay = Math.min(
          resolvePollDelayMilliseconds({
            attempt,
            policy,
            random,
            retryAfterSeconds:
              parseRetryAfterSeconds(result.retryAfter) ?? retryAfterOf(result.body),
          }),
          deadline.remainingMilliseconds(),
        )
        if (deadline.remainingMilliseconds() <= 0) {
          throw new OcboxError({
            code: 'OPERATION_TIMEOUT',
            message: 'The hosted operation did not complete in time',
            requestId: toRequestId(result.requestId),
            details: { operationId },
          })
        }
        await abortableSleep(sleep, delay, options.signal, createId)
        continue
      }
      throw mapped
    }
    const parsed = HostedOperationSchema.safeParse(result.body)
    if (!parsed.success || parsed.data.id !== operationId) {
      throw new OcboxError({
        code: 'INTERNAL',
        message: 'The hosted service returned an unexpected Operation representation',
        requestId: freshRequestId(createId),
      })
    }
    const operation = parsed.data as unknown as HostedOperation
    throwIfCancelled(options.signal, createId)
    latestState = operation.state
    latestProgress = operation.progress
    latestRequestId = result.requestId
    latestOperation = operation
    await save()
    if (
      operation.state === 'succeeded' ||
      (options.returnTerminalFailure && isTerminalOperationState(operation.state))
    ) {
      return {
        fromCheckpoint: false,
        operation,
        replay: result.replay,
        requestId: result.requestId,
      }
    }
    const failure = terminalFailureOf(operation)
    if (failure !== null) throw failure
    const remaining = deadline.remainingMilliseconds()
    if (remaining <= 0) {
      throw new OcboxError({
        code: 'OPERATION_TIMEOUT',
        message: 'The hosted operation did not complete in time',
        requestId: toRequestId(operation.requestId),
        details: { operationId },
      })
    }
    // A clean answer keeps the healthy cadence, but the server can still name
    // a hint (`error.retryAfterSeconds`, or a top-level `pollAfterMilliseconds`
    // the Operation may gain) and that always wins over the client's guess.
    const hint = operationPollHint(operation)
    const healthy =
      result.status === 200 &&
      operation.error === null &&
      options.healthyPollMilliseconds !== undefined
    let base: number
    if (healthy) {
      healthyWait = nextHealthyPollWait(healthyWait, options)
      base = healthyWait
    } else {
      base = resolvePollDelayMilliseconds({
        attempt,
        policy,
        random,
        retryAfterSeconds: operation.error?.retryAfterSeconds ?? null,
      })
    }
    const delay = Math.min(hint ?? base, remaining)
    await abortableSleep(sleep, delay, options.signal, createId)
  }
}

/**
 * Requests cancellation. The caller-provided idempotency key is validated once
 * and reused verbatim on every retryable failure, so a retried cancel replays
 * instead of applying twice. The waiter observes the terminal `cancelled`
 * state.
 */
export async function cancelHostedOperation(
  api: OcboxApiClient,
  operationId: string,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<HostedOperation> {
  const key = IdempotencyKeySchema.parse(idempotencyKey)
  const deadline = new Deadline(DEFAULT_DEADLINE_MS)
  let attempt = 0
  for (;;) {
    if (signal?.aborted === true) throw cancelledError(undefined)
    if (deadline.exceeded()) {
      throw new OcboxError({
        code: 'OPERATION_TIMEOUT',
        message: 'The hosted operation cancel did not complete in time',
        requestId: newRequestId(),
        details: { operationId },
      })
    }
    attempt += 1
    const result = await api.generated.cancelOperation({
      path: { operationId },
      idempotencyKey: key,
      ...(signal === undefined ? {} : { signal }),
    })
    if (result.status < 200 || result.status >= 300) {
      const envelope = envelopeOf(result.body)
      const serverCode = normalizedServerCode(envelope.code)
      // A non-cancellable Operation/Execution is a terminal state conflict, not
      // a transient one: fail fast instead of retrying until the deadline.
      if (NON_CANCELLABLE_SERVER_CODES.has(serverCode)) {
        throw new OcboxError({
          code: 'INVALID_STATE',
          message: 'The hosted operation cannot be cancelled in its current state',
          requestId: toRequestId(result.requestId ?? envelope.requestId ?? null),
          providerCode: serverCode,
        })
      }
      const mapped = mapApiFailureToOcboxError({
        operation: 'cancelOperation',
        requestId: result.requestId ?? envelope.requestId ?? null,
        responseRequestId: envelope.requestId ?? result.requestId ?? null,
        retryAfterSeconds:
          parseRetryAfterSeconds(result.retryAfter) ??
          envelope.retryAfterSeconds ??
          retryAfterOf(result.body),
        serverCode: envelope.code,
        serverMessage: envelope.message,
        nextStep: envelope.nextStep,
        status: result.status,
      })
      if (!mapped.retryable) throw mapped
      const remaining = deadline.remainingMilliseconds()
      if (remaining <= 0) {
        throw new OcboxError({
          code: 'OPERATION_TIMEOUT',
          message: 'The hosted operation cancel did not complete in time',
          requestId: toRequestId(result.requestId),
          details: { operationId },
        })
      }
      await sleepWithSignal(
        Math.min(
          resolvePollDelayMilliseconds({
            attempt,
            retryAfterSeconds:
              parseRetryAfterSeconds(result.retryAfter) ?? retryAfterOf(result.body),
          }),
          remaining,
        ),
        signal,
      ).catch((error) => {
        if (signal?.aborted === true) throw cancelledError(undefined)
        if (error instanceof Error && error.name === 'AbortError') throw cancelledError(undefined)
        throw error
      })
      continue
    }
    const parsed = HostedOperationSchema.safeParse(result.body)
    if (!parsed.success || parsed.data.id !== operationId) {
      throw new OcboxError({
        code: 'INTERNAL',
        message: 'The hosted service returned an unexpected Operation representation',
        requestId: newRequestId(),
      })
    }
    return parsed.data as unknown as HostedOperation
  }
}

export function hostedClientOf(api: OcboxApiClient): OpenCloudBoxClient {
  return api.generated
}
