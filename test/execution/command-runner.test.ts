import { describe, expect, it, vi } from 'vitest'
import type {
  ExecHandle,
  Operation,
  OperationContext,
  ProviderCapabilities,
  SandboxProvider,
} from '../../src/contracts.js'
import { OcboxError } from '../../src/errors/index.js'

const INVALID_SESSION_ID_MESSAGE =
  'Session ID must be a local UUID/ULID, a hosted ses_ Session ID, or a hosted bnd_ box ID; run `ocbox ls` to copy one.'

import { FakeProviderExecution } from '../../src/execution/fake-provider-execution.js'
import {
  type ExecutionInterruptSource,
  type ExecutionWritable,
  runExecutionCommand,
  runExecutionCommandResult,
} from '../../src/execution/index.js'
import { collectExecutionEvents } from '../../src/providers/ocbox/executions.js'
import { ids, sandbox, session } from '../contracts/test-data.js'
import { jsonResponse, seededApi } from '../providers/doubles.js'

class MemoryWritable implements ExecutionWritable {
  readonly chunks: Buffer[] = []

  write(chunk: string | Uint8Array): boolean {
    this.chunks.push(Buffer.from(chunk))
    return true
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8')
  }
}

class TestInterrupts implements ExecutionInterruptSource {
  listener: (() => void) | undefined

  subscribe(listener: () => void): () => void {
    this.listener = listener
    return () => {
      this.listener = undefined
    }
  }

  fire(): void {
    this.listener?.()
  }
}

const capabilities: ProviderCapabilities = {
  runtimeClasses: ['container'],
  lifecycle: {
    preservesFilesystemOnStop: true,
    supportsMemoryPause: true,
    supportsArchive: false,
  },
  execution: { streaming: true, cancellation: true },
  files: {
    read: false,
    write: false,
    list: false,
    stat: false,
    makeDirectory: false,
    remove: false,
    move: false,
    checksum: false,
  },
  previews: { supported: false, authenticated: false, http: false, websocket: false },
  egressModes: ['open'],
  metadataSearch: true,
  secretExposureModes: ['unsupported'],
  limits: {
    maxCpuMillicores: null,
    maxMemoryBytes: null,
    maxDiskBytes: null,
    maxExecutionMilliseconds: 10_000,
    maxFileBytes: null,
    maxConcurrentExecutions: 1,
    maxSandboxes: null,
    maxSandboxesPerSession: 1,
  },
}

function target(execution = new FakeProviderExecution({ sessionIdForSandbox: () => ids.session })) {
  return {
    session,
    sandbox,
    capabilities,
    provider: { exec: execution } as unknown as SandboxProvider,
  }
}

function io() {
  return { stdout: new MemoryWritable(), stderr: new MemoryWritable() }
}

describe('execution command runner', () => {
  it('preserves a remote exit 125 and disambiguates it in JSON', async () => {
    const output = io()
    const exitCode = await runExecutionCommand(
      ['--json', '--', process.execPath, '-e', 'process.exit(125)'],
      () => target(),
      output,
    )
    expect(exitCode).toBe(125)
    expect(JSON.parse(output.stdout.text())).toMatchObject({
      outcome: 'remote_result',
      result: { exitCode: 125 },
    })
  })

  it('prints the accepted execution ID on stderr without changing program stdout bytes', async () => {
    const output = io()
    const exitCode = await runExecutionCommand(
      ['--', process.execPath, '-e', 'process.stdout.write("program bytes")'],
      () => target(),
      output,
    )
    expect(exitCode).toBe(0)
    expect(output.stdout.text()).toBe('program bytes')
    expect(output.stderr.text()).toMatch(/^execution [0-9a-f-]{36} accepted\n$/u)
  })

  it('prints the hosted execution ID returned by the resolver', async () => {
    const output = io()
    const exitCode = await runExecutionCommand(
      ['--', process.execPath, '-e', 'process.stdout.write("program bytes")'],
      () => target(),
      output,
      { resolveExecutionId: async () => 'exec_hosted_123' },
    )
    expect(exitCode).toBe(0)
    expect(output.stdout.text()).toBe('program bytes')
    expect(output.stderr.text()).toBe('execution exec_hosted_123 accepted\n')
  })

  it('reads the hosted ID from the execution target after start', async () => {
    const output = io()
    const exitCode = await runExecutionCommand(
      ['--', process.execPath, '-e', 'process.stdout.write("program bytes")'],
      () => target(),
      output,
      {
        resolveExecutionId: async (value) =>
          typeof value === 'object' && value !== null && 'sandbox' in value
            ? 'exec_hosted_123'
            : undefined,
      },
    )
    expect(exitCode).toBe(0)
    expect(output.stdout.text()).toBe('program bytes')
    expect(output.stderr.text()).toBe('execution exec_hosted_123 accepted\n')
  })

  it('carries the resolved hosted execution ID in the JSON result', async () => {
    const output = io()
    const exitCode = await runExecutionCommand(
      ['--json', '--', process.execPath, '-e', 'process.exit(0)'],
      () => target(),
      output,
      { resolveExecutionId: async () => 'exec_hosted_123' },
    )
    expect(exitCode).toBe(0)
    expect(JSON.parse(output.stdout.text())).toMatchObject({
      outcome: 'remote_result',
      executionId: 'exec_hosted_123',
    })
  })

  it('warns on stderr for the deprecated millisecond timeout', async () => {
    const output = io()
    const exitCode = await runExecutionCommand(
      ['--timeout', '1000', '--', process.execPath, '-e', 'process.stdout.write("program bytes")'],
      () => target(),
      output,
    )
    expect(exitCode).toBe(0)
    expect(output.stdout.text()).toBe('program bytes')
    expect(output.stderr.text()).toContain('--timeout is deprecated; use --timeout-seconds')
    expect(output.stderr.text()).toContain('accepted')
  })

  it('carries the accepted execution ID in the JSON result', async () => {
    const output = io()
    const exitCode = await runExecutionCommand(
      ['--json', '--', process.execPath, '-e', 'process.exit(0)'],
      () => target(),
      output,
    )
    expect(exitCode).toBe(0)
    expect(JSON.parse(output.stdout.text())).toMatchObject({
      outcome: 'remote_result',
      executionId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
    })
    expect(output.stderr.text()).toBe('')
  })

  it('maps a missing executable to a safe before-start infrastructure result', async () => {
    const output = io()
    const exitCode = await runExecutionCommand(
      ['--json', '--', 'opencloudbox-definitely-missing-executable'],
      () => target(),
      output,
    )
    expect(exitCode).toBe(125)
    expect(output.stderr.text()).toBe('')
    expect(output.stdout.text()).toBe(
      '{"schemaVersion":1,"kind":"result","outcome":"infrastructure_error"}\n',
    )
  })

  it('fails closed with exit 2 for a pre-start resolution failure when asked (N2)', async () => {
    const output = io()
    const exitCode = await runExecutionCommand(
      ['--json', '--', 'tool'],
      () => {
        throw new OcboxError({
          code: 'ENVIRONMENT_NOT_FOUND',
          message: 'Session was not found',
          requestId: ids.request,
        })
      },
      output,
      { failClosedBeforeStart: true },
    )
    expect(exitCode).toBe(2)
    expect(JSON.parse(output.stdout.text())).toMatchObject({
      outcome: 'infrastructure_error',
      error: { code: 'ENVIRONMENT_NOT_FOUND' },
    })
  })

  it('fails closed with exit 2 for an invalid exec argument when asked (N2)', async () => {
    const output = io()
    const exitCode = await runExecutionCommand(
      ['--json', '--session', 'sess-1', '--shell', 'echo hi'],
      () => target(),
      output,
      { failClosedBeforeStart: true },
    )
    expect(exitCode).toBe(2)
  })

  it('keeps an honest remote result despite the fail-closed option (N2)', async () => {
    const output = io()
    const exitCode = await runExecutionCommand(
      ['--json', '--', process.execPath, '-e', 'process.exit(125)'],
      () => target(),
      output,
      { failClosedBeforeStart: true },
    )
    expect(exitCode).toBe(125)
    expect(JSON.parse(output.stdout.text())).toMatchObject({
      outcome: 'remote_result',
      result: { exitCode: 125 },
    })
  })

  it('surfaces a typed, actionable error when target resolution fails before start', async () => {
    const output = io()
    const exitCode = await runExecutionCommand(
      ['--json', '--', 'tool'],
      () => {
        throw new OcboxError({
          code: 'INVALID_STATE',
          message: 'Session is paused; run ocbox start',
          requestId: ids.request,
        })
      },
      output,
    )
    expect(exitCode).toBe(125)
    expect(JSON.parse(output.stdout.text())).toMatchObject({
      outcome: 'infrastructure_error',
      error: { code: 'INVALID_STATE', message: 'Session is paused; run ocbox start' },
    })
  })

  it.each(['human', 'json', 'jsonl'] as const)(
    'preserves a safe hosted error after execution starts in %s output',
    async (mode) => {
      // The start was accepted, then the documented event route returned a typed error.
      const { api } = await seededApi(() =>
        Promise.resolve(
          jsonResponse(
            {
              error: { code: 'NOT_FOUND', message: 'Resource was not found' },
              requestId: ids.request,
            },
            404,
          ),
        ),
      )
      const cancel = vi.fn(async () => ({}) as Operation)
      const provider = {
        exec: {
          execute: async (context: OperationContext): Promise<ExecHandle> => ({
            execution: {
              id: ids.execution,
              operationId: context.operationId,
              sandboxId: ids.sandbox,
              command: { mode: 'argv', argv: ['tool'] },
              status: 'running',
              result: null,
              createdAt: session.createdAt,
              startedAt: session.createdAt,
              completedAt: null,
            },
            events: {
              [Symbol.asyncIterator]: () => ({
                next: async () => {
                  await collectExecutionEvents(api, 'exedo_example')
                  return { done: true as const, value: undefined }
                },
              }),
            },
            result: new Promise(() => {}),
          }),
          cancel,
        },
      } as unknown as SandboxProvider
      const output = io()
      const result = await runExecutionCommandResult(
        [...(mode === 'human' ? [] : [`--${mode}`]), '--', 'tool'],
        () => ({ ...target(), provider }),
        output,
      )
      expect(result.started).toBe(true)
      expect(result.exitCode).toBe(125)
      expect(cancel).toHaveBeenCalledOnce()
      if (mode === 'human') expect(output.stderr.text()).toBe('Resource was not found\n')
      else
        expect(JSON.parse(output.stdout.text())).toMatchObject({
          outcome: 'infrastructure_error',
          error: { code: 'SANDBOX_NOT_FOUND', message: 'Resource was not found' },
        })
    },
  )

  it('prints the accepted execution ID once when the event stream drops', async () => {
    const never = new Promise<never>(() => {})
    const execute = vi.fn(async (context: OperationContext): Promise<ExecHandle> => {
      async function* events() {
        yield {
          type: 'started' as const,
          executionId: ids.execution,
          sequence: 0,
          timestamp: session.createdAt,
        }
        throw new Error('connection dropped')
      }
      return {
        execution: {
          id: ids.execution,
          operationId: context.operationId,
          sandboxId: ids.sandbox,
          command: { mode: 'argv', argv: ['tool'] },
          status: 'running',
          result: null,
          createdAt: session.createdAt,
          startedAt: session.createdAt,
          completedAt: null,
        },
        events: events(),
        result: never,
      }
    })
    const provider = {
      exec: { execute, cancel: vi.fn(async () => ({}) as Operation) },
    } as unknown as SandboxProvider
    const output = io()
    const exitCode = await runExecutionCommand(
      ['--', 'tool'],
      () => ({ ...target(), provider }),
      output,
    )
    expect(exitCode).toBe(125)
    expect(output.stdout.text()).toBe('')
    expect(output.stderr.text()).toBe(
      `execution ${ids.execution} accepted\nExecution infrastructure failed\n`,
    )
  })

  it('surfaces an actionable detail for an invalid exec argument', async () => {
    const jsonOutput = io()
    const jsonExit = await runExecutionCommand(
      ['--json', '--frobnicate', '--', 'tool'],
      () => target(),
      jsonOutput,
    )
    expect(jsonExit).toBe(125)
    expect(JSON.parse(jsonOutput.stdout.text())).toMatchObject({
      outcome: 'infrastructure_error',
      error: { code: 'EXECUTION_ARGUMENT_INVALID', message: expect.any(String) },
    })

    const humanOutput = io()
    const humanExit = await runExecutionCommand(
      ['--bogus', '--', 'tool'],
      () => target(),
      humanOutput,
    )
    expect(humanExit).toBe(125)
    expect(humanOutput.stderr.text()).toContain('Unknown exec option')
  })

  it('answers a malformed Session ID with INVALID_SPEC and exit 1', async () => {
    const output = io()
    const exitCode = await runExecutionCommand(
      ['--json', '--session', 'ses_nope', '--', 'tool'],
      () => target(),
      output,
    )

    expect(exitCode).toBe(1)
    expect(JSON.parse(output.stdout.text())).toMatchObject({
      outcome: 'infrastructure_error',
      error: { code: 'INVALID_SPEC', message: INVALID_SESSION_ID_MESSAGE },
    })
  })

  it('keeps the generic unexplained envelope for an untyped resolution failure', async () => {
    const output = io()
    const exitCode = await runExecutionCommand(
      ['--json', '--', 'tool'],
      () => Promise.reject(new Error('raw provider failure with sensitive details')),
      output,
    )
    expect(exitCode).toBe(125)
    expect(JSON.parse(output.stdout.text())).toEqual({
      schemaVersion: 1,
      kind: 'result',
      outcome: 'infrastructure_error',
    })
    expect(output.stderr.text()).toBe('')
  })

  it('first interrupt requests cancellation and returns the typed cancelled outcome', async () => {
    const output = io()
    const interrupts = new TestInterrupts()
    const execution = new FakeProviderExecution({ sessionIdForSandbox: () => ids.session })
    let started = false
    const execute = execution.execute.bind(execution)
    execution.execute = async (...args: Parameters<typeof execute>) => {
      const handle = await execute(...args)
      started = true
      return handle
    }
    const running = runExecutionCommand(
      ['--json', '--', process.execPath, '-e', 'setInterval(() => {}, 1000)'],
      () => target(execution),
      output,
      { interrupts },
    )
    while (!started) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    interrupts.fire()
    expect(await running).toBe(130)
    expect(JSON.parse(output.stdout.text())).toMatchObject({ outcome: 'cancelled' })
  })

  it('holds a Ctrl-C during the start request and cancels once the run exists', async () => {
    const output = io()
    const interrupts = new TestInterrupts()
    let releaseStart!: () => void
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve
    })
    let rejectEvents!: (error: unknown) => void
    const eventsEnd = new Promise<never>((_, reject) => {
      rejectEvents = reject
    })
    let executeCalled = false
    const cancel = vi.fn(async () => {
      rejectEvents(new Error('aborted locally'))
      return {} as Operation
    })
    const provider = {
      exec: {
        execute: async (context: OperationContext): Promise<ExecHandle> => {
          executeCalled = true
          await startGate
          async function* events() {
            await eventsEnd
            // The stream ends without an event.
            yield* []
          }
          return {
            execution: {
              id: ids.execution,
              operationId: context.operationId,
              sandboxId: ids.sandbox,
              command: { mode: 'argv', argv: ['tool'] },
              status: 'running',
              result: null,
              createdAt: session.createdAt,
              startedAt: session.createdAt,
              completedAt: null,
            },
            events: events(),
            result: new Promise(() => {}),
          }
        },
        cancel,
      },
    } as unknown as SandboxProvider
    const running = runExecutionCommand(
      ['--json', '--', 'tool'],
      () => ({ ...target(), provider }),
      output,
      { interrupts },
    )
    while (!executeCalled) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    // The handler exists while the start request is still in flight.
    expect(interrupts.listener).toBeDefined()
    interrupts.fire()
    releaseStart()
    expect(await running).toBe(130)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('cancels before starting when Ctrl-C lands before the start request is sent', async () => {
    const output = io()
    const interrupts = new TestInterrupts()
    const execute = vi.fn()
    const provider = { exec: { execute, cancel: vi.fn() } } as unknown as SandboxProvider
    const result = await runExecutionCommandResult(
      ['--json', '--', 'tool'],
      () => {
        interrupts.fire()
        return { ...target(), provider }
      },
      output,
      { interrupts },
    )
    expect(result).toMatchObject({ started: false, exitCode: 130 })
    expect(execute).not.toHaveBeenCalled()
  })

  it('says so and does not exit 130 when the remote cancel fails', async () => {
    const output = io()
    const interrupts = new TestInterrupts()
    let rejectEvents!: (error: unknown) => void
    const eventsEnd = new Promise<never>((_, reject) => {
      rejectEvents = reject
    })
    let started = false
    const provider = {
      exec: {
        execute: async (context: OperationContext): Promise<ExecHandle> => {
          async function* events() {
            await eventsEnd
            // The stream ends without an event.
            yield* []
          }
          started = true
          return {
            execution: {
              id: ids.execution,
              operationId: context.operationId,
              sandboxId: ids.sandbox,
              command: { mode: 'argv', argv: ['tool'] },
              status: 'running',
              result: null,
              createdAt: session.createdAt,
              startedAt: session.createdAt,
              completedAt: null,
            },
            events: events(),
            result: new Promise(() => {}),
          }
        },
        cancel: async () => {
          // The local wait is aborted, but the API refuses the cancel.
          rejectEvents(new Error('aborted locally'))
          throw new OcboxError({
            code: 'PROVIDER_UNAVAILABLE',
            message: 'The hosted service is unavailable',
            requestId: ids.request,
          })
        },
      },
    } as unknown as SandboxProvider
    const running = runExecutionCommand(['--', 'tool'], () => ({ ...target(), provider }), output, {
      interrupts,
    })
    while (!started) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    interrupts.fire()
    expect(await running).toBe(125)
    expect(output.stderr.text()).toContain('could not be cancelled on the box')
    expect(output.stderr.text()).not.toContain('Execution cancelled')
  })

  it('second interrupt returns 130 without waiting for a stuck cancellation call', async () => {
    const output = io()
    const interrupts = new TestInterrupts()
    const never = new Promise<never>(() => {})
    const execute = vi.fn(async (context: OperationContext): Promise<ExecHandle> => {
      async function* events() {
        yield {
          type: 'started' as const,
          executionId: ids.execution,
          sequence: 0,
          timestamp: session.createdAt,
        }
        await never
      }
      return {
        execution: {
          id: ids.execution,
          operationId: context.operationId,
          sandboxId: ids.sandbox,
          command: { mode: 'argv', argv: ['tool'] },
          status: 'running',
          result: null,
          createdAt: session.createdAt,
          startedAt: session.createdAt,
          completedAt: null,
        },
        events: events(),
        result: never,
      }
    })
    const provider = {
      exec: { execute, cancel: vi.fn<() => Promise<Operation>>(() => never) },
    } as unknown as SandboxProvider
    const running = runExecutionCommand(
      ['--jsonl', '--', 'tool'],
      () => ({ ...target(), provider }),
      output,
      { interrupts },
    )
    while (execute.mock.calls.length === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
    interrupts.fire()
    interrupts.fire()
    expect(await running).toBe(130)
    const lines = output.stdout
      .text()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    // The final result envelope terminates the stream; no event may follow it.
    expect(lines.at(-1)).toEqual({
      schemaVersion: 1,
      kind: 'result',
      outcome: 'cancelled',
    })
    expect(lines.filter((line) => line['kind'] === 'event')).toHaveLength(1)
  })

  it('surfaces the honest structured result for a started remote run', async () => {
    const output = io()
    const result = await runExecutionCommandResult(
      ['--json', '--', process.execPath, '-e', 'process.exit(2)'],
      () => target(),
      output,
    )
    expect(result.started).toBe(true)
    expect(result.exitCode).toBe(2)
    expect(result.outcome.kind).toBe('remote_result')
  })

  it('maps a bounded --timeout remote run to a timeout outcome (F7)', async () => {
    const output = io()
    const result = await runExecutionCommandResult(
      ['--timeout', '100', '--', process.execPath, '-e', 'setInterval(() => {}, 1000)'],
      () => target(),
      output,
    )
    expect(result.started).toBe(true)
    expect(result.outcome.kind).toBe('timeout')
    expect(result.exitCode).toBe(124)
  })

  it('marks a pre-start failure started:false while keeping the honest exit code', async () => {
    const output = io()
    const result = await runExecutionCommandResult(
      ['--json', '--', 'tool'],
      () => {
        throw new OcboxError({
          code: 'ENVIRONMENT_NOT_FOUND',
          message: 'Session was not found',
          requestId: ids.request,
        })
      },
      output,
      { failClosedBeforeStart: true },
    )
    expect(result.started).toBe(false)
    expect(result.exitCode).toBe(125)
    expect(result.outcome.kind).toBe('infrastructure_error')
  })

  /**
   * A launch that never reaches the command writes no `started` event: the
   * hosted start answers at acceptance and the box then refuses the dispatch.
   * The human line is what names the execution ID the run's own error tells the
   * user to pass to `ocbox cancel`, so it must be written at acceptance, not
   * gated on an event that will never come (OCB-A51).
   */
  it('announces the accepted execution ID even when the launch never starts and the cancel fails', async () => {
    const output = io()
    const interrupts = new TestInterrupts()
    let rejectEvents!: (error: unknown) => void
    const eventsEnd = new Promise<never>((_, reject) => {
      rejectEvents = reject
    })
    let started = false
    const provider = {
      exec: {
        execute: async (context: OperationContext): Promise<ExecHandle> => {
          started = true
          async function* events() {
            await eventsEnd
            yield* []
          }
          return {
            execution: {
              id: ids.execution,
              operationId: context.operationId,
              sandboxId: ids.sandbox,
              command: { mode: 'argv', argv: ['tool'] },
              status: 'running',
              result: null,
              createdAt: session.createdAt,
              startedAt: session.createdAt,
              completedAt: null,
            },
            events: events(),
            result: new Promise(() => {}),
          }
        },
        cancel: async () => {
          rejectEvents(new Error('aborted locally'))
          throw new OcboxError({
            code: 'PROVIDER_UNAVAILABLE',
            message: 'The hosted service is unavailable',
            requestId: ids.request,
          })
        },
      },
    } as unknown as SandboxProvider
    const running = runExecutionCommand(['--', 'tool'], () => ({ ...target(), provider }), output, {
      interrupts,
      resolveExecutionId: async () => 'exec_hosted_123',
    })
    while (!started) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
    interrupts.fire()
    expect(await running).toBe(125)
    // The documented line, with the hosted ID cancel accepts, then the safe
    // message that tells the user to run `ocbox cancel`.
    expect(output.stderr.text()).toBe(
      'execution exec_hosted_123 accepted\n' +
        'Stopped waiting, but the command could not be cancelled on the box and may still be running; run `ocbox cancel` to try again.\n',
    )
    expect(output.stdout.text()).toBe('')
  })

  it('writes the human accepted line exactly once when the started event arrives first', async () => {
    const output = io()
    const exitCode = await runExecutionCommand(
      ['--', process.execPath, '-e', 'process.stdout.write("program bytes")'],
      () => target(),
      output,
      { resolveExecutionId: async () => 'exec_hosted_123' },
    )
    expect(exitCode).toBe(0)
    expect(output.stdout.text()).toBe('program bytes')
    expect(output.stderr.text()).toBe('execution exec_hosted_123 accepted\n')
  })
})
