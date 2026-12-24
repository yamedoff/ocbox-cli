import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { OcboxApiClient } from '../../api/client/client.js'
import { envelopeOf, mapApiFailureToOcboxError, toRequestId } from '../../api/client/errors.js'
import type {
  ExecutionEvent as HostedEvent,
  ExecutionResult as HostedResult,
} from '../../api/generated/client.js'
import { newRequestId } from '../../auth/errors.js'
import type { ExecEvent, ExecResult, Execution } from '../../domain/execution.js'
import { type ExecutionId, ExecutionIdSchema } from '../../domain/ids.js'
import { type UtcTimestamp, UtcTimestampSchema } from '../../domain/timestamps.js'
import { OcboxError } from '../../errors/index.js'
import {
  DEFAULT_RETRY_POLICY,
  Deadline,
  type RetryPolicy,
  resolvePollDelayMilliseconds,
} from './retry.js'
import {
  type HostedExecutionEvent,
  HostedExecutionEventPageSchema,
  HostedExecutionResultSchema,
  HostedExecutionSchema,
  isTerminalExecutionState,
} from './wire.js'

export interface CollectedExecution {
  readonly executionId: string
  readonly events: readonly HostedEvent[]
  readonly result: HostedResult
}

export interface HostedExecutionCheckpoint {
  readonly executionId: string
  readonly cursor: string | null
  readonly lastSequence: number
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new OcboxError({
      code: 'OPERATION_CANCELLED',
      message: 'The hosted execution wait was cancelled',
      requestId: newRequestId(),
    })
  }
}

/** The default wait; the module's `delay` binding is read at call time, signals included. */
const defaultSleep = async (
  milliseconds: number,
  signal?: AbortSignal | undefined,
): Promise<void> => {
  await delay(milliseconds, undefined, { signal })
}

/**
 * The healthy-poll cadence for an execution whose event pages are empty: the
 * first wait after a page that carried new output is this value, each further
 * empty page grows it by `EXECUTION_POLL_GROWTH`, and the ceiling bounds the
 * idle wait. The server commits a command's end and its terminal event in one
 * write, so a page that carries the end ends the wait without a state read;
 * the read of the execution resource is kept only as a periodic probe for a
 * journal that is present but empty, where the terminal event never appears on
 * a page (see `stateProbeEveryEventPages`).
 */
export const DEFAULT_EXECUTION_POLL_MILLISECONDS = 125
export const DEFAULT_EXECUTION_POLL_MAX_MILLISECONDS = 500
/** The factor each empty page multiplies the previous wait by, before the cap. */
export const EXECUTION_POLL_GROWTH = 1.6
/** Event pages between execution-resource probes; see `stateProbeEveryEventPages`. */
export const DEFAULT_EXECUTION_STATE_PROBE_EVERY_PAGES = 8

/**
 * The next empty-page wait. `current` is the wait that preceded the page
 * being handled, and `undefined` right after a page that carried output (or
 * before the first page), so live output keeps the base cadence.
 */
export function nextExecutionPollMilliseconds(
  current: number | undefined,
  base: number = DEFAULT_EXECUTION_POLL_MILLISECONDS,
  maximum: number = DEFAULT_EXECUTION_POLL_MAX_MILLISECONDS,
): number {
  const floor = Math.min(base, maximum)
  if (current === undefined) return floor
  return Math.min(Math.round(current * EXECUTION_POLL_GROWTH), maximum)
}

export interface PollExecutionOptions {
  readonly deadlineMilliseconds?: number | undefined
  readonly maxWaitMilliseconds?: number | undefined
  /** The first wait after output arrived; the base of the growing cadence. */
  readonly pollMilliseconds?: number | undefined
  readonly pollIntervalMilliseconds?: number | undefined
  /** Ceiling for the idle wait; defaults to `DEFAULT_EXECUTION_POLL_MAX_MILLISECONDS`. */
  readonly pollMaxMilliseconds?: number | undefined
  /**
   * Event pages between execution-resource reads, counted whether or not a
   * page carried output and whether or not a continuation cursor remains.
   * Every way the server ends a run writes a terminal event in the same store
   * write as the state, and a page that carries that event ends the wait at
   * once, so the probe only covers a journal that is present but empty: a
   * pruned journal 404s the events route and fails immediately, while an
   * empty one never shows the terminal event and needs the state read to be
   * seen. Counting pages rather than empty pages keeps a chatty command
   * probing once per fixed number of pages instead of once per page, and
   * probing while a cursor remains bounds how long a lost terminal event can
   * wait behind a backlog; either way it is one read per `stateProbeEvery`
   * pages, never one per page.
   */
  readonly stateProbeEveryEventPages?: number | undefined
  readonly signal?: AbortSignal | undefined
  readonly sleep?: ((milliseconds: number) => Promise<void>) | undefined
  readonly now?: (() => number) | undefined
  readonly policy?: RetryPolicy | undefined
  readonly random?: (() => number) | undefined
  readonly eventPageLimit?: number | undefined
  readonly maxStreamFailures?: number | undefined
  readonly checkpoint?: HostedExecutionCheckpoint | undefined
  readonly onCheckpoint?: ((checkpoint: HostedExecutionCheckpoint) => void) | undefined
  readonly onProgress?: ((event: HostedExecutionEvent) => void) | undefined
  readonly onEvent?: ((event: HostedExecutionEvent) => void) | undefined
}

/**
 * A stale cursor is a normal reconnect outcome for a restarted CLI: the server
 * no longer recognizes a previously issued cursor. It must reset the cursor to
 * the start and let the `lastSequence` dedup drop already-seen output instead
 * of failing the wait.
 */
function isInvalidCursorError(error: unknown): boolean {
  return error instanceof OcboxError && error.providerCode === 'INVALID_CURSOR'
}

function retryAfterOf(body: unknown): number | null {
  if (body === null || typeof body !== 'object') return null
  const error = (body as { error?: unknown }).error
  if (error === null || typeof error !== 'object') return null
  const value = (error as { retryAfterSeconds?: unknown }).retryAfterSeconds
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

function retryAfterOfError(error: unknown): number | null {
  if (!(error instanceof OcboxError)) return null
  // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
  const value = error.details?.['retryAfterSeconds']
  return typeof value === 'number' ? value : null
}

/** A command result's output as the events that would have carried it. */
function* outputEvents(
  result: { readonly stdout: string; readonly stderr: string },
  at: string,
  firstSequence: number,
): Generator<HostedExecutionEvent> {
  let sequence = firstSequence
  for (const kind of ['stdout', 'stderr'] as const) {
    const text = result[kind]
    for (let offset = 0; offset < text.length; ) {
      // Event messages are capped at 8 KiB of UTF-16 units; never split a
      // surrogate pair across two events.
      let end = Math.min(offset + 8_192, text.length)
      const last = text.charCodeAt(end - 1)
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1
      yield { at, kind, message: text.slice(offset, end), sequence, stream: kind }
      sequence += 1
      offset = end
    }
  }
}

/**
 * The finished command a waiting start already answered with (OCB-S32), or null when its events
 * have to be read. The result keeps each stream whole but not their order, so a command that wrote
 * to both is read from its events, and so is one whose output was cut or is not plain UTF-8.
 */
export function collectStartedResult(body: unknown): CollectedExecution | null {
  const parsed = StartedResultSchema.safeParse(body)
  if (!parsed.success) return null
  const { id, state, updatedAt, result } = parsed.data
  if (
    (state !== 'completed' && state !== 'failed') ||
    result.kind !== 'command' ||
    result.truncated ||
    result.encoding.stdout !== 'utf-8' ||
    result.encoding.stderr !== 'utf-8' ||
    (result.stdout !== '' && result.stderr !== '')
  )
    return null
  return {
    executionId: id,
    events: [...outputEvents(result, updatedAt, 0)] as unknown as readonly HostedEvent[],
    result: result as unknown as HostedResult,
  }
}

const StartedResultSchema = z.object({
  id: z.string().min(1),
  state: z.string(),
  updatedAt: z.string().min(1),
  result: HostedExecutionResultSchema,
})

/**
 * Polls execution events with cursor resume. Duplicate server sequences are
 * dropped so a resumed cursor never replays output; progress events are
 * reported through `onProgress` instead of the output stream. A dropped event
 * stream falls back to polling execution state and result after bounded
 * failures. Cancellation is explicit and never conflated with a nonzero
 * command exit.
 */
export async function collectExecutionEvents(
  api: OcboxApiClient,
  executionId: string,
  options: PollExecutionOptions = {},
): Promise<CollectedExecution> {
  const deadlineMs = options.deadlineMilliseconds ?? options.maxWaitMilliseconds ?? 5 * 60_000
  const pollBaseMs =
    options.pollMilliseconds ??
    options.pollIntervalMilliseconds ??
    DEFAULT_EXECUTION_POLL_MILLISECONDS
  const pollMaxMs = options.pollMaxMilliseconds ?? DEFAULT_EXECUTION_POLL_MAX_MILLISECONDS
  const stateProbeEvery = Math.max(
    1,
    options.stateProbeEveryEventPages ?? DEFAULT_EXECUTION_STATE_PROBE_EVERY_PAGES,
  )
  const eventLimit = options.eventPageLimit ?? 100
  const maxFailures = options.maxStreamFailures ?? 3
  const policy = options.policy ?? DEFAULT_RETRY_POLICY
  const random = options.random ?? Math.random
  const sleep = options.sleep ?? defaultSleep
  const now = options.now ?? Date.now
  const deadline = new Deadline(deadlineMs, now)
  let cursor: string | null = options.checkpoint?.cursor ?? null
  let lastSequence = options.checkpoint?.lastSequence ?? -1
  const seen: HostedEvent[] = []
  let sawCancelled = false
  let failures = 0
  let attempt = 0
  /**
   * The wait that preceded the page last handled, `undefined` once a page
   * carried new output (the growing cadence), and the count of event pages
   * since the last execution-resource read (the probe clock, which output
   * does not reset).
   */
  let pollWaitMs: number | undefined
  let pagesSinceStateRead = 0

  const pause = async (milliseconds: number): Promise<void> => {
    try {
      // The default sleep already honours the signal; a caller-supplied one
      // replaces it entirely, so a fake clock controls each wait and its
      // length and the abort check below still runs after every wait.
      if (sleep === defaultSleep) {
        await defaultSleep(milliseconds, options.signal)
      } else {
        await sleep(milliseconds)
      }
    } catch (error) {
      if (options.signal?.aborted === true) throwIfCancelled(options.signal)
      if (error instanceof Error && error.name === 'AbortError') throwIfCancelled(options.signal)
      throw error
    }
    throwIfCancelled(options.signal)
  }

  const readExecution = async (): Promise<{ state: string; requestId: string | null }> => {
    for (;;) {
      throwIfCancelled(options.signal)
      if (deadline.exceeded()) {
        throw new OcboxError({
          code: 'OPERATION_TIMEOUT',
          message: 'The hosted execution did not complete in time',
          requestId: newRequestId(),
        })
      }
      attempt += 1
      const execution = await api.generated.getExecution({
        path: { executionId },
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      if (execution.status >= 200 && execution.status < 300) {
        const parsed = HostedExecutionSchema.safeParse(execution.body)
        if (!parsed.success) {
          throw new OcboxError({
            code: 'INTERNAL',
            message: 'The hosted service returned an unexpected Execution representation',
            requestId: newRequestId(),
          })
        }
        return { requestId: execution.requestId, state: parsed.data.state }
      }
      const envelope = envelopeOf(execution.body)
      const mapped = mapApiFailureToOcboxError({
        notFoundCode: 'SANDBOX_NOT_FOUND',
        operation: 'getExecution',
        requestId: execution.requestId ?? envelope.requestId ?? null,
        responseRequestId: envelope.requestId ?? execution.requestId ?? null,
        retryAfterSeconds: envelope.retryAfterSeconds ?? retryAfterOf(execution.body),
        serverCode: envelope.code,
        serverMessage: envelope.message,
        nextStep: envelope.nextStep,
        status: execution.status,
      })
      if (!mapped.retryable) throw mapped
      const remaining = deadline.remainingMilliseconds()
      if (remaining <= 0) {
        throw new OcboxError({
          code: 'OPERATION_TIMEOUT',
          message: 'The hosted execution did not complete in time',
          requestId: toRequestId(execution.requestId),
        })
      }
      await pause(
        Math.min(
          resolvePollDelayMilliseconds({
            attempt,
            policy,
            random,
            retryAfterSeconds: retryAfterOf(execution.body),
          }),
          remaining,
        ),
      )
    }
  }

  const readResult = async (): Promise<HostedResult> => {
    for (;;) {
      throwIfCancelled(options.signal)
      if (deadline.exceeded()) {
        throw new OcboxError({
          code: 'OPERATION_TIMEOUT',
          message: 'The hosted execution did not complete in time',
          requestId: newRequestId(),
        })
      }
      attempt += 1
      const finalResult = await api.generated.getExecutionResult({
        path: { executionId },
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      if (finalResult.status >= 200 && finalResult.status < 300) {
        const parsed = HostedExecutionResultSchema.safeParse(finalResult.body)
        if (!parsed.success) {
          throw new OcboxError({
            code: 'INTERNAL',
            message: 'The hosted service returned an unexpected Execution result representation',
            requestId: newRequestId(),
          })
        }
        return parsed.data as unknown as HostedResult
      }
      const envelope = envelopeOf(finalResult.body)
      const mapped = mapApiFailureToOcboxError({
        notFoundCode: 'SANDBOX_NOT_FOUND',
        operation: 'getExecutionResult',
        requestId: finalResult.requestId ?? envelope.requestId ?? null,
        responseRequestId: envelope.requestId ?? finalResult.requestId ?? null,
        retryAfterSeconds: envelope.retryAfterSeconds ?? retryAfterOf(finalResult.body),
        serverCode: envelope.code,
        serverMessage: envelope.message,
        nextStep: envelope.nextStep,
        status: finalResult.status,
      })
      if (!mapped.retryable) throw mapped
      const remaining = deadline.remainingMilliseconds()
      if (remaining <= 0) {
        throw new OcboxError({
          code: 'OPERATION_TIMEOUT',
          message: 'The hosted execution did not complete in time',
          requestId: toRequestId(finalResult.requestId),
        })
      }
      await pause(
        Math.min(
          resolvePollDelayMilliseconds({
            attempt,
            policy,
            random,
            retryAfterSeconds: retryAfterOf(finalResult.body),
          }),
          remaining,
        ),
      )
    }
  }

  const fetchEventPage = async (): Promise<{
    data: readonly HostedExecutionEvent[]
    nextCursor: string | null
  }> => {
    const result = await api.generated.listExecutionEvents({
      path: { executionId },
      query: { limit: eventLimit, ...(cursor === null ? {} : { cursor }) },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    if (result.status < 200 || result.status >= 300) {
      const envelope = envelopeOf(result.body)
      throw mapApiFailureToOcboxError({
        notFoundCode: 'SANDBOX_NOT_FOUND',
        operation: 'listExecutionEvents',
        requestId: result.requestId ?? envelope.requestId ?? null,
        responseRequestId: envelope.requestId ?? result.requestId ?? null,
        retryAfterSeconds: envelope.retryAfterSeconds ?? retryAfterOf(result.body),
        serverCode: envelope.code,
        serverMessage: envelope.message,
        nextStep: envelope.nextStep,
        status: result.status,
      })
    }
    const parsed = HostedExecutionEventPageSchema.safeParse(result.body)
    if (!parsed.success) {
      throw new OcboxError({
        code: 'INTERNAL',
        message: 'The hosted service returned an unexpected Execution event page representation',
        requestId: newRequestId(),
      })
    }
    return parsed.data
  }

  const ingestPage = (page: {
    data: readonly HostedExecutionEvent[]
    nextCursor: string | null
  }): { sawTerminal: boolean; sawOutput: boolean } => {
    failures = 0
    let sawTerminal = false
    let sawOutput = false
    const ordered = [...page.data].sort((a, b) => a.sequence - b.sequence)
    for (const event of ordered) {
      if (event.sequence <= lastSequence) continue
      lastSequence = event.sequence
      if (event.kind === 'progress') {
        options.onProgress?.(event)
        continue
      }
      seen.push(event as unknown as HostedEvent)
      options.onEvent?.(event)
      if (event.kind === 'cancelled') sawCancelled = true
      if (event.kind !== 'started' && event.kind !== 'stdout' && event.kind !== 'stderr') {
        sawTerminal = true
      } else {
        sawOutput = true
      }
    }
    cursor = page.nextCursor
    // The probe clock counts every event page, output or not, so a chatty
    // command probes once per fixed number of pages instead of once per page.
    pagesSinceStateRead += 1
    // A page that carried new output restarts the cadence at the base, so the
    // next page is asked for almost at once and output stays live; a page
    // with nothing new keeps the wait growing.
    if (sawOutput || sawTerminal) pollWaitMs = undefined
    options.onCheckpoint?.({ cursor, executionId, lastSequence })
    return { sawTerminal, sawOutput }
  }

  /**
   * Drains any events the live stream never delivered before honoring the
   * terminal result. Best-effort by design: a still-broken stream must not
   * block completion, but a single transient failure must not silently drop
   * the tail.
   */
  const drainRemainingEvents = async (): Promise<void> => {
    for (;;) {
      throwIfCancelled(options.signal)
      if (deadline.exceeded()) return
      let page: { data: readonly HostedExecutionEvent[]; nextCursor: string | null }
      try {
        page = await fetchEventPage()
      } catch (error) {
        if (options.signal?.aborted === true) throwIfCancelled(options.signal)
        if (isInvalidCursorError(error) && cursor !== null) {
          cursor = null
          continue
        }
        return
      }
      const { sawTerminal } = ingestPage(page)
      if (sawTerminal || page.nextCursor === null) return
    }
  }

  /**
   * Builds the collected execution once the terminal state is known. When the
   * event stream delivered no output at all but the command result carries
   * stdout or stderr, that output is replayed as events: the result buffers
   * are the server's own copy of the same bytes, so a command never exits 0
   * with its output silently dropped. Partial streams are left alone because
   * the result cannot say which bytes were already shown.
   */
  const finish = async (cancelled: boolean): Promise<CollectedExecution> => {
    if (cancelled) {
      return { events: seen, executionId, result: { kind: 'cancelled' } as unknown as HostedResult }
    }
    const result = await readResult()
    const streamedOutput = seen.some((event) => event.kind === 'stdout' || event.kind === 'stderr')
    if (!streamedOutput && result.kind === 'command') {
      const at = seen[seen.length - 1]?.at ?? new Date(now()).toISOString()
      for (const event of outputEvents(result, at, lastSequence + 1)) {
        lastSequence = event.sequence
        seen.push(event as unknown as HostedEvent)
        options.onEvent?.(event)
      }
    }
    return { events: seen, executionId, result }
  }

  const pollFallback = async (): Promise<CollectedExecution> => {
    // The stream is unusable, so each turn is one state read; the wait between
    // reads grows from the same base as the healthy cadence instead of staying
    // fixed. A run ending produces a terminal event the drain can still read,
    // but this path must finish even when it cannot.
    let fallbackWaitMs: number | undefined
    for (;;) {
      throwIfCancelled(options.signal)
      if (deadline.exceeded()) {
        throw new OcboxError({
          code: 'OPERATION_TIMEOUT',
          message: 'The hosted execution did not complete in time',
          requestId: newRequestId(),
        })
      }
      const current = await readExecution()
      if (
        current.state === 'completed' ||
        current.state === 'cancelled' ||
        current.state === 'failed'
      ) {
        await drainRemainingEvents()
        return await finish(sawCancelled || current.state === 'cancelled')
      }
      const wait = nextExecutionPollMilliseconds(fallbackWaitMs, pollBaseMs, pollMaxMs)
      fallbackWaitMs = wait
      // Never sleep past the deadline: the next turn's check then fires within
      // one request, not one capped wait after the deadline passed.
      await pause(Math.min(wait, deadline.remainingMilliseconds()))
    }
  }

  for (;;) {
    throwIfCancelled(options.signal)
    if (deadline.exceeded()) {
      throw new OcboxError({
        code: 'OPERATION_TIMEOUT',
        message: 'The hosted execution did not complete in time',
        requestId: newRequestId(),
      })
    }
    let page: { data: readonly HostedExecutionEvent[]; nextCursor: string | null }
    try {
      page = await fetchEventPage()
    } catch (error) {
      if (options.signal?.aborted === true) throwIfCancelled(options.signal)
      if (isInvalidCursorError(error) && cursor !== null) {
        cursor = null
        continue
      }
      if (error instanceof OcboxError && !error.retryable) throw error
      failures += 1
      attempt += 1
      if (failures > maxFailures) {
        return await pollFallback()
      }
      const remaining = deadline.remainingMilliseconds()
      if (remaining <= 0) {
        throw new OcboxError({
          code: 'OPERATION_TIMEOUT',
          message: 'The hosted execution did not complete in time',
          requestId: newRequestId(),
        })
      }
      await pause(
        Math.min(
          resolvePollDelayMilliseconds({
            attempt,
            policy,
            random,
            retryAfterSeconds: retryAfterOfError(error),
          }),
          remaining,
        ),
      )
      continue
    }
    const { sawTerminal } = ingestPage(page)
    if (sawTerminal) return await finish(sawCancelled)
    // The server commits a command's end and its terminal event in one
    // write, so output written after this page was read is already visible
    // on the next page: an empty page is not proof that the run continues.
    // The execution read is the one answer that separates the two, but it
    // costs a request on every poll; it is asked once every `stateProbeEvery`
    // event pages, output or not, which detects an ending whose event page
    // never carried its terminal event (a journal that is present but empty)
    // without charging every poll. The probe runs whether or not a
    // continuation cursor remains: a backlog of stored events pages through
    // cursors, and probing only on the last page would stretch the gap to the
    // whole backlog instead of the fixed page count. It costs one state read
    // per `stateProbeEvery` pages while a backlog drains, not one per page. A
    // pruned journal 404s the events route and fails at once, so it never
    // reaches this probe.
    if (pagesSinceStateRead >= stateProbeEvery) {
      const current = await readExecution()
      // Reset only after the read succeeded; a read that failed must not
      // restart the clock without an answer.
      pagesSinceStateRead = 0
      if (
        isTerminalExecutionState(
          current.state as 'completed' | 'cancelled' | 'failed' | 'pending' | 'running',
        )
      ) {
        // Output the terminal write already holds is drained before the
        // result, or a fast command whose output landed between the page and
        // the state read prints nothing.
        await drainRemainingEvents()
        return await finish(sawCancelled || current.state === 'cancelled')
      }
      if (deadline.exceeded()) {
        throw new OcboxError({
          code: 'OPERATION_TIMEOUT',
          message: 'The hosted execution did not complete in time',
          requestId: toRequestId(current.requestId),
        })
      }
    }
    if (page.nextCursor === null) {
      const wait = nextExecutionPollMilliseconds(pollWaitMs, pollBaseMs, pollMaxMs)
      pollWaitMs = wait
      // The deadline is checked at the top of every turn, and this wait never
      // carries past it, so a timeout is reported at the deadline itself even
      // when no probe turn is due.
      await pause(Math.min(wait, deadline.remainingMilliseconds()))
    }
  }
}

/**
 * Maps the hosted result to `ExecResult` without treating nonzero exits as
 * transport errors. The event stream is authoritative for output, so the
 * terminal result carries empty buffers to prevent duplicate or unbounded
 * output in a second payload, matching the local execution contract. The
 * hosted output counters travel too: the server may retain only a prefix of a
 * flood, and a result whose stream ended is not necessarily a complete one.
 */
export function toExecResult(
  result: HostedResult,
  timing: { startedAt: string; completedAt: string },
): ExecResult {
  const startedAt = UtcTimestampSchema.parse(timing.startedAt)
  const rawCompleted = UtcTimestampSchema.parse(timing.completedAt)
  const completedAt = rawCompleted < startedAt ? startedAt : rawCompleted
  const output = hostedOutputOf(result)
  if (result.kind === 'cancelled') {
    return {
      cancelled: true,
      completedAt,
      exitCode: 130,
      ...output,
      signal: null,
      startedAt,
      stderr: new Uint8Array(),
      stdout: new Uint8Array(),
      timedOut: false,
    }
  }
  if (result.kind === 'infrastructure') {
    throw new OcboxError({
      code: 'PROVIDER_UNAVAILABLE',
      message: 'The hosted execution infrastructure failed',
      providerCode: result.error.code.slice(0, 128),
      requestId: newRequestId(),
    })
  }
  if (!Number.isInteger(result.exitCode) || result.exitCode < 0 || result.exitCode > 255) {
    throw new OcboxError({
      code: 'INTERNAL',
      message: 'The hosted service returned an out-of-range execution exit code',
      requestId: newRequestId(),
    })
  }
  return {
    cancelled: false,
    completedAt,
    exitCode: result.exitCode,
    ...output,
    signal: null,
    startedAt,
    stderr: new Uint8Array(),
    stdout: new Uint8Array(),
    timedOut: false,
  }
}

/**
 * The hosted output counters, carried onto `ExecResult`. A command or
 * cancelled result carries them after wire validation; an infrastructure
 * failure has none. A result without a truncation flag is treated as
 * complete, matching providers that never truncate.
 */
function hostedOutputOf(
  result: HostedResult,
): Pick<ExecResult, 'truncated' | 'outputBytes' | 'outputLimitBytes'> {
  const shaped = result as {
    truncated?: unknown
    outputBytes?: unknown
    outputLimitBytes?: unknown
  }
  return {
    truncated: shaped.truncated === true,
    ...(typeof shaped.outputBytes === 'number' ? { outputBytes: shaped.outputBytes } : {}),
    ...(typeof shaped.outputLimitBytes === 'number'
      ? { outputLimitBytes: shaped.outputLimitBytes }
      : {}),
  }
}

/**
 * Incrementally renumbers hosted events into dense, strictly increasing
 * `ExecEvent`s. This is the streaming counterpart to `toExecEvents`: progress
 * and terminal events yield nothing, a `started` event is synthesized on
 * demand when the server omits one, and timestamps stay monotonic.
 */
export class ExecEventRenumberer {
  readonly #executionId: ExecutionId
  readonly #startedAt: UtcTimestamp
  readonly #encoder = new TextEncoder()
  #sequence = 0
  #lastTimestamp: UtcTimestamp
  #sawStarted = false

  constructor(executionId: ExecutionId, startedAt: string) {
    this.#executionId = ExecutionIdSchema.parse(executionId)
    this.#startedAt = UtcTimestampSchema.parse(startedAt)
    this.#lastTimestamp = this.#startedAt
  }

  get sequence(): number {
    return this.#sequence
  }

  push(event: HostedExecutionEvent): readonly ExecEvent[] {
    if (event.kind === 'started') {
      this.#sawStarted = true
      return [this.#startedEvent(this.#monotonic(event.at))]
    }
    if (event.kind !== 'stdout' && event.kind !== 'stderr') return []
    const out: ExecEvent[] = []
    if (!this.#sawStarted) {
      this.#sawStarted = true
      out.push(this.#startedEvent(this.#startedAt))
    }
    out.push({
      data: this.#encoder.encode(event.message),
      executionId: this.#executionId,
      sequence: this.#sequence++,
      timestamp: this.#monotonic(event.at),
      type: event.kind,
    })
    return out
  }

  finish(): readonly ExecEvent[] {
    if (this.#sawStarted) return []
    this.#sawStarted = true
    return [this.#startedEvent(this.#startedAt)]
  }

  #startedEvent(timestamp: UtcTimestamp): ExecEvent {
    return {
      executionId: this.#executionId,
      sequence: this.#sequence++,
      timestamp,
      type: 'started',
    }
  }

  #monotonic(at: string): UtcTimestamp {
    const raw = UtcTimestampSchema.parse(at)
    const timestamp = (raw < this.#lastTimestamp ? this.#lastTimestamp : raw) as UtcTimestamp
    this.#lastTimestamp = timestamp
    return timestamp
  }
}

/**
 * Converts hosted events to domain `ExecEvent`s in dense sequence order.
 * Server sequences may skip (for example progress events); the CLI output
 * capture contract requires dense strictly increasing sequences starting at
 * zero with monotonic timestamps, so events are renumbered here.
 */
export function toExecEvents(
  executionId: ExecutionId,
  events: readonly HostedEvent[],
  timing: { startedAt: string },
): ExecEvent[] {
  const id = ExecutionIdSchema.parse(executionId)
  const startedAt = UtcTimestampSchema.parse(timing.startedAt)
  const ordered = [...events].sort((a, b) => a.sequence - b.sequence)
  const out: ExecEvent[] = []
  let sequence = 0
  let lastTimestamp: string = ''
  let sawStarted = false
  for (const event of ordered) {
    const raw = UtcTimestampSchema.parse(event.at)
    const timestamp = (raw < lastTimestamp ? lastTimestamp : raw) as typeof raw
    lastTimestamp = timestamp
    if (event.kind === 'started') {
      sawStarted = true
      out.push({ executionId: id, sequence, timestamp, type: 'started' })
      sequence += 1
    } else if (event.kind === 'stdout') {
      out.push({
        data: new TextEncoder().encode(event.message),
        executionId: id,
        sequence,
        timestamp,
        type: 'stdout',
      })
      sequence += 1
    } else if (event.kind === 'stderr') {
      out.push({
        data: new TextEncoder().encode(event.message),
        executionId: id,
        sequence,
        timestamp,
        type: 'stderr',
      })
      sequence += 1
    }
  }
  if (!sawStarted) {
    const synthesized: ExecEvent[] = [
      { executionId: id, sequence: 0, timestamp: startedAt, type: 'started' },
    ]
    for (const event of out) {
      const shiftedTimestamp = (
        event.timestamp < startedAt ? startedAt : event.timestamp
      ) as typeof startedAt
      synthesized.push({
        ...event,
        sequence: event.sequence + 1,
        timestamp: shiftedTimestamp,
      } as ExecEvent)
    }
    return synthesized
  }
  return out
}

export type { Execution }
