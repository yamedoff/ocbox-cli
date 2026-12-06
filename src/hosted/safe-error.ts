import { z } from 'zod'

/**
 * The public `SafeError` the running service publishes. The schema accepts the
 * current fields and ignores any field a later server adds; the values the CLI
 * renders stay bounded.
 *
 * The limits mirror the vendored contract (`openapi/openapi.yaml`,
 * `SafeError`): a box's concurrent-command limit is 128, so a refusal can name
 * up to 128 running executions and a `limit` of 128. A source sync conflict
 * names up to 50 edited files with the exact count, and a refused GPU create
 * names up to five free sizes. `providerCode` is the provider's own closed
 * token, never provider text.
 */
export const SafeErrorSchema = z.looseObject({
  code: z.string().min(1).max(64),
  message: z.string().min(1).max(1024),
  retryAfterSeconds: z.number().int().nonnegative().optional(),
  reason: z.string().min(1).max(128).optional(),
  reasonCode: z.string().min(1).max(128).optional(),
  retryable: z.boolean().optional(),
  nextStep: z.string().max(1024).optional(),
  executionId: z.string().max(128).optional(),
  runningExecutionIds: z.array(z.string().max(128)).max(128).optional(),
  limit: z.number().int().min(1).max(128).optional(),
  limitName: z.string().max(128).optional(),
  limitValue: z.number().int().min(1).optional(),
  planId: z.string().max(128).optional(),
  snapshotId: z.string().max(128).optional(),
  conflictPaths: z.array(z.string().max(4096)).max(50).optional(),
  conflictCount: z.number().int().min(1).optional(),
  gpuAlternatives: z
    .array(
      z.object({
        sizeId: z.string().min(1).max(64),
        gpu: z.object({ type: z.string().max(64), count: z.number().int().min(1) }),
      }),
    )
    .max(5)
    .optional(),
  providerCode: z
    .string()
    .max(64)
    .regex(/^[a-z0-9_:.-]{1,64}$/)
    .optional(),
})
export type SafeError = z.infer<typeof SafeErrorSchema>

/**
 * The product reason a user should see. The older provider category wins when
 * present; a current server product failure answers with `reasonCode` only.
 */
export function safeErrorReason(error: SafeError | null | undefined): string | undefined {
  return error?.reason ?? error?.reasonCode
}
