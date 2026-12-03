import { z } from 'zod'
import type { OcboxApiClient } from '../api/client/index.js'
import { newRequestId } from '../auth/errors.js'
import { IdempotencyKeySchema } from '../domain/ids.js'
import { OcboxError } from '../errors/index.js'
import { parseHostedResponse } from './response.js'

/** One file of a one-call push: a safe relative path, base64 bytes, and a mode. */
export const SourceFileSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  content: z.string(),
  mode: z.union([z.literal(420), z.literal(493)]).optional(),
})
export type SourceFile = z.infer<typeof SourceFileSchema>

/**
 * The applied source receipt the one-call push answers with (SASourceResult).
 * `idempotencyKey` is the key the request carried: it is what makes a `pending`
 * push repeatable, so the answer carries it for the user to repeat with.
 */
export const SourceFilesPushResultSchema = z.strictObject({
  version: z.number().int(),
  planId: z.string().min(1),
  state: z.enum(['uploading', 'pending', 'succeeded', 'failed']),
  expiresAt: z.number().int(),
  replayed: z.boolean(),
  reason: z.string().optional(),
  fetchedBlobs: z.number().int().nonnegative().optional(),
  fetchedBytes: z.number().int().nonnegative().optional(),
  idempotencyKey: z.string().min(1).optional(),
})
export type SourceFilesPushResult = z.infer<typeof SourceFilesPushResultSchema>

export interface PushSourceFilesInput {
  readonly sessionId: string
  readonly files: readonly SourceFile[]
  readonly idempotencyKey: string
}

/**
 * Push a small project tree in one call: the same inputs and the same answer as
 * the `source_push_files` MCP tool. The server builds the canonical CAS v2
 * manifest, stores the blobs itself and applies the tree, so the CLI never
 * sends an archive or a plan. A `pending` answer means the same request
 * (same key and body) must be repeated to observe completion.
 */
export async function pushSourceFiles(
  api: OcboxApiClient,
  input: PushSourceFilesInput,
  signal?: AbortSignal,
): Promise<{ readonly result: SourceFilesPushResult }> {
  const key = IdempotencyKeySchema.safeParse(input.idempotencyKey)
  if (!key.success) {
    throw new OcboxError({
      code: 'CONFIG_INVALID',
      message: 'Invalid idempotency key; use 16–128 transport-safe characters',
      requestId: newRequestId(),
    })
  }
  const response = await api.generated.pushSourceFiles({
    path: { sessionId: input.sessionId },
    body: {
      files: input.files.map((file) => ({
        path: file.path,
        content: file.content,
        ...(file.mode === undefined ? {} : { mode: file.mode }),
      })),
    },
    idempotencyKey: key.data,
    ...(signal === undefined ? {} : { signal }),
  })
  const { resource } = parseHostedResponse(
    api,
    'source.pushFiles',
    response,
    [200, 202],
    SourceFilesPushResultSchema,
    'source push',
  )
  return { result: resource }
}

/** Human line: the apply state, the receipt and what the server fetched. */
export function sourcePushLine(result: SourceFilesPushResult): string {
  const fetched =
    result.fetchedBlobs === undefined
      ? ''
      : `; fetched ${String(result.fetchedBlobs)} blobs (${String(result.fetchedBytes ?? 0)} bytes)`
  const reason = result.reason === undefined ? '' : `; reason ${result.reason}`
  const key = result.idempotencyKey
  const guidance =
    result.state === 'pending'
      ? key === undefined
        ? '\nNext: repeat the same command with the same idempotency key to observe completion'
        : `\nNext: repeat the same command with --idempotency-key ${key} to observe completion`
      : result.state === 'failed'
        ? '\nNext: run `ocbox sync push` to send the whole workspace'
        : ''
  const keyText = key === undefined ? '' : `; idempotency key ${key}`
  return `Source push ${result.state} (plan ${result.planId}${fetched}${reason}${keyText})${guidance}`
}
