import { once } from 'node:events'
import type { ExecEvent, ExecResult } from '../contracts.js'
import type { ExecutionOutputMode } from './cli-arguments.js'
import type { ExecutionOutcome } from './exit-policy.js'
import type { ExecutionCompletion } from './service.js'

export interface ExecutionWritable {
  write(chunk: string | Uint8Array): unknown
  once?(event: 'drain', listener: () => void): unknown
}

async function write(stream: ExecutionWritable, data: string | Uint8Array): Promise<void> {
  const accepted = stream.write(data)
  if (accepted !== false) return
  if (stream.once === undefined)
    throw new TypeError('Backpressured stream must support drain events')
  await once(stream as NodeJS.WritableStream, 'drain')
}

/** Terminal result summary shared by the final envelope and the JSONL completed event. */
function resultFields(result: ExecResult): Record<string, unknown> {
  return {
    exitCode: result.exitCode,
    signal: result.signal,
    startedAt: result.startedAt,
    completedAt: result.completedAt,
    // The provider retained only a prefix of what the command produced; the
    // streamed bytes are not the whole output.
    truncated: result.truncated,
    ...(result.outputBytes === undefined ? {} : { outputBytes: result.outputBytes }),
    ...(result.outputLimitBytes === undefined ? {} : { outputLimitBytes: result.outputLimitBytes }),
  }
}

/**
 * The ID a JSONL event names. The stream carries the CLI-local execution ID,
 * but the human line and `--json` both name the hosted ID the read and cancel
 * commands accept, so every surface of one run names the same execution: once
 * acceptance has resolved the hosted ID, it replaces the stream's local one.
 */
function eventEnvelope(event: ExecEvent, executionId: string | undefined): object {
  const named = executionId ?? event.executionId
  if (event.type === 'stdout' || event.type === 'stderr') {
    return {
      schemaVersion: 1,
      kind: 'event',
      outcome: null,
      event: event.type,
      executionId: named,
      sequence: event.sequence,
      timestamp: event.timestamp,
      encoding: 'base64',
      data: Buffer.from(event.data).toString('base64'),
    }
  }
  if (event.type === 'completed') {
    const outcome = event.result.timedOut
      ? 'timeout'
      : event.result.cancelled
        ? 'cancelled'
        : 'remote_result'
    return {
      schemaVersion: 1,
      kind: 'event',
      outcome,
      event: event.type,
      executionId: named,
      sequence: event.sequence,
      timestamp: event.timestamp,
      result: resultFields(event.result),
    }
  }
  return {
    schemaVersion: 1,
    kind: 'event',
    outcome: null,
    event: event.type,
    executionId: named,
    sequence: event.sequence,
    timestamp: event.timestamp,
  }
}

/** A human diagnostic that must never enter the command's stdout. */
export async function writeExecutionDiagnostic(
  stream: ExecutionWritable,
  message: string,
): Promise<void> {
  await write(stream, `${message}\n`)
}

function executionAcceptedLine(executionId: string): string {
  return `execution ${executionId} accepted\n`
}

/**
 * The one `execution <id> accepted` line human mode writes, and its own
 * write-once guard. It is announced at acceptance (the provider start
 * returning), not when the `started` event arrives: the event can lag the
 * reply by a whole launch, and a launch that fails or is interrupted before it
 * starts never produces the event at all — the user is then told to run
 * `ocbox cancel <id>` and needs the ID printed for it.
 */
export class AcceptedExecutionAnnouncement {
  #announced = false

  async announce(stderr: ExecutionWritable, executionId: string): Promise<void> {
    if (this.#announced) return
    this.#announced = true
    await write(stderr, executionAcceptedLine(executionId))
  }
}

export interface ExecutionEventSinkOptions {
  /** Reports the execution ID carried by the accepted stream, before output is written. */
  readonly onExecutionId?: ((executionId: string) => void) | undefined
  /**
   * Maps the CLI-local execution ID carried by the stream to the ID the hosted
   * read and cancel commands accept. The mapping is resolved before any command
   * output is written.
   */
  readonly resolveExecutionId?:
    | ((localExecutionId: string) => Promise<string | undefined>)
    | undefined
  /**
   * The runner's own announcement guard, shared with its acceptance-time call
   * so the line is written once no matter which happens first: the start
   * returning, or the `started` event.
   */
  readonly accepted?: AcceptedExecutionAnnouncement | undefined
  /**
   * The hosted execution ID once acceptance resolved it. JSONL events carry
   * the stream's CLI-local ID; this replaces it so the event stream names the
   * same execution as the human line and the `--json` envelope.
   */
  readonly executionId?: (() => string | undefined) | undefined
}

/** Writes command output directly; it is never sent through logs or the general redactor. */
export function createExecutionEventSink(
  mode: ExecutionOutputMode,
  stdout: ExecutionWritable,
  stderr: ExecutionWritable,
  options: ExecutionEventSinkOptions = {},
): (event: ExecEvent) => Promise<void> {
  let acceptedExecutionId: string | undefined
  const announcement = options.accepted ?? new AcceptedExecutionAnnouncement()
  async function accept(event: ExecEvent): Promise<string | undefined> {
    if (event.type !== 'started') return acceptedExecutionId
    if (acceptedExecutionId === undefined) {
      const resolved = await options.resolveExecutionId?.(event.executionId)
      acceptedExecutionId = resolved ?? event.executionId
      options.onExecutionId?.(acceptedExecutionId)
    }
    return acceptedExecutionId
  }
  if (mode === 'human') {
    return async (event) => {
      if (event.type === 'started') {
        const executionId = await accept(event)
        if (executionId !== undefined) await announcement.announce(stderr, executionId)
        return
      }
      if (event.type === 'stdout') await write(stdout, event.data)
      if (event.type === 'stderr') await write(stderr, event.data)
    }
  }
  if (mode === 'json') {
    return async (event) => {
      await accept(event)
    }
  }
  return async (event) => {
    await accept(event)
    await write(stdout, `${JSON.stringify(eventEnvelope(event, options.executionId?.()))}\n`)
  }
}

/** Shared result envelope; typed pre-start detail keeps structured output actionable. */
function resultEnvelope(outcome: ExecutionOutcome): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'result',
    outcome: outcome.kind,
    ...('detail' in outcome ? { error: outcome.detail } : {}),
  }
}

export interface ExecutionCompletionContext {
  readonly executionId?: string | undefined
}

/** Emits the bounded final envelope for JSON, or a safe terminal diagnostic for human mode. */
export async function writeExecutionCompletion(
  mode: ExecutionOutputMode,
  completion: ExecutionCompletion,
  stdout: ExecutionWritable,
  stderr: ExecutionWritable,
  context: ExecutionCompletionContext = {},
): Promise<void> {
  if (mode === 'jsonl') {
    if (completion.outcome.kind === 'infrastructure_error' || completion.output === null) {
      await write(stdout, `${JSON.stringify(resultEnvelope(completion.outcome))}\n`)
    }
    return
  }
  if (mode === 'human') {
    if (completion.outcome.kind === 'timeout') await write(stderr, 'Execution timed out\n')
    if (completion.outcome.kind === 'cancelled') await write(stderr, 'Execution cancelled\n')
    if (
      completion.outcome.kind === 'infrastructure_error' ||
      completion.outcome.kind === 'user_error' ||
      completion.outcome.kind === 'auth_error'
    ) {
      const detail = completion.outcome.detail
      const message = detail?.message ?? 'Execution infrastructure failed'
      await write(stderr, `${message}\n`)
      if (detail?.nextStep !== undefined && !message.includes(detail.nextStep)) {
        await write(stderr, `Next: ${detail.nextStep}\n`)
      }
    }
    if (completion.output?.result.truncated === true) {
      // Human mode already streamed the bytes; this is the only place a user
      // can learn the box kept a prefix and the rest was dropped.
      const command =
        context.executionId === undefined
          ? 'ocbox logs <execution-id>'
          : `ocbox logs ${context.executionId}`
      await write(
        stderr,
        `Execution output was truncated by the box; run \`${command}\` to read the stored result.\n`,
      )
    }
    return
  }
  const envelope =
    completion.output === null
      ? resultEnvelope(completion.outcome)
      : {
          schemaVersion: 1,
          kind: 'result',
          outcome: completion.outcome.kind,
          result: resultFields(completion.output.result),
          stdout: completion.output.stdout,
          stderr: completion.output.stderr,
        }
  await write(
    stdout,
    `${JSON.stringify(
      context.executionId === undefined
        ? envelope
        : { ...envelope, executionId: context.executionId },
    )}\n`,
  )
}
