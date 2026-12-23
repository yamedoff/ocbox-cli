import { z } from 'zod'
import { ExecutionIdSchema, OperationIdSchema, SandboxIdSchema } from './ids.js'
import { SandboxPathSchema } from './remote-path.js'
import { UtcTimestampSchema } from './timestamps.js'

const EXEC_ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

/** Non-secret execution settings. Secret references travel through a separate provider channel. */
export const ExecEnvironmentSchema = z
  .record(
    z.string().regex(EXEC_ENVIRONMENT_NAME),
    z
      .string()
      .max(32_768)
      .refine((value) => !value.includes('\0')),
  )
  .superRefine((environment, context) => {
    if (Object.keys(environment).length > 128) {
      context.addIssue({ code: 'custom', message: 'Too many execution environment settings' })
    }
  })

export const StructuredArgvCommandSchema = z
  .strictObject({
    mode: z.literal('argv'),
    argv: z
      .array(
        z
          .string()
          .max(32_768)
          .refine((value) => !value.includes('\0')),
      )
      .min(1)
      .max(4_096)
      .readonly(),
  })
  .superRefine((command, context) => {
    if ((command.argv[0] ?? '').trim().length === 0) {
      context.addIssue({ code: 'custom', path: ['argv', 0], message: 'Executable cannot be empty' })
    }
  })

export const ShellCommandSchema = z.strictObject({
  mode: z.literal('shell'),
  shell: z
    .string()
    .min(1)
    .max(1_048_576)
    .refine((value) => value.trim().length > 0)
    .refine((value) => !value.includes('\0')),
})

export const ExecCommandSchema = z.discriminatedUnion('mode', [
  StructuredArgvCommandSchema,
  ShellCommandSchema,
])

/** A file the box writes just before the command; `base` is the version it may replace. */
export const ExecFileSchema = z.strictObject({
  path: z.string().min(1).max(4_096),
  content: z.instanceof(Uint8Array),
  mode: z.union([z.literal(420), z.literal(493)]),
  /** The SHA-256 the box should hold now, or null for a file that should not exist yet. */
  base: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
})

export const ExecRequestSchema = z.strictObject({
  sandboxId: SandboxIdSchema,
  command: ExecCommandSchema,
  workingDirectory: SandboxPathSchema.nullable(),
  timeoutMilliseconds: z.number().int().positive().safe().nullable(),
  environment: ExecEnvironmentSchema,
  files: z.array(ExecFileSchema).min(1).max(50).readonly().exactOptional(),
})

export const ExecResultSchema = z
  .strictObject({
    exitCode: z.number().int().min(0).max(255),
    stdout: z.instanceof(Uint8Array),
    stderr: z.instanceof(Uint8Array),
    timedOut: z.boolean(),
    cancelled: z.boolean(),
    signal: z.string().min(1).max(128).nullable(),
    startedAt: UtcTimestampSchema,
    completedAt: UtcTimestampSchema,
    /**
     * True when the execution output exceeded what the provider retained, so
     * the streamed bytes are a prefix of what the command produced. Providers
     * that keep everything (the fake provider's local helper, a non-truncating
     * server) leave it false or absent.
     */
    truncated: z.boolean().default(false),
    /** Combined bytes the command produced, when the provider reports them. */
    outputBytes: z.number().int().nonnegative().safe().optional(),
    /** Bytes of combined output the provider retained, when it enforces a limit. */
    outputLimitBytes: z.number().int().positive().safe().optional(),
  })
  .superRefine((result, context) => {
    if (result.completedAt < result.startedAt) {
      context.addIssue({ code: 'custom', message: 'Execution cannot complete before it starts' })
    }
    if (result.timedOut && result.cancelled) {
      context.addIssue({ code: 'custom', message: 'Execution cannot be timed out and cancelled' })
    }
  })

export const ExecutionStatusSchema = z.enum([
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
])

export const ExecutionSchema = z
  .strictObject({
    id: ExecutionIdSchema,
    operationId: OperationIdSchema,
    sandboxId: SandboxIdSchema,
    command: ExecCommandSchema,
    status: ExecutionStatusSchema,
    result: ExecResultSchema.nullable(),
    createdAt: UtcTimestampSchema,
    startedAt: UtcTimestampSchema.nullable(),
    completedAt: UtcTimestampSchema.nullable(),
  })
  .superRefine((execution, context) => {
    if (execution.startedAt !== null && execution.startedAt < execution.createdAt) {
      context.addIssue({ code: 'custom', message: 'Execution cannot start before creation' })
    }
    if (
      execution.completedAt !== null &&
      (execution.completedAt < execution.createdAt ||
        (execution.startedAt !== null && execution.completedAt < execution.startedAt))
    ) {
      context.addIssue({ code: 'custom', message: 'Execution completion time is out of order' })
    }

    if (execution.status === 'queued') {
      if (
        execution.startedAt !== null ||
        execution.completedAt !== null ||
        execution.result !== null
      ) {
        context.addIssue({ code: 'custom', message: 'Queued Execution cannot have terminal data' })
      }
    } else if (execution.status === 'running') {
      if (
        execution.startedAt === null ||
        execution.completedAt !== null ||
        execution.result !== null
      ) {
        context.addIssue({
          code: 'custom',
          message: 'Running Execution requires startedAt and no terminal data',
        })
      }
    } else if (execution.completedAt === null) {
      context.addIssue({ code: 'custom', message: 'Terminal Execution requires completedAt' })
    }

    if (execution.status === 'completed') {
      if (execution.startedAt === null || execution.result === null) {
        context.addIssue({
          code: 'custom',
          path: ['result'],
          message: 'Completed Execution requires start evidence and an ExecResult',
        })
      } else if (
        execution.result.startedAt !== execution.startedAt ||
        execution.result.completedAt !== execution.completedAt
      ) {
        context.addIssue({
          code: 'custom',
          path: ['result'],
          message: 'ExecResult timestamps must match its completed Execution',
        })
      }
    }
    if (execution.status !== 'completed' && execution.result !== null) {
      context.addIssue({
        code: 'custom',
        path: ['result'],
        message: 'Only completed remote execution has an ExecResult',
      })
    }
  })

const EventBaseSchema = z.strictObject({
  executionId: ExecutionIdSchema,
  sequence: z.number().int().nonnegative().safe(),
  timestamp: UtcTimestampSchema,
})

export const ExecEventSchema = z.discriminatedUnion('type', [
  EventBaseSchema.extend({ type: z.literal('started') }),
  EventBaseSchema.extend({ type: z.literal('stdout'), data: z.instanceof(Uint8Array) }),
  EventBaseSchema.extend({ type: z.literal('stderr'), data: z.instanceof(Uint8Array) }),
  EventBaseSchema.extend({ type: z.literal('completed'), result: ExecResultSchema }),
])

export interface ExecHandle {
  readonly execution: Execution
  readonly events: AsyncIterable<ExecEvent>
  readonly result: Promise<ExecResult>
  /** The provider's own ID for the execution, when it differs from the local one. */
  readonly providerExecutionId?: string
}

export type StructuredArgvCommand = z.infer<typeof StructuredArgvCommandSchema>
export type ShellCommand = z.infer<typeof ShellCommandSchema>
export type ExecCommand = z.infer<typeof ExecCommandSchema>
export type ExecRequest = z.infer<typeof ExecRequestSchema>
export type ExecFile = z.infer<typeof ExecFileSchema>
export type ExecEnvironment = z.infer<typeof ExecEnvironmentSchema>
export type ExecResult = z.infer<typeof ExecResultSchema>
export type ExecutionStatus = z.infer<typeof ExecutionStatusSchema>
export type Execution = z.infer<typeof ExecutionSchema>
export type ExecEvent = z.infer<typeof ExecEventSchema>
