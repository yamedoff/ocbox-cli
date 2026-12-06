import { z } from 'zod'

/**
 * Runtime schemas for the pinned hosted `/v1` wire contract. The generated
 * client returns `unknown` bodies, so the hosted adapter validates the exact
 * shapes it consumes before mapping them onto the provider-neutral contracts.
 * These schemas mirror `openapi/openapi.yaml`; they never cross into the
 * private provider SDK boundary.
 */

/**
 * The provider's own closed code, when a refusal names one: a bounded token,
 * never provider text. The contract closes it to `^[a-z0-9_:.-]{1,64}$`, so a
 * value outside that alphabet is contract drift rather than a provider message.
 */
const HostedProviderCodeSchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9_:.-]{1,64}$/)

/** One GPU size a refusal names as free right now (the contract's `GpuAlternative`). */
export const HostedGpuAlternativeSchema = z
  .strictObject({
    sizeId: z.string().min(1).max(64),
    gpu: z
      .strictObject({
        type: z.string().max(64),
        count: z.number().int().min(1),
      })
      .readonly(),
  })
  .readonly()

export const HostedSafeErrorSchema = z
  .strictObject({
    code: z.string().min(1).max(64),
    message: z.string().min(1).max(1024),
    reason: z.string().optional(),
    reasonCode: z.string().max(128).optional(),
    retryable: z.boolean().optional(),
    retryAfterSeconds: z.number().int().min(0).optional(),
    nextStep: z.string().max(1024).optional(),
    executionId: z.string().max(128).optional(),
    // The contract allows 128 concurrent commands, so a full box's refusal can
    // name 17–128 running executions; the older 16 cap made it unparsable.
    runningExecutionIds: z.array(z.string().max(128)).max(128).readonly().optional(),
    limit: z.number().int().min(1).max(128).optional(),
    limitName: z.string().max(128).optional(),
    limitValue: z.number().int().min(1).optional(),
    planId: z.string().max(128).optional(),
    snapshotId: z.string().max(128).optional(),
    // A source sync conflict names the box-edited files it would replace; the
    // list may be shorter than the exact count.
    conflictPaths: z.array(z.string().max(4096)).max(50).readonly().optional(),
    conflictCount: z.number().int().min(1).optional(),
    // A refused GPU create names the sizes free right now, at most five.
    gpuAlternatives: z.array(HostedGpuAlternativeSchema).max(5).readonly().optional(),
    providerCode: HostedProviderCodeSchema.optional(),
  })
  .readonly()

export const HostedErrorEnvelopeSchema = z
  .strictObject({
    error: HostedSafeErrorSchema,
    requestId: z.string().min(1).max(128),
  })
  .readonly()

export const HostedResourceLinkSchema = z
  .strictObject({
    type: z.enum(['project', 'environment', 'session', 'execution', 'sourceManifest', 'preview']),
    id: z.string().min(1),
  })
  .readonly()

export const HostedOperationStateSchema = z.enum([
  'pending',
  'running',
  'succeeded',
  'cancelled',
  'failed',
])

export const HostedOperationSchema = z
  .strictObject({
    id: z.string().min(1),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    kind: z.string().min(1).max(64),
    projectId: z.string().min(1).nullable(),
    sessionId: z.string().min(1).nullable(),
    state: HostedOperationStateSchema,
    progress: z.number().int().min(0).max(100),
    requestId: z.string().min(1).max(128),
    error: HostedSafeErrorSchema.nullable(),
    resource: HostedResourceLinkSchema.nullable(),
    /**
     * How long the server would like the client to wait before the next poll,
     * when it names one. Optional and additive: the vendored contract does not
     * publish it yet, and an Operation without it keeps the client's cadence.
     */
    pollAfterMilliseconds: z.number().int().nonnegative().max(60_000).optional(),
  })
  .readonly()

export const HostedOperationPageSchema = z
  .strictObject({
    data: z.array(HostedOperationSchema).readonly(),
    nextCursor: z.string().nullable(),
  })
  .readonly()

export const HostedSandboxBindingSchema = z
  .strictObject({
    ordinal: z.number().int().min(0),
    role: z.literal('primary'),
    active: z.boolean(),
    state: z.enum(['running', 'stopped', 'destroyed']),
    sandboxId: z.string().min(1),
    boundAt: z.string().min(1),
    releasedAt: z.string().min(1).nullable(),
  })
  .readonly()

export const HostedSessionSchema = z
  .strictObject({
    id: z.string().min(1),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    projectId: z.string().min(1),
    requestedSpec: z.record(z.string(), z.unknown()),
    effectiveSpec: z.record(z.string(), z.unknown()),
    normalizedState: z.enum([
      'created',
      'provisioning',
      'starting',
      'running',
      'pausing',
      'paused',
      'stopping',
      'stopped',
      'destroying',
      'destroyed',
      'failed',
    ]),
    rawState: z.string().min(1),
    sandboxes: z.array(HostedSandboxBindingSchema).readonly(),
    primarySandboxId: z.string().min(1).nullable(),
    // `.exactOptional()` on the object keeps `failure?: {…}` without `| undefined`
    // (matching the generated contract under `exactOptionalPropertyTypes`), and
    // the field-level kind keeps each inner limit field optional too.
    failure: z
      .strictObject({
        reasonCode: z.string().min(1),
        nextStep: z.string().min(1),
        limitName: z.string().max(128).exactOptional(),
        limitValue: z.number().int().min(1).exactOptional(),
        retryAfterSeconds: z.number().int().min(0).exactOptional(),
        // The provider's own closed code, when the refusal names one. A GPU
        // capacity refusal carries `gpu_capacity_exhausted` here while its
        // `reasonCode` reads `gpu_unavailable`, so the cause stays readable.
        providerCode: HostedProviderCodeSchema.exactOptional(),
      })
      .readonly()
      .exactOptional(),
  })
  .readonly()

export const HostedExecutionStateSchema = z.enum([
  'pending',
  'running',
  'completed',
  'cancelled',
  'failed',
])

export const HostedExecutionSchema = z
  .strictObject({
    id: z.string().min(1),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    sessionId: z.string().min(1),
    sandboxId: z.string().min(1).nullable(),
    state: HostedExecutionStateSchema,
    command: z.string().min(1).max(8_192),
    exitCode: z.number().int().nullable(),
    // `timeout` is a command its own --timeout-seconds stopped (exit 124). The server
    // documents it next to `command` and `infrastructure`; rejecting it turned a timed-out
    // command into exit 125 on the boxes that report it this way (OCB-K5).
    failureKind: z.enum(['command', 'timeout', 'infrastructure']).nullable(),
    failure: HostedSafeErrorSchema.nullable(),
    // An unresolved launch holds the workspace; it is not a terminal outcome.
    hold: HostedSafeErrorSchema.exactOptional(),
    truncated: z.boolean(),
    outputBytes: z.number().int().min(0),
    outputLimitBytes: z.number().int().min(1),
  })
  .readonly()

export const HostedExecutionEventKindSchema = z.enum([
  'started',
  'stdout',
  'stderr',
  'progress',
  'completed',
  'failed',
  'cancelled',
])

export const HostedExecutionEventSchema = z
  .strictObject({
    sequence: z.number().int().min(0),
    at: z.string().min(1),
    kind: HostedExecutionEventKindSchema,
    stream: z.enum(['stdout', 'stderr']).nullable(),
    message: z.string().max(8_192),
  })
  .readonly()

export const HostedExecutionEventPageSchema = z
  .strictObject({
    data: z.array(HostedExecutionEventSchema).readonly(),
    nextCursor: z.string().nullable(),
  })
  .readonly()

export const HostedCommandResultSchema = z
  .strictObject({
    kind: z.literal('command'),
    exitCode: z.number().int(),
    stdout: z.string(),
    stderr: z.string(),
    truncated: z.boolean(),
    outputBytes: z.number().int().min(0),
    outputLimitBytes: z.number().int().min(1),
    encoding: z
      .strictObject({
        stdout: z.enum(['utf-8', 'utf-8-lossy']),
        stderr: z.enum(['utf-8', 'utf-8-lossy']),
      })
      .readonly(),
  })
  .readonly()

export const HostedInfrastructureResultSchema = z
  .strictObject({
    kind: z.literal('infrastructure'),
    error: HostedSafeErrorSchema,
  })
  .readonly()

// A cancelled result may carry the output the command had produced before it was stopped.
export const HostedCancelledResultSchema = z
  .strictObject({
    kind: z.literal('cancelled'),
    stdout: z.string().optional(),
    stderr: z.string().optional(),
    truncated: z.boolean().optional(),
    outputBytes: z.number().int().min(0).optional(),
    outputLimitBytes: z.number().int().min(1).optional(),
    encoding: z
      .strictObject({
        stdout: z.enum(['utf-8', 'utf-8-lossy']),
        stderr: z.enum(['utf-8', 'utf-8-lossy']),
      })
      .readonly()
      .optional(),
  })
  .readonly()

export const HostedExecutionResultSchema = z.discriminatedUnion('kind', [
  HostedCommandResultSchema,
  HostedInfrastructureResultSchema,
  HostedCancelledResultSchema,
])

export type HostedSafeError = z.infer<typeof HostedSafeErrorSchema>
export type HostedGpuAlternative = z.infer<typeof HostedGpuAlternativeSchema>
export type HostedErrorEnvelope = z.infer<typeof HostedErrorEnvelopeSchema>
export type HostedResourceLink = z.infer<typeof HostedResourceLinkSchema>
export type HostedOperationState = z.infer<typeof HostedOperationStateSchema>
export type HostedOperation = z.infer<typeof HostedOperationSchema>
export type HostedOperationPage = z.infer<typeof HostedOperationPageSchema>
export type HostedSandboxBinding = z.infer<typeof HostedSandboxBindingSchema>
export type HostedSession = z.infer<typeof HostedSessionSchema>
export type HostedExecutionState = z.infer<typeof HostedExecutionStateSchema>
export type HostedExecution = z.infer<typeof HostedExecutionSchema>
export type HostedExecutionEventKind = z.infer<typeof HostedExecutionEventKindSchema>
export type HostedExecutionEvent = z.infer<typeof HostedExecutionEventSchema>
export type HostedExecutionEventPage = z.infer<typeof HostedExecutionEventPageSchema>
export type HostedCommandResult = z.infer<typeof HostedCommandResultSchema>
export type HostedInfrastructureResult = z.infer<typeof HostedInfrastructureResultSchema>
export type HostedCancelledResult = z.infer<typeof HostedCancelledResultSchema>
export type HostedExecutionResult = z.infer<typeof HostedExecutionResultSchema>

export function isTerminalOperationState(state: HostedOperationState): boolean {
  return state === 'succeeded' || state === 'cancelled' || state === 'failed'
}

export function isTerminalExecutionState(state: HostedExecutionState): boolean {
  return state === 'completed' || state === 'cancelled' || state === 'failed'
}
