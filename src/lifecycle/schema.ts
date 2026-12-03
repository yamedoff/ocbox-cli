import { z } from 'zod'
import {
  OperationIdSchema,
  OperationSchema,
  ProjectIdSchema,
  SandboxIdSchema,
  SandboxSchema,
  SandboxSpecSchema,
  SessionIdSchema,
  SessionSchema,
} from '../contracts.js'

/**
 * The hosted create request exactly as it was first sent, in the contract's
 * own units (cpu as cores in a string, memory in MiB, size and lifetime as
 * named). The server treats a create key and its body as one identity: a
 * retry with the same key must carry the same body, or it is refused with
 * IDEMPOTENCY_CONFLICT. Storing the sent body lets a resumed create replay
 * the first request byte for byte even when the config or flags changed.
 */
export const HostedCreateBodySchema = z.strictObject({
  // The body is stored and re-sent verbatim, so its values are kept loose
  // (the exact JSON the first send carried) and only their shape is fixed.
  // The non-optional-undefined shape matches the generated request type the
  // body is handed to, so a stored body goes back on the wire unchanged.
  requestedSpec: z
    .strictObject({
      lifetimeSeconds: z.number().finite().optional(),
      gpuType: z.string().optional(),
      gpuCount: z.number().finite().optional(),
      sizeId: z.string().optional(),
      diskGib: z.number().finite().optional(),
      cpu: z.string().optional(),
      image: z.string().optional(),
      memory: z.string().optional(),
      region: z.string().optional(),
      runtime: z.string().optional(),
    })
    .optional(),
  secretReferenceIds: z.array(z.string().min(1)).optional(),
})
export type HostedCreateBody = z.infer<typeof HostedCreateBodySchema>

/**
 * One create send: the exact hosted body and how many times it has been sent
 * under its key. A send past the first is a replay, so its definite refusal is
 * the key's own answer (the hosted create answers a journal hit with the first
 * send's Session, never a fresh verdict).
 */
export const PendingCreateBodySchema = z.strictObject({
  body: HostedCreateBodySchema,
  /** Counted before each send; more than one means the current send is a replay. */
  sends: z.number().int().positive().safe(),
  /**
   * How many attempts ended without a definite answer (a lost answer or a
   * 5xx). A create that can never be answered stops being resumable after a
   * bounded count instead of being replayed forever. Absent on records
   * written before this ceiling existed, which start counting at zero.
   */
  resumes: z.number().int().nonnegative().safe().optional(),
  /** When the first send was attempted, so a stale intent can expire by age. */
  firstSentAt: z.string().min(1).optional(),
  /** A hosted Session id an earlier attempt saw, so a later message can name it. */
  hostedSessionId: z.string().min(1).optional(),
})
export type PendingCreateBody = z.infer<typeof PendingCreateBodySchema>

/** Non-secret hosted identity mapping, stored under the lifecycle project lock. */
export const HostedSandboxMappingSchema = z.strictObject({
  localId: SandboxIdSchema,
  localSessionId: SessionIdSchema,
  localProjectId: ProjectIdSchema,
  hostedSessionId: z.string().min(1),
  hostedSandboxId: z.string().min(1).optional(),
  lastExecutionId: z.string().min(1).optional(),
  /** The CLI-facing execution ID `exec` printed for the same hosted execution. */
  lastLocalExecutionId: z.string().min(1).optional(),
  /**
   * The most recent hosted Operation this mapping's Session ran, paired with
   * the local Operation that started it. `ocbox ls --json` prints the hosted
   * ID so `ocbox operation get` receives an ID the API accepts, and the pair
   * keeps a printout from naming an earlier Operation's hosted ID.
   */
  lastHostedOperation: z
    .strictObject({
      localOperationId: OperationIdSchema,
      hostedOperationId: z.string().min(1),
    })
    .optional(),
  spec: SandboxSpecSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  stale: z.boolean().default(false),
  deleted: z.boolean().default(false),
})
export type HostedSandboxMapping = z.infer<typeof HostedSandboxMappingSchema>

/** Durable CLI-owned lifecycle state. Provider resources are stored separately. */
export const LifecycleProjectStateSchema = z.strictObject({
  schemaVersion: z.literal(1),
  projectId: ProjectIdSchema,
  activeSessionId: SessionIdSchema.nullable(),
  sessions: z.record(SessionIdSchema, SessionSchema),
  sandboxes: z.record(SandboxIdSchema, SandboxSchema),
  operations: z.record(OperationIdSchema, OperationSchema),
  operationAttempts: z.record(OperationIdSchema, z.number().int().positive().safe()),
  hostedMappings: z
    .record(z.string(), z.record(SandboxIdSchema, HostedSandboxMappingSchema))
    .default({}),
  lastFakeExecutions: z.record(SandboxIdSchema, z.string().min(1)).default({}),
  pendingCreateSpecs: z.record(OperationIdSchema, SandboxSpecSchema),
  /**
   * The hosted create request sent for an Operation, kept until the create
   * reaches a terminal answer. A create that lost its answer is resumed by
   * replaying this body under the same key; a record written before this
   * field existed has none, and falls back to the older spec match.
   */
  pendingCreateBodies: z.record(OperationIdSchema, PendingCreateBodySchema).default({}),
})

export type LifecycleProjectState = z.infer<typeof LifecycleProjectStateSchema>

export function emptyLifecycleProjectState(
  projectId: LifecycleProjectState['projectId'],
): LifecycleProjectState {
  return {
    schemaVersion: 1,
    projectId,
    activeSessionId: null,
    sessions: {},
    sandboxes: {},
    operations: {},
    operationAttempts: {},
    pendingCreateSpecs: {},
    pendingCreateBodies: {},
    hostedMappings: {},
    lastFakeExecutions: {},
  }
}
