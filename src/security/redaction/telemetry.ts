import { hasSecretValue } from './text.js'
import type { JsonValue } from './types.js'

const TELEMETRY_FIELDS = new Set([
  'schemaVersion',
  'event',
  'provider',
  'code',
  'success',
  'retryable',
  'requestId',
  'operationId',
  'sessionId',
  'sandboxId',
  'executionId',
  'durationMilliseconds',
  'count',
  'bytes',
  'clientVersion',
])

export function sanitizeTelemetryPayload(value: unknown): JsonValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key, item]) =>
        TELEMETRY_FIELDS.has(key) &&
        (typeof item === 'boolean' ||
          (typeof item === 'number' && Number.isFinite(item)) ||
          (typeof item === 'string' &&
            item.length <= 128 &&
            /^[A-Za-z0-9._:-]+$/.test(item) &&
            !hasSecretValue(item))),
    ),
  ) as JsonValue
}
