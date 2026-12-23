import type { ExecEvent, ExecFile } from '../contracts.js'
import { OcboxError } from '../errors/index.js'
import {
  ExecArgumentError,
  type ExecutionOutputMode,
  type ParsedExecArguments,
  parseExecArguments,
} from './cli-arguments.js'
import {
  ExecutionInfrastructureError,
  type ExecutionOutcome,
  type ExecutionOutcomeDetail,
  exitCodeForExecution,
} from './exit-policy.js'
import {
  AcceptedExecutionAnnouncement,
  createExecutionEventSink,
  type ExecutionWritable,
  writeExecutionCompletion,
  writeExecutionDiagnostic,
} from './output.js'
import {
  type ExecutionCompletion,
  ExecutionContextError,
  type ExecutionRun,
  ExecutionService,
  type ExecutionServiceOptions,
  type ExecutionTarget,
} from './service.js'

export interface ExecutionCommandIo {
  readonly stdout: ExecutionWritable
  readonly stderr: ExecutionWritable
}

/** Thrown when a closed execution stream still tries to emit an event. */
export class ExecutionStreamEndedError extends Error {
  constructor() {
    super('Execution event stream was closed before a terminal result')
    this.name = 'ExecutionStreamEndedError'
  }
}

/**
 * Wraps a terminal outcome sink so event emission stops deterministically once
 * the streaming boundary is closed by the caller (for example, right after a
 * repeated Ctrl-C has already produced the final envelope).
 */
function gatedSink(
  sink: (event: ExecEvent) => Promise<void>,
  acceptExtraEvent: () => boolean,
): (event: ExecEvent) => Promise<void> {
  return async (event) => {
    acceptExtraEvent()
    await sink(event)
  }
}

export interface ExecutionInterruptSource {
  subscribe(listener: () => void): () => void
}

export type ExecutionTargetResolver = (
  arguments_: ParsedExecArguments,
) => ExecutionTarget | Promise<ExecutionTarget>

/**
 * What `--sync` has to do before the command (OCB-S32). `send`: the edits are small enough to
 * travel with the command. `push`: they are not, or the last pushed tree is unknown. `none`: the
 * box already has the tree.
 */
export interface CommandSyncPlan {
  readonly action: 'none' | 'send' | 'push'
  readonly files: readonly ExecFile[]
  /** The ordinary push, for what cannot travel with a command. */
  push(): Promise<void>
  /** Records the files as the version the box now holds. */
  sent(): Promise<void>
}

export interface ExecutionCommandOptions extends ExecutionServiceOptions {
  /** Compares the local tree with the last one sent; required for `--sync`. */
  readonly planSync?: ((arguments_: ParsedExecArguments) => Promise<CommandSyncPlan>) | undefined
  readonly interrupts?: ExecutionInterruptSource
  /** Reads the hosted execution ID for the target right after the start is accepted. */
  readonly resolveExecutionId?:
    | ((target: ExecutionTarget) => Promise<string | undefined>)
    | undefined
  /**
   * Adapter-owned hook invocations must fail closed: a pre-start argument or
   * Session-resolution failure returns Claude Code's blocking exit 2 instead of
   * the generic infrastructure exit 125, which Claude treats as non-blocking and
   * would let the covered Bash call run locally. Failures after the remote
   * execution started are untouched and keep their honest passthrough codes.
   */
  readonly failClosedBeforeStart?: boolean
}

/** `providerCode` of a start whose files were refused; the command did not run. */
export const COMMAND_FILES_REFUSED = 'COMMAND_FILES_REFUSED'

function isCommandFilesRefusal(error: unknown): boolean {
  const cause = error instanceof OcboxError ? error : (error as { cause?: unknown } | null)?.cause
  return cause instanceof OcboxError && cause.providerCode === COMMAND_FILES_REFUSED
}

/** Process signal adapter used by the eventual oclif command entrypoint. */
export const processInterrupts: ExecutionInterruptSource = {
  subscribe(listener) {
    process.on('SIGINT', listener)
    return () => process.removeListener('SIGINT', listener)
  },
}

function requestedOutputMode(input: readonly string[]): ExecutionOutputMode {
  let mode: ExecutionOutputMode = 'human'
  for (const value of input) {
    if (value === '--') break
    if (value === '--json') mode = 'json'
    if (value === '--jsonl') mode = 'jsonl'
  }
  return mode
}

const AUTH_OUTCOME_CODES: ReadonlySet<string> = new Set([
  'AUTH_REQUIRED',
  'AUTH_EXPIRED',
  'AUTH_FORBIDDEN',
  'PROVIDER_AUTH',
])

const USER_OUTCOME_CODES: ReadonlySet<string> = new Set([
  'EXECUTION_ARGUMENT_INVALID',
  'EXECUTION_CONTEXT_INVALID',
  'INVALID_SPEC',
  'INVALID_STATE',
  'CONFIG_INVALID',
  'CAPABILITY_UNSUPPORTED',
  'PROVIDER_QUOTA',
  'PAYMENT_REQUIRED',
  'INSUFFICIENT_CREDITS',
  'USAGE_LIMIT',
  'NETWORK_POLICY_DENIED',
  'PREVIEW_UNAVAILABLE',
])

/** Converts safe validation/auth failures without hiding genuine infrastructure errors. */
function classifyInfrastructureOutcome(
  outcome: Extract<ExecutionOutcome, { kind: 'infrastructure_error' }>,
): ExecutionOutcome {
  const detail = outcome.detail ?? safeOutcomeDetail(outcome.error)
  if (detail === undefined) return outcome
  if (AUTH_OUTCOME_CODES.has(detail.code)) return { kind: 'auth_error', detail }
  if (USER_OUTCOME_CODES.has(detail.code)) return { kind: 'user_error', detail }
  return { ...outcome, detail }
}

function beforeStartFailure(error: unknown): ExecutionCompletion {
  const detail = safeOutcomeDetail(error)
  const outcome = classifyInfrastructureOutcome({
    kind: 'infrastructure_error',
    error:
      error instanceof ExecutionInfrastructureError
        ? error
        : new ExecutionInfrastructureError('before_start', error),
    ...(detail === undefined ? {} : { detail }),
  })
  return { outcome, output: null }
}

/**
 * Extracts an actionable, already-redacted classification from a typed
 * `OcboxError` (or an ExecutionInfrastructureError wrapping one) without
 * exposing raw causes, provider text, local paths, or command output. The
 * execution-owned typed argument/context errors are user-caused validation
 * failures whose static messages are safe to surface verbatim; everything else
 * keeps the generic unexplained envelope.
 */
function safeOutcomeDetail(error: unknown): ExecutionOutcomeDetail | undefined {
  const safe =
    error instanceof ExecArgumentError
      ? { code: 'EXECUTION_ARGUMENT_INVALID', message: error.message }
      : error instanceof ExecutionContextError
        ? { code: 'EXECUTION_CONTEXT_INVALID', message: error.message }
        : undefined
  if (safe !== undefined) return safe
  const candidate =
    error instanceof OcboxError
      ? error
      : error instanceof Error && error.cause instanceof OcboxError
        ? error.cause
        : undefined
  if (candidate === undefined) return undefined
  // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
  const nextStep = candidate.details?.['nextStep']
  return {
    code: candidate.code,
    message: candidate.message,
    ...(typeof nextStep === 'string' ? { nextStep } : {}),
  }
}

/**
 * Honest, structured view of an execution invocation. `started` is false only
 * for failures detected before the remote execution began (argument parsing,
 * target resolution, or `service.start`); those are the failures a caller may
 * choose to map to a blocking hook decision. `exitCode` is always the normative
 * CLI mapping for `outcome`, never the fail-closed hook exit.
 */
export interface ExecutionCommandResult {
  readonly started: boolean
  readonly outcome: ExecutionOutcome
  readonly exitCode: number
}

/**
 * Complete provider-neutral `ocbox exec` flow. The caller resolves the selected
 * Session/provider target; this runner owns parsing, streaming, Ctrl-C, and exit policy.
 * This variant exposes the structured outcome so adapter hooks can report the
 * remote result (including a legitimate remote exit 2) without losing fidelity.
 */
export async function runExecutionCommandResult(
  input: readonly string[],
  resolveTarget: ExecutionTargetResolver,
  io: ExecutionCommandIo,
  options: ExecutionCommandOptions = {},
): Promise<ExecutionCommandResult> {
  let mode = requestedOutputMode(input)
  let arguments_: ParsedExecArguments
  let run: ExecutionRun
  let executionId: string | undefined
  /**
   * The provider clears its local-to-hosted execution mapping as soon as the
   * event collection finishes, so the hosted ID is read once immediately after
   * `start` returns. Human mode announces it then, at acceptance: the `started`
   * event can arrive a whole launch later, and a launch that fails or is
   * interrupted before it starts never produces the event at all.
   */
  let acceptedExecutionId: string | undefined
  let releaseAcceptedId!: () => void
  const acceptedIdReady = new Promise<void>((resolve) => {
    releaseAcceptedId = resolve
  })
  const announcement = new AcceptedExecutionAnnouncement()
  /**
   * Once a terminal envelope has been handed to the caller, streaming is closed:
   * later event emissions must stop. The gate is what keeps a stuck or
   * unobservable run after a repeated interrupt from appending events after the
   * final JSONL/JSON envelope and from keeping the underlying pump alive.
   */
  let terminalStreamAccepted = false
  /**
   * The Ctrl-C handler is installed before the start request. Without it a
   * Ctrl-C while the start was in flight killed the CLI with no cancel, and the
   * command could start on the box after the user had given up on it. An
   * interrupt that arrives before the run exists is held and replayed once it
   * does; one that arrives before the start is sent stops the start.
   */
  let liveRun: ExecutionRun | undefined
  let pendingInterrupts = 0
  let forceExit: ((completion: ExecutionCompletion) => void) | undefined
  const repeatedInterrupt = new Promise<ExecutionCompletion>((resolve) => {
    forceExit = resolve
  })
  let terminal = false
  const onInterrupt = (): void => {
    if (liveRun === undefined) {
      pendingInterrupts += 1
      return
    }
    void liveRun.interrupt().then((action) => {
      if (action === 'force_exit' && !terminal) {
        const outcome: ExecutionOutcome = { kind: 'cancelled', result: null }
        forceExit?.({ outcome, output: null })
      }
    })
  }
  const dispose = options.interrupts?.subscribe(onInterrupt) ?? (() => {})
  try {
    return await runSubscribed()
  } finally {
    dispose()
  }

  async function runSubscribed(): Promise<ExecutionCommandResult> {
    try {
      arguments_ = parseExecArguments(input)
      mode = arguments_.outputMode
      for (const warning of arguments_.deprecationWarnings) {
        await writeExecutionDiagnostic(io.stderr, warning)
      }
      if (arguments_.sync === true && options.planSync === undefined)
        throw new ExecArgumentError('--sync is not available here; run `ocbox sync push` first')
      // Both are read-only, so neither waits for the other.
      const [target, plan] = await Promise.all([
        resolveTarget(arguments_),
        arguments_.sync === true ? options.planSync?.(arguments_) : undefined,
      ])
      if (plan?.action === 'push') await plan.push()
      if (pendingInterrupts > 0) {
        // Interrupted before anything was sent: nothing runs on the box.
        releaseAcceptedId()
        const completion: ExecutionCompletion = {
          outcome: { kind: 'cancelled', result: null },
          output: null,
        }
        await writeExecutionCompletion(mode, completion, io.stdout, io.stderr, { executionId })
        return {
          started: false,
          outcome: completion.outcome,
          exitCode: exitCodeForExecution(completion.outcome),
        }
      }
      const service = new ExecutionService(options)
      const sink = gatedSink(
        createExecutionEventSink(mode, io.stdout, io.stderr, {
          accepted: announcement,
          // Every surface of one run names the same execution: the stream's
          // CLI-local ID is replaced by the hosted ID acceptance resolved.
          executionId: () => acceptedExecutionId,
          onExecutionId: (id) => {
            executionId = id
          },
          resolveExecutionId: async () => {
            await acceptedIdReady
            return acceptedExecutionId
          },
        }),
        () => {
          if (terminalStreamAccepted) {
            throw new ExecutionInfrastructureError('event_stream', new ExecutionStreamEndedError())
          }
          return true
        },
      )
      const files = plan?.action === 'send' ? plan.files : []
      try {
        run = await service.start(target, arguments_, sink, files)
        // A lost record only costs the next run an ordinary push, so it never fails this one.
        if (files.length > 0) await plan?.sent().catch(() => undefined)
      } catch (error) {
        if (files.length === 0 || !isCommandFilesRefusal(error)) throw error
        // The command did not run. The push finds out why: it either applies the edits, or names
        // the files that changed on both sides and stops here.
        await plan?.push()
        run = await service.start(target, arguments_, sink)
      }
      try {
        acceptedExecutionId =
          run.providerExecutionId ?? (await options.resolveExecutionId?.(target))
      } catch {
        acceptedExecutionId = undefined
      }
      releaseAcceptedId()
      const acceptedId = acceptedExecutionId ?? executionId
      if (acceptedId !== undefined) executionId = acceptedId
    } catch (error) {
      releaseAcceptedId()
      const completion = beforeStartFailure(error)
      await writeExecutionCompletion(mode, completion, io.stdout, io.stderr, { executionId })
      return {
        started: false,
        outcome: completion.outcome,
        exitCode: exitCodeForExecution(completion.outcome),
      }
    }

    liveRun = run
    // Replay interrupts that arrived while the start request was in flight.
    for (let index = 0; index < Math.min(pendingInterrupts, 2); index += 1) onInterrupt()
    // Acceptance, not the launch: human mode writes its one
    // `execution <id> accepted` line now, after the live run exists and the
    // held interrupts are replayed. The announcement is deliberately outside
    // the before-start `try`: the start has returned, so a throwing stderr
    // write is never a run that did not begin. Reporting it as `started: false`
    // would lie to a hook and leave the already-running remote command
    // uncancelled; instead the failed write cancels that live run, because
    // human mode can never show its output, and the run still reports
    // `started: true`. The sink carries the same guard, so an event that
    // announced the line first is not repeated.
    if (executionId !== undefined && mode === 'human') {
      try {
        await announcement.announce(io.stderr, executionId)
      } catch {
        onInterrupt()
      }
    }
    const settled = await Promise.race([run.completion, repeatedInterrupt])
    const completion =
      settled.outcome.kind === 'infrastructure_error'
        ? { ...settled, outcome: classifyInfrastructureOutcome(settled.outcome) }
        : settled
    terminal = true
    terminalStreamAccepted = true
    await writeExecutionCompletion(mode, completion, io.stdout, io.stderr, { executionId })
    return {
      started: true,
      outcome: completion.outcome,
      exitCode: exitCodeForExecution(completion.outcome),
    }
  }
}

/**
 * Numeric-exit entrypoint used by the `ocbox exec` CLI and the adapter hook
 * builder. It preserves the honest outcome exit code, except when the caller
 * explicitly asks pre-start failures to fail closed as Claude Code's exit 2.
 */
export async function runExecutionCommand(
  input: readonly string[],
  resolveTarget: ExecutionTargetResolver,
  io: ExecutionCommandIo,
  options: ExecutionCommandOptions = {},
): Promise<number> {
  const result = await runExecutionCommandResult(input, resolveTarget, io, options)
  if (!result.started && options.failClosedBeforeStart === true) return 2
  return result.exitCode
}
