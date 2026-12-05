import { describe, expect, it, vi } from 'vitest'
import type {
  ExecEvent,
  ExecHandle,
  Operation,
  ProviderCapabilities,
  SandboxProvider,
} from '../../src/contracts.js'
import { parseExecArguments } from '../../src/execution/cli-arguments.js'
import { FakeProviderExecution } from '../../src/execution/fake-provider-execution.js'
import { ExecutionInfrastructureError } from '../../src/execution/exit-policy.js'
import { ExecutionContextError, ExecutionService } from '../../src/execution/service.js'
import { ids, sandbox, session } from '../contracts/test-data.js'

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

/**
 * A single-consumer async event source that holds an observable "socket": it
 * records whether its iterator was released with `return()`. After the first
 * `started` event, `next()` never settles on its own, the way a provider event
 * wait is parked on an HTTP connection until the server writes or the
 * connection closes. Releasing the iterator is the only thing that settles the
 * pending read; a released source answers later reads with `done`.
 */
function instrumentedEvents() {
  const state = { released: 0, closed: false }
  let first = true
  let resolveNext: ((result: IteratorResult<ExecEvent>) => void) | undefined
  let markParked!: () => void
  /** Resolves once the consumer is parked on a read the server has not answered. */
  const parked = new Promise<void>((resolve) => {
    markParked = resolve
  })
  const events: AsyncIterable<ExecEvent> = {
    [Symbol.asyncIterator](): AsyncIterator<ExecEvent> {
      return {
        next(): Promise<IteratorResult<ExecEvent>> {
          if (state.closed) return Promise.resolve({ done: true, value: undefined })
          if (first) {
            first = false
            return Promise.resolve({
              done: false,
              value: {
                type: 'started',
                executionId: ids.execution,
                sequence: 0,
                timestamp: session.createdAt,
              },
            })
          }
          markParked()
          return new Promise<IteratorResult<ExecEvent>>((resolve) => {
            resolveNext = resolve
          })
        },
        return(): Promise<IteratorResult<ExecEvent>> {
          state.released++
          state.closed = true
          resolveNext?.({ done: true, value: undefined })
          return Promise.resolve({ done: true, value: undefined })
        },
      }
    },
  }
  return { events, state, parked }
}

function runningHandle(
  context: Parameters<SandboxProvider['exec']['execute']>[0],
  events: AsyncIterable<ExecEvent>,
): ExecHandle {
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
    events,
    result: new Promise(() => {}),
  }
}

describe('provider-neutral execution service', () => {
  it('streams through the provider port and preserves a remote nonzero result', async () => {
    const events: string[] = []
    const run = await new ExecutionService().start(
      target(),
      parseExecArguments([
        '--jsonl',
        '--',
        process.execPath,
        '-e',
        "process.stdout.write('ok'); process.stderr.write('warn'); process.exit(23)",
      ]),
      async (event) => {
        events.push(event.type)
      },
    )
    const completion = await run.completion
    expect(completion.outcome).toMatchObject({ kind: 'remote_result', result: { exitCode: 23 } })
    expect(events[0]).toBe('started')
    expect(events.at(-1)).toBe('completed')
    expect(completion.output?.stdout.totalBytes).toBe(2)
    expect(completion.output?.stderr.totalBytes).toBe(4)
    // The fake provider's local helper streams every byte, so its result says so.
    expect(completion.output?.result.truncated).toBe(false)
    expect(completion.output?.stdout.truncated).toBe(false)
  })

  it('first interrupt requests provider cancellation and the second requests safe CLI exit', async () => {
    const run = await new ExecutionService().start(
      target(),
      parseExecArguments(['--', process.execPath, '-e', 'setInterval(() => {}, 1000)']),
      async () => {},
    )
    expect(await run.interrupt()).toBe('cancel_requested')
    expect(await run.interrupt()).toBe('force_exit')
    expect((await run.completion).outcome.kind).toBe('cancelled')
  })

  it('keeps an already-settled remote terminal result authoritative when cancellation fails', async () => {
    const execution = new FakeProviderExecution({
      sessionIdForSandbox: () => ids.session,
      rejectCancellation: true,
    })
    const run = await new ExecutionService().start(
      target(execution),
      parseExecArguments(['--', process.execPath, '-e', 'process.exit(7)']),
      async () => {},
    )
    const completion = await run.completion
    expect(await run.interrupt()).toBe('cancel_requested')
    expect(completion).toMatchObject({
      outcome: { kind: 'remote_result', result: { exitCode: 7 } },
    })
  })

  it('reports a refused remote cancellation without waiting for the event stream', async () => {
    const execute = vi.fn(
      async (context: Parameters<SandboxProvider['exec']['execute']>[0]): Promise<ExecHandle> => {
        async function* events() {
          yield {
            type: 'started' as const,
            executionId: ids.execution,
            sequence: 0,
            timestamp: session.createdAt,
          }
          await new Promise(() => {})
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
    )
    const provider = {
      exec: {
        execute,
        cancel: vi.fn().mockRejectedValue(new Error('Injected cancellation refusal')),
      },
    } as unknown as SandboxProvider
    const run = await new ExecutionService().start(
      { ...target(), provider },
      parseExecArguments(['--', 'tool']),
      async () => {},
    )

    expect(await run.interrupt()).toBe('cancel_requested')
    const timeout = new Promise<'timed_out'>((resolve) => {
      setTimeout(() => resolve('timed_out'), 100).unref()
    })
    expect(await Promise.race([run.completion, timeout])).toMatchObject({
      outcome: {
        kind: 'infrastructure_error',
        error: expect.any(ExecutionInfrastructureError),
        detail: { code: 'EXECUTION_CANCEL_FAILED' },
      },
      output: null,
    })
  })

  it('releases the provider event stream when a refused cancel ends the local wait', async () => {
    const { events, state, parked } = instrumentedEvents()
    const execute = vi.fn(
      async (context: Parameters<SandboxProvider['exec']['execute']>[0]): Promise<ExecHandle> =>
        runningHandle(context, events),
    )
    const provider = {
      exec: {
        execute,
        cancel: vi.fn().mockRejectedValue(new Error('Injected cancellation refusal')),
      },
    } as unknown as SandboxProvider
    const run = await new ExecutionService().start(
      { ...target(), provider },
      parseExecArguments(['--', 'tool']),
      async () => {},
    )
    // Deterministic (not wall-clock): the consumer is parked on a read that
    // only the provider writing or closing would answer.
    await parked
    expect(state.released).toBe(0)
    expect(await run.interrupt()).toBe('cancel_requested')
    expect(await run.completion).toMatchObject({
      outcome: {
        kind: 'infrastructure_error',
        detail: { code: 'EXECUTION_CANCEL_FAILED' },
      },
      output: null,
    })
    // The local wait is over, so the provider must be told to stop producing
    // and close the transport behind the parked read.
    expect(state.closed).toBe(true)
    expect(state.released).toBe(1)
  })

  it('does not release the event stream while a cancellation is still pending', async () => {
    const { events, state, parked } = instrumentedEvents()
    const provider = {
      exec: {
        execute: async (
          context: Parameters<SandboxProvider['exec']['execute']>[0],
        ): Promise<ExecHandle> => runningHandle(context, events),
        // A cancellation that never settles: the first interrupt neither
        // succeeds nor fails, so the local wait must stay intact.
        cancel: vi.fn(() => new Promise<Operation>(() => {})),
      },
    } as unknown as SandboxProvider
    const run = await new ExecutionService().start(
      { ...target(), provider },
      parseExecArguments(['--', 'tool']),
      async () => {},
    )
    await parked
    // The interrupt itself waits on the remote answer, so it cannot be
    // awaited here; the local wait must not be released while it is pending.
    void run.interrupt()
    for (let turn = 0; turn < 10; turn += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    expect(state.released).toBe(0)
    expect(state.closed).toBe(false)
  })

  it('classifies a disconnected event stream as infrastructure failure', async () => {
    const execute = vi.fn(
      async (context: Parameters<SandboxProvider['exec']['execute']>[0]): Promise<ExecHandle> => {
        async function* events() {
          yield {
            type: 'started' as const,
            executionId: ids.execution,
            sequence: 0,
            timestamp: session.createdAt,
          }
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
    )
    const provider = {
      exec: { execute, cancel: vi.fn<() => Promise<Operation>>() },
    } as unknown as SandboxProvider
    const run = await new ExecutionService().start(
      { ...target(), provider },
      parseExecArguments(['--', 'tool']),
      async () => {},
    )
    expect((await run.completion).outcome.kind).toBe('infrastructure_error')
  })

  it('returns a typed failure when the provider cannot start execution', async () => {
    const provider = {
      exec: { execute: vi.fn().mockRejectedValue(new Error('Bearer private-secret')) },
    } as unknown as SandboxProvider
    await expect(
      new ExecutionService().start(
        { ...target(), provider },
        parseExecArguments(['--', 'tool']),
        async () => {},
      ),
    ).rejects.toMatchObject({
      code: 'EXECUTION_INFRASTRUCTURE_ERROR',
      stage: 'provider_start',
      message: 'Execution infrastructure failed',
    })
  })

  it('classifies disagreement between the terminal event and result promise', async () => {
    const execution = new FakeProviderExecution({ sessionIdForSandbox: () => ids.session })
    const provider = {
      exec: {
        execute: async (...input: Parameters<typeof execution.execute>) => {
          const handle = await execution.execute(...input)
          return { ...handle, result: handle.result.then((value) => ({ ...value, exitCode: 99 })) }
        },
        cancel: execution.cancel.bind(execution),
      },
    } as unknown as SandboxProvider
    const run = await new ExecutionService().start(
      { ...target(), provider },
      parseExecArguments(['--', process.execPath, '-e', 'process.exit(7)']),
      async () => {},
    )
    await expect(run.completion).resolves.toMatchObject({
      outcome: {
        kind: 'infrastructure_error',
        error: expect.any(ExecutionInfrastructureError),
      },
    })
  })

  it.each([
    { session: { ...session, state: 'paused' as const }, message: /must be active/ },
    {
      sandbox: {
        ...sandbox,
        lifecycle: { ...sandbox.lifecycle, normalizedState: 'stopped' as const },
      },
      message: /ready running sandbox/,
    },
    {
      capabilities: { ...capabilities, execution: { streaming: false, cancellation: false } },
      message: /streaming execution/,
    },
    {
      capabilities: { ...capabilities, execution: { streaming: true, cancellation: false } },
      message: /execution cancellation/,
    },
    {
      session: { ...session, bindings: [] },
      message: /valid primary Sandbox/,
    },
  ])('rejects invalid context before provider mutation', async (override) => {
    const execute = vi.fn()
    const base = target()
    const attempted = new ExecutionService().start(
      { ...base, ...override, provider: { exec: { execute } } as unknown as SandboxProvider },
      parseExecArguments(['--', 'tool']),
      async () => {},
    )
    await expect(attempted).rejects.toBeInstanceOf(ExecutionContextError)
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects an explicit Session that differs from the resolved target', async () => {
    const execute = vi.fn()
    await expect(
      new ExecutionService().start(
        { ...target(), provider: { exec: { execute } } as unknown as SandboxProvider },
        parseExecArguments(['--session', '99999999-9999-4999-8999-999999999999', '--', 'tool']),
        async () => {},
      ),
    ).rejects.toThrow(/requested Session does not match/)
    expect(execute).not.toHaveBeenCalled()
  })

  // The fake execution harness runs shell mode through /bin/bash, which does
  // not exist on Windows; this host-specific case cannot exercise the service.
  it.skipIf(process.platform === 'win32')(
    'dispatches explicit shell commands when the effective specification is unobserved',
    async () => {
      // A hosted response may contain only a partial effective specification. The adapter
      // retains null rather than claiming the local requested specification was observed.
      const execution = new FakeProviderExecution({
        sessionIdForSandbox: () => ids.session,
        supportsBash: true,
      })
      const run = await new ExecutionService().start(
        {
          ...target(execution),
          sandbox: {
            ...sandbox,
            specification: { ...sandbox.specification, effective: null, effectiveObservedAt: null },
          },
        },
        parseExecArguments(['--shell', "printf '%s\\n' hi"]),
        async () => {},
      )
      const completion = await run.completion
      expect(completion.outcome).toMatchObject({ kind: 'remote_result', result: { exitCode: 0 } })
      expect(completion.output?.stdout.totalBytes).toBe(3)
    },
  )

  it('validates timeout and shell compatibility before provider mutation', async () => {
    const execute = vi.fn()
    const provider = { exec: { execute } } as unknown as SandboxProvider
    const effective = sandbox.specification.effective
    if (effective === null) throw new TypeError('Test fixture requires an effective Sandbox spec')
    await expect(
      new ExecutionService().start(
        { ...target(), provider },
        parseExecArguments(['--timeout', '10001', '--', 'tool']),
        async () => {},
      ),
    ).rejects.toThrow(/provider limit/)
    await expect(
      new ExecutionService().start(
        {
          ...target(),
          provider,
          sandbox: {
            ...sandbox,
            specification: {
              ...sandbox.specification,
              effective: { ...effective, operatingSystem: 'windows' },
            },
          },
        },
        parseExecArguments(['--shell', 'echo ok']),
        async () => {},
      ),
    ).rejects.toThrow(/Bash-compatible/)
    expect(execute).not.toHaveBeenCalled()
  })
})
