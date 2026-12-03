import { describe, expect, it } from 'vitest'
import {
  MemoryOperationCheckpointStore,
  cancelHostedOperation,
  waitForHostedOperation,
} from '../../src/providers/ocbox/operations.js'
import { OcboxError } from '../../src/errors/index.js'
import { errorResponse, hostedOperationFixture, jsonResponse, seededApi } from './doubles.js'

const REQUEST_ID = '11111111-1111-4111-8111-111111111111'
const CANCEL_KEY = 'cancel-key-0123456789-abcd'

describe('hosted operation waiter', () => {
  it('grows the healthy wait from the base and caps it near a second', async () => {
    let calls = 0
    let elapsed = 0
    const sleeps: number[] = []
    const { api } = await seededApi(async () =>
      jsonResponse(
        hostedOperationFixture({
          kind: 'session_create',
          state: ++calls === 12 ? 'succeeded' : 'running',
        }),
      ),
    )
    await waitForHostedOperation(api, 'op_hosted_1', {
      healthyPollMilliseconds: 125,
      healthyPollMaxMilliseconds: 1000,
      now: () => elapsed,
      random: () => 0,
      sleep: async (ms: number) => {
        sleeps.push(ms)
        elapsed += ms
      },
    })
    expect(calls).toBe(12)
    // 125, 200, 320, 512, then the cap for every remaining wait.
    expect(sleeps).toEqual([125, 200, 320, 512, 819, 1000, 1000, 1000, 1000, 1000, 1000])
    expect(Math.max(...sleeps)).toBeLessThanOrEqual(1000)
  })

  it('lets a server poll hint win over the growing cadence', async () => {
    let calls = 0
    let elapsed = 0
    const sleeps: number[] = []
    const { api } = await seededApi(async () => {
      calls += 1
      const body = hostedOperationFixture({
        kind: 'session_create',
        state: calls === 3 ? 'succeeded' : 'running',
      })
      // The contract publishes no hint field; a well-formed addition is honoured.
      return jsonResponse({ ...body, pollAfterMilliseconds: 400 })
    })
    await waitForHostedOperation(api, 'op_hosted_1', {
      healthyPollMilliseconds: 125,
      healthyPollMaxMilliseconds: 1000,
      now: () => elapsed,
      random: () => 0,
      sleep: async (ms: number) => {
        sleeps.push(ms)
        elapsed += ms
      },
    })
    // The hint is the server's own answer, so it applies to every wait here
    // rather than only after the client's base has been tried once.
    expect(sleeps).toEqual([400, 400])
  })

  it('uses eleven steady waits for twelve healthy polls at a fixed cadence', async () => {
    let calls = 0
    let elapsed = 0
    const sleeps: number[] = []
    const { api } = await seededApi(async () =>
      jsonResponse(
        hostedOperationFixture({
          kind: 'source.apply',
          state: ++calls === 12 ? 'succeeded' : 'running',
        }),
      ),
    )
    await waitForHostedOperation(api, 'op_hosted_1', {
      healthyPollMilliseconds: 1000,
      now: () => elapsed,
      random: () => 0,
      sleep: async (ms: number) => {
        sleeps.push(ms)
        elapsed += ms
      },
    })
    expect(calls).toBe(12)
    // A base equal to the ceiling cannot grow, so this stays the steady cadence.
    expect(sleeps).toEqual(Array(11).fill(1000))
    expect(elapsed).toBeLessThanOrEqual(15_000)
  })

  it.each(['network', '429', '503', 'operation hint'])(
    'resumes steady polling after %s',
    async (failure) => {
      let calls = 0
      let elapsed = 0
      const sleeps: number[] = []
      const store = new MemoryOperationCheckpointStore()
      // A network failure reaches the waiter only after the client's own two retries.
      const clientRetries = failure === 'network' ? 2 : 0
      const { api } = await seededApi(async () => {
        calls += 1
        if (failure === 'network' && calls >= 2 && calls <= 2 + clientRetries) {
          throw new TypeError('Connection interrupted')
        }
        if (calls === 2) {
          if (failure === '429') return errorResponse('RATE_LIMITED', 429, REQUEST_ID, 2)
          if (failure === '503') return errorResponse('SERVICE_UNAVAILABLE', 503, REQUEST_ID)
          return jsonResponse(
            hostedOperationFixture({
              kind: 'source.apply',
              state: 'running',
              error: { code: 'RETRY_LATER', message: 'Try later', retryAfterSeconds: 3 },
            }),
          )
        }
        return jsonResponse(
          hostedOperationFixture({
            kind: 'source.apply',
            state: calls === 4 + clientRetries ? 'succeeded' : 'running',
          }),
        )
      })
      await waitForHostedOperation(api, 'op_hosted_1', {
        healthyPollMilliseconds: 1000,
        now: () => elapsed,
        random: () => 0,
        store,
        sleep: async (ms) => {
          sleeps.push(ms)
          elapsed += ms
        },
      })
      const backoff = failure === '429' ? 2000 : failure === 'operation hint' ? 3000 : 500
      expect(sleeps).toEqual([1000, backoff, 1000])
      expect((await store.load('op_hosted_1'))?.attempt).toBe(4)
    },
  )

  it('honours cancellation during a steady wait', async () => {
    let calls = 0
    let elapsed = 0
    const controller = new AbortController()
    const { api } = await seededApi(async () => {
      calls += 1
      return jsonResponse(hostedOperationFixture({ kind: 'source.apply', state: 'running' }))
    })
    const sleeps: number[] = []
    await expect(
      waitForHostedOperation(api, 'op_hosted_1', {
        healthyPollMilliseconds: 1000,
        now: () => elapsed,
        signal: controller.signal,
        sleep: async (ms) => {
          sleeps.push(ms)
          elapsed += ms
          controller.abort()
        },
      }),
    ).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' })
    expect(sleeps).toEqual([1000])
    expect(calls).toBe(1)
  })

  it('retains exponential polling for session start', async () => {
    let calls = 0
    let elapsed = 0
    const sleeps: number[] = []
    const { api } = await seededApi(async () =>
      jsonResponse(
        hostedOperationFixture({
          kind: 'session_start',
          state: ++calls === 4 ? 'succeeded' : 'running',
        }),
      ),
    )
    await waitForHostedOperation(api, 'op_hosted_1', {
      now: () => elapsed,
      random: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms)
        elapsed += ms
      },
    })
    expect(sleeps).toEqual([250, 500, 1000])
  })

  it('polls pending operations to success and survives a CLI restart', async () => {
    let calls = 0
    const { api } = await seededApi(() => {
      calls += 1
      if (calls === 1)
        return Promise.resolve(jsonResponse(hostedOperationFixture({ state: 'running' })))
      return Promise.resolve(jsonResponse(hostedOperationFixture({ state: 'succeeded' })))
    })
    const first = await waitForHostedOperation(api, 'op_hosted_1', {
      sleep: () => Promise.resolve(),
    })
    expect(first.operation.state).toBe('succeeded')
    const { api: restarted } = await seededApi(() =>
      Promise.resolve(jsonResponse(hostedOperationFixture({ state: 'succeeded' }))),
    )
    const second = await waitForHostedOperation(restarted, 'op_hosted_1', {
      sleep: () => Promise.resolve(),
    })
    expect(second.operation.state).toBe('succeeded')
    expect(calls).toBe(2)
  })

  it('obeys 429 retry hints and enforces the deadline', async () => {
    const { api } = await seededApi(() =>
      Promise.resolve(
        errorResponse('RATE_LIMITED', 429, '11111111-1111-4111-8111-111111111111', 5),
      ),
    )
    let elapsed = 0
    const sleeps: number[] = []
    await expect(
      waitForHostedOperation(api, 'op_hosted_1', {
        deadlineMilliseconds: 6_000,
        now: () => elapsed,
        sleep: (ms) => {
          sleeps.push(ms)
          elapsed += ms
          return Promise.resolve()
        },
      }),
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' })
    expect(sleeps[0]).toBe(5000)
  })

  it('honours a header-only Retry-After while polling', async () => {
    let calls = 0
    const { api } = await seededApi(async () => {
      if (++calls === 1)
        return new Response(
          JSON.stringify({
            error: { code: 'RATE_LIMITED', message: 'Try later' },
            requestId: REQUEST_ID,
          }),
          { status: 429, headers: { 'retry-after': '2' } },
        )
      return jsonResponse(hostedOperationFixture())
    })
    const sleeps: number[] = []
    const result = await waitForHostedOperation(api, 'op_hosted_1', {
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds)
      },
    })
    expect(result.operation.state).toBe('succeeded')
    expect(sleeps).toEqual([2000])
  })

  it('maps terminal failures and cancellations losslessly', async () => {
    const { api: failedApi } = await seededApi(() =>
      Promise.resolve(
        jsonResponse(
          hostedOperationFixture({
            error: { code: 'SESSION_STATE_CONFLICT', message: 'conflict' },
            state: 'failed',
          }),
        ),
      ),
    )
    await expect(
      waitForHostedOperation(failedApi, 'op_hosted_1', { sleep: () => Promise.resolve() }),
    ).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' })
    const { api: cancelledApi } = await seededApi(() =>
      Promise.resolve(jsonResponse(hostedOperationFixture({ state: 'cancelled' }))),
    )
    await expect(
      waitForHostedOperation(cancelledApi, 'op_hosted_1', { sleep: () => Promise.resolve() }),
    ).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' })
  })

  it('keeps the limit, next step and retry hint of a refusal outside the admission list', async () => {
    // `billing_required` is an admission denial this CLI has no message for:
    // the Operation still names it, and every refusal field must survive.
    const { api } = await seededApi(() =>
      Promise.resolve(
        jsonResponse(
          hostedOperationFixture({
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: 'Box admission was refused',
              reason: 'billing_required',
              reasonCode: 'billing_required',
              retryable: false,
              limitName: 'monthly_ceiling_usd',
              limitValue: 1000,
              retryAfterSeconds: 3600,
              nextStep: 'Add credit, then retry.',
            },
            state: 'failed',
          }),
        ),
      ),
    )
    const failed = await waitForHostedOperation(api, 'op_hosted_1', {
      sleep: () => Promise.resolve(),
    }).then(
      () => null,
      (error: unknown) => error,
    )
    expect(failed).toBeInstanceOf(OcboxError)
    const error = failed as OcboxError
    expect(error.code).toBe('PROVIDER_UNAVAILABLE')
    expect(error.providerCode).toBe('SERVICE_UNAVAILABLE')
    expect(error.details).toEqual({
      operation: 'operation:session_create',
      reason: 'billing_required',
      reasonCode: 'billing_required',
      nextStep: 'Add credit, then retry.',
      limitName: 'monthly_ceiling_usd',
      limitValue: 1000,
      retryAfterSeconds: 3600,
    })
    expect(error.message).toContain('Box admission was refused')
    expect(error.message).toContain('monthly_ceiling_usd')
  })

  it('answers a refusal with the reasonCode the product catalogue names', async () => {
    // `credit_exhausted` is not in the public provider `reason` enum, so the
    // Operation carries it only as `reasonCode`.
    const { api } = await seededApi(() =>
      Promise.resolve(
        jsonResponse(
          hostedOperationFixture({
            error: {
              code: 'INSUFFICIENT_CREDITS',
              message: 'Box admission was refused for billing',
              reasonCode: 'credit_exhausted',
              retryable: false,
              nextStep: 'Add credit, then retry.',
            },
            state: 'failed',
          }),
        ),
      ),
    )
    const failed = await waitForHostedOperation(api, 'op_hosted_1', {
      sleep: () => Promise.resolve(),
    }).then(
      () => null,
      (error: unknown) => error,
    )
    expect(failed).toBeInstanceOf(OcboxError)
    const error = failed as OcboxError
    // The server code names a catalogue code, so it (and its own message) survive
    // the map instead of reading as an unexpected response.
    expect(error.code).toBe('INSUFFICIENT_CREDITS')
    expect(error).toMatchObject({
      message: 'Box admission was refused for billing',
      providerCode: 'INSUFFICIENT_CREDITS',
    })
    // biome-ignore lint/complexity/useLiteralKeys: TS4111 needs the indexed form for a record
    expect(error.details?.['reasonCode']).toBe('credit_exhausted')
    // biome-ignore lint/complexity/useLiteralKeys: TS4111 needs the indexed form for a record
    expect(error.details?.['nextStep']).toBe('Add credit, then retry.')
  })

  it('honours caller cancellation', async () => {
    const { api } = await seededApi(() =>
      Promise.resolve(jsonResponse(hostedOperationFixture({ state: 'running' }))),
    )
    const controller = new AbortController()
    controller.abort()
    await expect(
      waitForHostedOperation(api, 'op_hosted_1', {
        signal: controller.signal,
        sleep: () => Promise.resolve(),
      }),
    ).rejects.toBeInstanceOf(OcboxError)
  })

  it('rejects a failed checkpoint replay with the same mapped error as live polling', async () => {
    const store = new MemoryOperationCheckpointStore()
    const { api: live } = await seededApi(() =>
      Promise.resolve(
        jsonResponse(
          hostedOperationFixture({
            error: { code: 'SESSION_STATE_CONFLICT', message: 'conflict' },
            state: 'failed',
          }),
        ),
      ),
    )
    const liveError = await waitForHostedOperation(live, 'op_hosted_1', {
      sleep: () => Promise.resolve(),
      store,
    }).then(
      () => null,
      (error: unknown) => error,
    )
    expect(liveError).toMatchObject({
      code: 'OPERATION_CONFLICT',
      providerCode: 'SESSION_STATE_CONFLICT',
    })

    const { api: restarted } = await seededApi(() =>
      Promise.reject(new Error('restarted waiter must not hit the network')),
    )
    await expect(
      waitForHostedOperation(restarted, 'op_hosted_1', {
        sleep: () => Promise.resolve(),
        store,
      }),
    ).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' })
  })

  it('rejects a cancelled checkpoint replay without reporting success', async () => {
    const store = new MemoryOperationCheckpointStore()
    const { api: live } = await seededApi(() =>
      Promise.resolve(jsonResponse(hostedOperationFixture({ state: 'cancelled' }))),
    )
    await expect(
      waitForHostedOperation(live, 'op_hosted_1', { sleep: () => Promise.resolve(), store }),
    ).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' })

    const { api: restarted } = await seededApi(() =>
      Promise.reject(new Error('restarted waiter must not hit the network')),
    )
    await expect(
      waitForHostedOperation(restarted, 'op_hosted_1', {
        sleep: () => Promise.resolve(),
        store,
      }),
    ).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' })
  })

  it('rides out transient 500 and 502 poll failures within the deadline', async () => {
    let calls = 0
    const { api } = await seededApi(() => {
      calls += 1
      if (calls === 1) return Promise.resolve(errorResponse('INTERNAL', 500, REQUEST_ID))
      if (calls === 2) return Promise.resolve(errorResponse('BAD_GATEWAY', 502, REQUEST_ID))
      return Promise.resolve(jsonResponse(hostedOperationFixture({ state: 'succeeded' })))
    })
    const result = await waitForHostedOperation(api, 'op_hosted_1', {
      sleep: () => Promise.resolve(),
    })
    expect(result.operation.state).toBe('succeeded')
    expect(calls).toBe(3)
  })

  it('bounds transient 500 retries by the deadline instead of surfacing INTERNAL', async () => {
    let calls = 0
    const { api } = await seededApi(() => {
      calls += 1
      return Promise.resolve(errorResponse('INTERNAL', 500, REQUEST_ID))
    })
    let elapsed = 0
    await expect(
      waitForHostedOperation(api, 'op_hosted_1', {
        deadlineMilliseconds: 1000,
        now: () => elapsed,
        sleep: (milliseconds) => {
          elapsed += milliseconds
          return Promise.resolve()
        },
      }),
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' })
    expect(calls).toBeGreaterThan(1)
  })

  it('retains the latest known operation state across a retryable poll failure', async () => {
    const store = new MemoryOperationCheckpointStore()
    let calls = 0
    const { api } = await seededApi(() => {
      calls += 1
      if (calls === 1) {
        return Promise.resolve(
          jsonResponse(hostedOperationFixture({ progress: 42, state: 'running' })),
        )
      }
      return Promise.resolve(errorResponse('SERVICE_UNAVAILABLE', 503, REQUEST_ID))
    })
    let elapsed = 0
    await expect(
      waitForHostedOperation(api, 'op_hosted_1', {
        deadlineMilliseconds: 1000,
        now: () => elapsed,
        sleep: (milliseconds) => {
          elapsed += milliseconds
          return Promise.resolve()
        },
        store,
      }),
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' })

    const saved = await store.load('op_hosted_1')
    expect(saved?.state).toBe('running')
    expect(saved?.progress).toBe(42)
    expect(saved?.operation?.state).toBe('running')
  })

  it('fails fast on a non-cancellable operation instead of retrying to the deadline', async () => {
    let calls = 0
    const { api } = await seededApi(() => {
      calls += 1
      return Promise.resolve(errorResponse('OPERATION_NOT_CANCELLABLE', 409, REQUEST_ID))
    })
    await expect(cancelHostedOperation(api, 'op_hosted_1', CANCEL_KEY)).rejects.toMatchObject({
      code: 'INVALID_STATE',
      providerCode: 'OPERATION_NOT_CANCELLABLE',
    })
    expect(calls).toBe(1)
  })
})
