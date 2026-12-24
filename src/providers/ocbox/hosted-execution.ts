import type { Sandbox } from '../../domain/entities.js'
import type {
  ExecEvent,
  ExecHandle,
  ExecRequest,
  ExecResult,
  Execution,
} from '../../domain/execution.js'
import {
  type ExecutionId,
  ExecutionIdSchema,
  RequestIdSchema,
  SandboxIdSchema,
  SessionIdSchema,
} from '../../domain/ids.js'
import { type Operation, type OperationContext, OperationSchema } from '../../domain/operation.js'
import { UtcTimestampSchema } from '../../domain/timestamps.js'
import { OcboxError } from '../../errors/index.js'
import {
  type CancellationResult,
  executionError,
  waitForCancellation,
} from '../../lifecycle/cancellation.js'
import { shellJoinArgv } from '../../platform/shell-quote.js'
import type { CancelExecutionRequest } from '../contract/provider.js'
import {
  type CollectedExecution,
  collectExecutionEvents,
  collectStartedResult,
  ExecEventRenumberer,
  toExecResult,
} from './executions.js'
import type { HostedSessions } from './hosted-sessions.js'
import { HOSTED_CAPABILITIES } from './hosted-specification.js'
import { resolvePrimaryBinding } from './mapping.js'
import {
  type HostedExecutionEvent,
  HostedExecutionSchema,
  isTerminalExecutionState,
} from './wire.js'

const ADAPTER_OWNED_ENVIRONMENT = new Set([
  'OCBOX_AGENT_ADAPTER',
  'OCBOX_AGENT_ROUTED',
  'OCBOX_CODEX_ADAPTER',
  'OCBOX_CODEX_ADAPTER_ACTIVE',
  'OCBOX_CODEX_SESSION_ID',
])

const DEFAULT_EXECUTION_WAIT_MILLISECONDS = 5 * 60_000
const EXECUTION_DEADLINE_GRACE_MILLISECONDS = 30_000

/** Bounds event collection by the caller timeout, with propagation grace. */
export function executionWaitDeadlineMilliseconds(
  requestedTimeoutMilliseconds: number | null,
  advertisedMaximumMilliseconds: number | null,
): number {
  const base =
    requestedTimeoutMilliseconds ??
    advertisedMaximumMilliseconds ??
    DEFAULT_EXECUTION_WAIT_MILLISECONDS
  return base + EXECUTION_DEADLINE_GRACE_MILLISECONDS
}

function commandString(request: ExecRequest): string {
  if (request.command.mode === 'shell') return request.command.shell
  return shellJoinArgv(request.command.argv)
}

/**
 * How long a start waits for the command's end before it asks for the running command instead.
 * Most commands end sooner and are then one request; a longer one shows its output from here on.
 */
export const START_PATIENCE_MILLISECONDS = 2_000

/**
 * Starts a command and waits for its end; when that takes long, repeats the start under the same
 * key without the wait. The key makes it the same command, so the repeat answers with the running
 * one and never starts a second. Whichever answers first is used.
 */
export async function startOrFollow<Result>(
  start: (wait: boolean) => Promise<Result>,
  patienceMilliseconds: number = START_PATIENCE_MILLISECONDS,
): Promise<Result> {
  const waiting = start(true)
  let timer: NodeJS.Timeout | undefined
  const patience = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), patienceMilliseconds)
  })
  try {
    const first = await Promise.race([waiting.then((result) => ({ result })), patience])
    if (first !== null) return first.result
  } finally {
    clearTimeout(timer)
  }
  try {
    return await Promise.any([waiting, start(false)])
  } catch (error) {
    throw error instanceof AggregateError ? error.errors[0] : error
  }
}

const FILES_REFUSAL = 'ocb: the command did not run: '

/** The box's reason for not writing the files, from the one line it prints instead of running. */
function filesRefusal(finished: CollectedExecution): string | null {
  const { result } = finished
  if (result.kind !== 'command' || result.exitCode !== 97) return null
  return result.stderr.startsWith(FILES_REFUSAL)
    ? result.stderr.slice(FILES_REFUSAL.length).trim()
    : null
}

function commandFilesRefused(requestId: OperationContext['requestId'], reason: string): OcboxError {
  return new OcboxError({
    code: 'SYNC_CONFLICT',
    message: `The files sent with the command were refused, so it did not run: ${reason}`.slice(
      0,
      500,
    ),
    providerCode: 'COMMAND_FILES_REFUSED',
    requestId,
  })
}

/** Minimal single-consumer async channel for renumbered hosted events. */
class ExecEventQueue {
  readonly #items: ExecEvent[] = []
  readonly #waiters: Array<() => void> = []
  #closed = false
  #failed = false
  #failure: unknown

  push(event: ExecEvent): void {
    if (this.#closed) return
    this.#items.push(event)
    this.#wake()
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#wake()
  }

  fail(error: unknown): void {
    if (this.#closed) return
    this.#failed = true
    this.#failure = error
    this.#closed = true
    this.#wake()
  }

  async *drain(): AsyncGenerator<ExecEvent> {
    for (;;) {
      while (this.#items.length > 0) {
        yield this.#items.shift() as ExecEvent
      }
      if (this.#closed) {
        if (this.#failed) throw this.#failure
        return
      }
      await new Promise<void>((resolve) => {
        this.#waiters.push(resolve)
      })
    }
  }

  #wake(): void {
    while (this.#waiters.length > 0) {
      this.#waiters.shift()?.()
    }
  }
}

export class HostedExecution {
  readonly #sessions: HostedSessions
  readonly #executions = new Map<
    string,
    {
      controller: AbortController
      hostedId: string
      localSessionId: string
      localSandboxId: string
    }
  >()

  constructor(sessions: HostedSessions) {
    this.#sessions = sessions
  }

  async cancelSandboxExecution(
    sandboxId: Sandbox['id'],
    executionId: string | undefined,
    waitMilliseconds: number,
    signal?: AbortSignal,
    requestCancellation = true,
  ): Promise<CancellationResult> {
    const sessions = this.#sessions
    const requestId = RequestIdSchema.parse(sessions.createId())
    const record = await sessions.record(sandboxId, requestId)
    if (record === undefined) throw sessions.notFoundSandbox(requestId)
    const id = executionId ?? record.lastExecutionId
    if (id === undefined) throw executionError(requestId, 'Nothing running in this Sandbox')
    const localId =
      executionId === undefined
        ? record.lastLocalExecutionId
        : executionId === record.lastLocalExecutionId
          ? record.lastLocalExecutionId
          : executionId === record.lastExecutionId
            ? record.lastLocalExecutionId
            : undefined
    const hostedId =
      executionId === undefined ? id : localId === undefined ? id : record.lastExecutionId
    if (hostedId === undefined) throw executionError(requestId, 'Nothing running in this Sandbox')
    return waitForCancellation(
      requestId,
      waitMilliseconds,
      signal,
      async (boundedSignal, pause) => {
        let requested = !requestCancellation
        for (;;) {
          boundedSignal.throwIfAborted()
          const response = await sessions.api.generated.getExecution({
            path: { executionId: hostedId },
            signal: boundedSignal,
          })
          if (response.status === 404)
            throw executionError(
              requestId,
              `Unknown execution ID: ${executionId ?? hostedId}`,
              'SANDBOX_NOT_FOUND',
            )
          const execution = HostedExecutionSchema.parse(
            sessions.api.assertSuccess('getExecution', response, [200]).body,
          )
          if (
            execution.sessionId !== record.hostedSessionId ||
            (execution.sandboxId !== null && execution.sandboxId !== record.hostedSandboxId)
          ) {
            throw executionError(
              requestId,
              'Execution does not belong to the selected Sandbox in the current scope',
            )
          }
          if (isTerminalExecutionState(execution.state)) {
            await sessions.lastExecution(record, hostedId, localId, true, boundedSignal)
            return {
              executionId: localId ?? hostedId,
              sandboxId,
              state: execution.state as CancellationResult['state'],
            }
          }
          if (!requested) {
            const cancelled = await sessions.api.generated.cancelExecution({
              path: { executionId: hostedId },
              idempotencyKey: sessions.createId(),
              signal: boundedSignal,
            })
            if (cancelled.status !== 409)
              sessions.api.assertSuccess('cancelExecution', cancelled, [200, 202])
            requested = true
          }
          await pause()
        }
      },
    )
  }

  async execute(context: OperationContext, request: ExecRequest): Promise<ExecHandle> {
    const sessions = this.#sessions
    const userEnvironment = Object.keys(request.environment).filter(
      (name) => !ADAPTER_OWNED_ENVIRONMENT.has(name),
    )
    const unsupportedOptions = [
      ...(request.workingDirectory === null ? [] : ['--cwd']),
      ...(userEnvironment.length === 0 ? [] : ['--env']),
    ]
    if (unsupportedOptions.length > 0) {
      throw new OcboxError({
        code: 'CAPABILITY_UNSUPPORTED',
        message: `The hosted provider does not support ${unsupportedOptions.join(' or ')} for executions; omit ${unsupportedOptions.length === 1 ? 'it' : 'them'} and use the default workspace.`,
        requestId: context.requestId,
      })
    }
    const record = await sessions.record(request.sandboxId, context.requestId)
    if (record === undefined) throw sessions.notFoundSandbox(context.requestId)
    const owned = await sessions.executionSession(record)
    const primary = resolvePrimaryBinding(owned)
    if (primary === null || primary.sandboxId !== record.hostedSandboxId) {
      throw new OcboxError({
        code: 'INVALID_STATE',
        message: 'The hosted Session primary Sandbox binding does not match the requested Sandbox',
        requestId: context.requestId,
      })
    }
    const timeoutSeconds =
      request.timeoutMilliseconds === null
        ? undefined
        : Math.min(3600, Math.max(1, Math.ceil(request.timeoutMilliseconds / 1000)))
    const body = {
      command: commandString(request),
      ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
      ...(request.files === undefined
        ? {}
        : {
            files: request.files.map((file) => ({
              path: file.path,
              content: Buffer.from(file.content).toString('base64'),
              encoding: 'base64' as const,
              mode: file.mode,
              base: file.base,
            })),
          }),
    }
    const started = await startOrFollow((wait) =>
      sessions.api.generated.createExecution({
        path: { sessionId: record.hostedSessionId },
        body: { ...body, ...(wait ? { wait } : {}) },
        idempotencyKey: context.idempotencyKey,
      }),
    )
    // A service that does not know files, or finds them too large, refuses before it runs anything.
    if (request.files !== undefined && [400, 413, 422].includes(started.status))
      throw commandFilesRefused(context.requestId, 'the service did not accept them')
    if (started.status === 404) {
      await sessions.saveRecord({ ...record, stale: true, updatedAt: sessions.now() })
      throw sessions.staleMapping(context.requestId)
    }
    const created = sessions.api.assertSuccess('createExecution', started, [200, 202])
    const hosted = created.body as {
      id: string
      createdAt: string
      sessionId?: unknown
      sandboxId?: unknown
    }
    if (
      (typeof hosted.sessionId === 'string' && hosted.sessionId !== record.hostedSessionId) ||
      (typeof hosted.sandboxId === 'string' &&
        hosted.sandboxId !== record.hostedSandboxId &&
        hosted.sandboxId !== null)
    ) {
      throw new OcboxError({
        code: 'INVALID_STATE',
        message: 'The hosted Execution does not belong to the requested Session and Sandbox',
        requestId: context.requestId,
      })
    }
    const localExecutionId: ExecutionId = ExecutionIdSchema.parse(sessions.createId())
    const finished = collectStartedResult(created.body)
    if (request.files !== undefined && finished !== null) {
      const refusal = filesRefusal(finished)
      if (refusal !== null) throw commandFilesRefused(context.requestId, refusal)
    }
    await sessions.lastExecution(record, hosted.id, localExecutionId)
    const controller = new AbortController()
    this.#executions.set(localExecutionId, {
      controller,
      hostedId: hosted.id,
      localSandboxId: request.sandboxId,
      localSessionId: SessionIdSchema.parse(record.localSessionId),
    })
    const startedAt = UtcTimestampSchema.parse(hosted.createdAt)
    const renumberer = new ExecEventRenumberer(localExecutionId, startedAt)
    const queue = new ExecEventQueue()
    let resolveResult!: (result: ExecResult) => void
    let rejectResult!: (error: unknown) => void
    const resultPromise = new Promise<ExecResult>((resolve, reject) => {
      resolveResult = resolve
      rejectResult = reject
    })
    void resultPromise.catch(() => undefined)

    const onEvent = (event: HostedExecutionEvent): void => {
      for (const mapped of renumberer.push(event)) queue.push(mapped)
    }
    if (finished !== null)
      for (const event of finished.events) onEvent(event as unknown as HostedExecutionEvent)
    const collecting =
      finished === null
        ? collectExecutionEvents(sessions.api, hosted.id, {
            deadlineMilliseconds: executionWaitDeadlineMilliseconds(
              request.timeoutMilliseconds,
              HOSTED_CAPABILITIES.limits.maxExecutionMilliseconds,
            ),
            signal: controller.signal,
            onEvent,
          })
        : Promise.resolve(finished)
    void collecting.then(
      async (collected) => {
        try {
          await sessions.lastExecution(record, hosted.id, localExecutionId, true)
          this.#executions.delete(localExecutionId)
          const latest = collected.events[collected.events.length - 1]
          const completedAt = latest?.at ?? sessions.now()
          const result = toExecResult(collected.result, {
            completedAt: UtcTimestampSchema.parse(completedAt),
            startedAt,
          })
          for (const mapped of renumberer.finish()) queue.push(mapped)
          resolveResult(result)
          queue.push({
            executionId: localExecutionId,
            result,
            sequence: renumberer.sequence,
            timestamp: result.completedAt,
            type: 'completed',
          })
        } catch (error) {
          rejectResult(error)
          queue.fail(error)
          return
        }
        queue.close()
      },
      (error: unknown) => {
        rejectResult(error)
        queue.fail(error)
      },
    )

    const execution: Execution = {
      command: request.command,
      completedAt: null,
      createdAt: startedAt,
      id: localExecutionId,
      operationId: context.operationId,
      result: null,
      sandboxId: request.sandboxId,
      startedAt,
      status: 'running',
    }
    const drain = queue.drain()
    const events: AsyncIterableIterator<ExecEvent> = {
      next: () => drain.next(),
      return: (value?: ExecEvent) => {
        queue.close()
        controller.abort()
        return Promise.resolve({ done: true, value })
      },
      [Symbol.asyncIterator]: () => events,
    }
    return { events, execution, providerExecutionId: hosted.id, result: resultPromise }
  }

  async cancel(context: OperationContext, request: CancelExecutionRequest): Promise<Operation> {
    const sessions = this.#sessions
    const tracked = this.#executions.get(request.executionId)
    if (tracked === undefined) {
      throw new OcboxError({
        code: 'SANDBOX_NOT_FOUND',
        message: 'The hosted execution was not found',
        requestId: context.requestId,
      })
    }
    tracked.controller.abort()
    const result = await sessions.api.generated.cancelExecution({
      path: { executionId: tracked.hostedId },
      idempotencyKey: context.idempotencyKey,
    })
    sessions.api.assertSuccess('cancelExecution', result, [200, 202])
    if (sessions.mappingScope !== undefined) {
      await this.cancelSandboxExecution(
        SandboxIdSchema.parse(tracked.localSandboxId),
        tracked.hostedId,
        30_000,
        undefined,
        false,
      )
    }
    this.#executions.delete(request.executionId)
    return OperationSchema.parse({
      action: 'exec_cancel',
      completedAt: null,
      createdAt: context.issuedAt,
      id: context.operationId,
      idempotencyKey: context.idempotencyKey,
      idempotencyResolution: null,
      providerVerifiedAt: null,
      requestId: context.requestId,
      sandboxId: tracked.localSandboxId,
      sessionId: tracked.localSessionId,
      startedAt: context.issuedAt,
      status: 'running',
    })
  }
}
