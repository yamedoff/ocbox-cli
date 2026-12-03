/**
 * The one result-envelope shape the fast path prints, without `OutputWriter`.
 *
 * `OutputWriter` imports the typed error model, which imports `zod`; the
 * `auth status` fast path would load that whole chunk only to format one
 * envelope. This module reproduces `OutputWriter.result` byte for byte —
 * the same envelope fields, the same recursively sorted JSON, the same
 * redaction pass — for the three modes the fast path supports. The redaction
 * module it reuses has no imports of its own, so nothing else comes with it.
 *
 * Every other output surface (errors, events, progress) belongs to the real
 * command and stays on `OutputWriter`.
 */
import { type JsonValue, redactForOutput } from '../security/redaction.js'

const OUTPUT_SCHEMA_VERSION = 1 as const

function sortedJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(sortedJson)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, sortedJson(item)]),
    )
  }
  return value
}

function stableJson(value: JsonValue, indentation?: number): string {
  return JSON.stringify(sortedJson(value), null, indentation)
}

function safeHumanMessage(message: string | undefined, fallback: JsonValue): string {
  const redacted = redactForOutput(message ?? fallback)
  return typeof redacted === 'string' ? redacted : stableJson(redacted)
}

/** The subset of `OutputStream` this writer needs. */
export interface FastOutputStream {
  write(chunk: string): unknown
}

/**
 * Writes one `result` envelope exactly as `OutputWriter.result` does, in the
 * mode the caller already validated. `now` is called once, when the envelope
 * is built.
 */
export function writeFastResult(options: {
  readonly mode: 'human' | 'json' | 'jsonl'
  readonly name: string
  readonly data: unknown
  readonly humanMessage: string | undefined
  readonly stdout: FastOutputStream
  readonly now: () => Date
}): void {
  const envelope = {
    schemaVersion: OUTPUT_SCHEMA_VERSION,
    kind: 'result' as const,
    name: options.name,
    timestamp: options.now().toISOString(),
    data: redactForOutput(options.data),
  }
  if (options.mode === 'human') {
    options.stdout.write(`${safeHumanMessage(options.humanMessage, envelope.data)}\n`)
  } else {
    options.stdout.write(
      `${stableJson(redactForOutput(envelope), options.mode === 'json' ? 2 : undefined)}\n`,
    )
  }
}
