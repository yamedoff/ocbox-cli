import { scrubText } from './text.js'
import type { JsonValue, StringRecord, UnknownRecord } from './types.js'

const CHARSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const BASE64_STREAM_DATA = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

export function isCharsetMap(value: unknown): value is StringRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value)
  return (
    entries.length > 0 &&
    entries.every(([, item]) => typeof item === 'string' && CHARSET_NAME.test(item))
  )
}

export function isEncodedStream(value: unknown): value is UnknownRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const { encoding, data } = value as { encoding?: unknown; data?: unknown }
  return encoding === 'base64' && typeof data === 'string' && BASE64_STREAM_DATA.test(data)
}

export function redactEncodedStream(
  value: Readonly<UnknownRecord>,
  seen: ReadonlySet<object>,
  redactValue: (item: unknown, seen: ReadonlySet<object>) => JsonValue,
): JsonValue {
  const nextSeen = new Set(seen)
  nextSeen.add(value)
  const output: { [key: string]: JsonValue } = {}
  const bytes = Buffer.from(String(value['data']), 'base64')
  const decoded = bytes.toString('utf8')
  const isText = Buffer.from(decoded, 'utf8').equals(bytes)
  const redacted = isText ? scrubText(decoded) : decoded
  const retainedBytes = isText ? Buffer.byteLength(redacted, 'utf8') : bytes.length
  const truncated = value['truncated'] === true
  for (const [key, item] of Object.entries(value)) {
    if (key === 'data') {
      output[key] = isText ? Buffer.from(redacted, 'utf8').toString('base64') : String(item)
    } else if (key === 'retainedBytes' && typeof item === 'number') {
      output[key] = retainedBytes
    } else if (key === 'totalBytes' && typeof item === 'number') {
      output[key] = truncated ? Math.max(item, retainedBytes) : retainedBytes
    } else {
      output[key] = redactValue(item, nextSeen)
    }
  }
  return output
}
