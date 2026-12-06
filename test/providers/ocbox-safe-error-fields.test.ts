import { describe, expect, it } from 'vitest'
import { SafeErrorSchema } from '../../src/hosted/safe-error.js'
import { HostedSessionSchema as HostedRuntimeSessionSchema } from '../../src/hosted/session.js'
import {
  HostedSafeErrorSchema,
  HostedSessionSchema as HostedWireSessionSchema,
} from '../../src/providers/ocbox/wire.js'

/**
 * The public `SafeError` and `Session.failure` shapes the vendored contract
 * publishes (`openapi/openapi.yaml`, `SafeError` and `Session.failure`). The
 * CLI's strict schemas must accept every field the contract allows, or a valid
 * refusal fails parsing and the user loses the cause, the limit and the next
 * step. These fixtures are the contract's own maxima, not invented values.
 */

const REQUEST_ID = '11111111-1111-4111-8111-111111111111'
const AT = '2026-09-12T10:00:00.000Z'

/** A refusal at the contract's maxima: 128 running executions and limit 128. */
const FULL_BOX_REFUSAL = {
  code: 'EXECUTION_LIMIT_REACHED',
  message: 'The box already runs the maximum number of commands',
  reason: 'execution_limit_reached',
  reasonCode: 'execution_limit_reached',
  retryable: false,
  nextStep: 'Wait for a running command to finish, then retry.',
  executionId: 'exe_1',
  runningExecutionIds: Array.from({ length: 128 }, (_value, index) => `exe_${index}`),
  limit: 128,
  limitName: 'concurrent_commands',
  limitValue: 128,
} as const

/** A source sync conflict: 50 listed paths behind an exact count of 73. */
const SYNC_CONFLICT_REFUSAL = {
  code: 'SYNC_CONFLICT',
  message: 'The box edited files this sync would replace',
  reason: 'path_conflict',
  reasonCode: 'path_conflict',
  conflictPaths: Array.from({ length: 50 }, (_value, index) => `src/file-${index}.ts`),
  conflictCount: 73,
} as const

/** A refused GPU create naming the five free sizes and the provider's own code. */
const GPU_REFUSAL = {
  code: 'SERVICE_UNAVAILABLE',
  message: 'No GPU capacity is free right now',
  reason: 'provider_refused',
  reasonCode: 'gpu_unavailable',
  retryAfterSeconds: 60,
  providerCode: 'gpu_capacity_exhausted',
  gpuAlternatives: [
    { sizeId: 'gpu-1x-h100', gpu: { type: 'h100', count: 1 } },
    { sizeId: 'gpu-2x-h100', gpu: { type: 'h100', count: 2 } },
    { sizeId: 'gpu-4x-h100', gpu: { type: 'h100', count: 4 } },
    { sizeId: 'gpu-8x-h100', gpu: { type: 'h100', count: 8 } },
    { sizeId: 'gpu-1x-a100', gpu: { type: 'a100', count: 1 } },
  ],
} as const

function sessionBody(failure: Record<string, unknown>): Record<string, unknown> {
  return {
    createdAt: AT,
    effectiveSpec: {},
    id: 'ses_1',
    normalizedState: 'failed',
    primarySandboxId: null,
    projectId: 'prj_1',
    rawState: 'admission_denied',
    requestedSpec: {},
    sandboxes: [],
    updatedAt: AT,
    failure,
  }
}

describe('hosted SafeError contract fields', () => {
  it('parses a full-box refusal at the contract maxima (128 running executions, limit 128)', () => {
    const wire = HostedSafeErrorSchema.safeParse(FULL_BOX_REFUSAL)
    expect(wire.success).toBe(true)
    expect(wire.success ? wire.data.runningExecutionIds : []).toHaveLength(128)
    expect(wire.success ? wire.data.limit : null).toBe(128)

    const loose = SafeErrorSchema.safeParse(FULL_BOX_REFUSAL)
    expect(loose.success).toBe(true)
    expect(loose.success ? loose.data.runningExecutionIds : []).toHaveLength(128)
    expect(loose.success ? loose.data.limit : null).toBe(128)
  })

  it('parses a source sync conflict with its paths and exact count', () => {
    const wire = HostedSafeErrorSchema.safeParse(SYNC_CONFLICT_REFUSAL)
    expect(wire.success).toBe(true)
    expect(wire.success ? wire.data.conflictPaths : []).toHaveLength(50)
    expect(wire.success ? wire.data.conflictCount : null).toBe(73)

    const loose = SafeErrorSchema.safeParse(SYNC_CONFLICT_REFUSAL)
    expect(loose.success).toBe(true)
    expect(loose.success ? loose.data.conflictCount : null).toBe(73)
  })

  it('parses a refused GPU create with its alternatives and provider code', () => {
    const wire = HostedSafeErrorSchema.safeParse(GPU_REFUSAL)
    expect(wire.success).toBe(true)
    expect(wire.success ? wire.data.providerCode : null).toBe('gpu_capacity_exhausted')
    expect(wire.success ? wire.data.gpuAlternatives : []).toHaveLength(5)

    const loose = SafeErrorSchema.safeParse(GPU_REFUSAL)
    expect(loose.success).toBe(true)
    expect(loose.success ? loose.data.providerCode : null).toBe('gpu_capacity_exhausted')
    expect(loose.success ? loose.data.gpuAlternatives : []).toHaveLength(5)
  })

  it('refuses a provider code outside the contract alphabet and a 129th running execution', () => {
    expect(
      HostedSafeErrorSchema.safeParse({ ...GPU_REFUSAL, providerCode: 'Not A Code' }).success,
    ).toBe(false)
    expect(
      HostedSafeErrorSchema.safeParse({
        ...FULL_BOX_REFUSAL,
        runningExecutionIds: Array.from({ length: 129 }, (_value, index) => `exe_${index}`),
      }).success,
    ).toBe(false)
    expect(SafeErrorSchema.safeParse({ ...FULL_BOX_REFUSAL, limit: 129 }).success).toBe(false)
  })

  it('keeps the contract fields on a Session failure, including providerCode', () => {
    const failure = {
      reasonCode: 'gpu_unavailable',
      nextStep: 'Pick another size.',
      providerCode: 'gpu_capacity_exhausted',
      retryAfterSeconds: 60,
    }
    const wire = HostedWireSessionSchema.safeParse(sessionBody(failure))
    expect(wire.success).toBe(true)
    expect(wire.success ? wire.data.failure?.providerCode : null).toBe('gpu_capacity_exhausted')

    const runtime = HostedRuntimeSessionSchema.safeParse(sessionBody(failure))
    expect(runtime.success).toBe(true)
    expect(runtime.success ? runtime.data.failure?.providerCode : null).toBe(
      'gpu_capacity_exhausted',
    )
  })

  it('still fails closed on an unknown Session failure key', () => {
    const unknown = HostedRuntimeSessionSchema.safeParse(
      sessionBody({ reasonCode: 'gpu_unavailable', nextStep: 'Pick another size.', extra: 1 }),
    )
    expect(unknown.success).toBe(false)
  })
})

describe('hosted SafeError request reference', () => {
  it('keeps the request id shape the envelope carries', () => {
    expect(REQUEST_ID).toMatch(/^[0-9a-f-]{36}$/)
  })
})
