import { createHash } from 'node:crypto'
import { type OperationContext, OperationSchema } from '../../domain/operation.js'
import { OcboxError } from '../../errors/index.js'
import type { ApplySourceRequest, ApplySourceResult } from '../contract/source.js'
import type { HostedSessions } from './hosted-sessions.js'

/** SHA-256 of the given bytes as lowercase hexadecimal. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export class HostedSource {
  readonly #sessions: HostedSessions

  constructor(sessions: HostedSessions) {
    this.#sessions = sessions
  }

  async apply(context: OperationContext, request: ApplySourceRequest): Promise<ApplySourceResult> {
    if (request.source.kind !== 'none') {
      throw new OcboxError({
        code: 'CAPABILITY_UNSUPPORTED',
        message: 'The hosted provider does not support source_apply',
        requestId: context.requestId,
        details: { capability: 'source_apply' },
      })
    }
    const record = await this.#sessions.record(request.sandboxId, context.requestId)
    if (record === undefined) throw this.#sessions.notFoundSandbox(context.requestId)
    const now = this.#sessions.now()
    const operation = OperationSchema.parse({
      action: 'source_apply',
      completedAt: now,
      createdAt: context.issuedAt,
      id: context.operationId,
      idempotencyKey: context.idempotencyKey,
      idempotencyResolution: { kind: 'created' },
      providerVerifiedAt: null,
      requestId: context.requestId,
      sandboxId: request.sandboxId,
      sessionId: record.localSessionId,
      startedAt: context.issuedAt,
      status: 'succeeded',
    })
    return {
      contentDigestSha256: '0'.repeat(64),
      operation,
      sandboxId: request.sandboxId,
    }
  }
}
