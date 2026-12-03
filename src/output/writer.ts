import { OcboxError } from '../errors/ocbox-error.js'
import { redactForOutput, type JsonValue } from '../security/redaction.js'

export const OUTPUT_SCHEMA_VERSION = 1 as const

export type OutputMode = 'human' | 'json' | 'jsonl'
export type OutputEnvelopeKind = 'error' | 'event' | 'result'

export interface OutputStream {
  readonly isTTY?: boolean
  write(chunk: string): unknown
}

export interface OutputEnvelope {
  readonly schemaVersion: typeof OUTPUT_SCHEMA_VERSION
  readonly kind: OutputEnvelopeKind
  readonly name: string
  readonly timestamp: string
  readonly data: JsonValue
}

export interface OutputWriterOptions {
  readonly mode: OutputMode
  readonly stdout: OutputStream
  readonly stderr: OutputStream
  readonly noColor?: boolean
  readonly environment?: Readonly<Record<string, string | undefined>>
  readonly now?: () => Date
}

export interface WriteOutputOptions {
  readonly humanMessage?: string
  /**
   * Fields merged into the written envelope's `data` after redaction. Only for
   * values the command built itself and deliberately keeps verbatim — `ocbox
   * update` uses it for restore instructions that name host paths; everything
   * else still passes the redaction pass. The envelope this call returns is
   * the redacted one without these fields. A key that names a reserved
   * envelope field (`code`, `requestId`, `message`, `retryable`) is rejected:
   * verbatim data must not rewrite the typed error fields other consumers
   * read.
   */
  readonly verbatimData?: Readonly<Record<string, unknown>> | undefined
}

/**
 * Fields of an error envelope's `data` that belong to the typed error. A
 * verbatim merge is refused for them so a command's extra data can never
 * rewrite the error another consumer parses.
 */
const RESERVED_VERBATIM_FIELDS: ReadonlySet<string> = new Set([
  'code',
  'message',
  'requestId',
  'retryable',
])

function refuseReservedVerbatimFields(verbatimData: Readonly<Record<string, unknown>>): void {
  const reserved = Object.keys(verbatimData).filter((key) => RESERVED_VERBATIM_FIELDS.has(key))
  if (reserved.length === 0) return
  throw new TypeError(
    `verbatimData cannot overwrite the reserved envelope field(s): ${reserved.join(', ')}`,
  )
}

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

function isJsonRecord(
  value: JsonValue | undefined,
): value is { readonly [key: string]: JsonValue } {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)
}

/** Stable human/JSON/JSONL output with one centralized recursive redaction pass. */
export class OutputWriter {
  readonly #mode: OutputMode
  readonly #stdout: OutputStream
  readonly #stderr: OutputStream
  readonly #useColor: boolean
  readonly #now: () => Date

  constructor(options: OutputWriterOptions) {
    this.#mode = options.mode
    this.#stdout = options.stdout
    this.#stderr = options.stderr
    this.#useColor =
      options.mode === 'human' &&
      options.stderr.isTTY === true &&
      options.noColor !== true &&
      (options.environment ?? process.env)['NO_COLOR'] === undefined
    this.#now = options.now ?? (() => new Date())
  }

  result(name: string, data: unknown, options: WriteOutputOptions = {}): OutputEnvelope {
    const envelope = this.#envelope('result', name, data)
    if (this.#mode === 'human') {
      this.#stdout.write(`${safeHumanMessage(options.humanMessage, envelope.data)}\n`)
    } else {
      this.#stdout.write(this.#serialize(envelope, options.verbatimData))
    }
    return envelope
  }

  event(name: string, data: unknown, options: WriteOutputOptions = {}): OutputEnvelope {
    const envelope = this.#envelope('event', name, data)
    if (this.#mode === 'human') {
      this.#stdout.write(`${safeHumanMessage(options.humanMessage, envelope.data)}\n`)
    } else {
      this.#stdout.write(this.#serialize(envelope, options.verbatimData))
    }
    return envelope
  }

  error(error: unknown, name = 'error', options: WriteOutputOptions = {}): OutputEnvelope {
    const safeError = error instanceof OcboxError ? error.toJSON() : error
    const envelope = this.#envelope('error', name, safeError)
    if (this.#mode === 'human') {
      const message =
        error instanceof Error
          ? safeHumanMessage(error.message, envelope.data)
          : safeHumanMessage(undefined, envelope.data)
      const reason = error instanceof OcboxError ? error.details?.['reasonCode'] : undefined
      const suffix =
        typeof reason === 'string' && /^[a-z][a-z0-9_]{0,127}$/.test(reason)
          ? ` Reason ${reason}. Reference ${error instanceof OcboxError ? error.requestId : ''}.`
          : ''
      const nextStep = error instanceof OcboxError ? error.details?.['nextStep'] : undefined
      const nextLine =
        typeof nextStep === 'string' && !message.includes(nextStep)
          ? `\nNext: ${safeHumanMessage(nextStep, nextStep)}`
          : ''
      const details = error instanceof OcboxError ? error.details : undefined
      const limitName = details?.['limitName']
      const limitValue = details?.['limitValue']
      const retryAfterSeconds = details?.['retryAfterSeconds']
      const limitParts: string[] = []
      if (typeof limitName === 'string' && typeof limitValue === 'number') {
        limitParts.push(`limit ${limitName} = ${String(limitValue)}`)
      } else if (typeof limitName === 'string') {
        limitParts.push(`limit ${limitName}`)
      } else if (typeof limitValue === 'number') {
        limitParts.push(`limit = ${String(limitValue)}`)
      }
      if (typeof retryAfterSeconds === 'number') {
        limitParts.push(`retry after ${String(retryAfterSeconds)} s`)
      }
      const limitLine = limitParts.length === 0 ? '' : `\n${limitParts.join('; ')}`
      const rendered = message + suffix + nextLine + limitLine
      const line = this.#useColor ? `\u001B[31m${rendered}\u001B[0m` : rendered
      this.#stderr.write(`${line}\n`)
    } else {
      this.#stderr.write(this.#serialize(envelope, options.verbatimData))
    }
    return envelope
  }

  /** Progress is a human TTY affordance and is silent under redirection/structured modes. */
  progress(message: string): boolean {
    if (this.#mode !== 'human' || this.#stderr.isTTY !== true) return false
    const safeMessage = safeHumanMessage(message, '')
    this.#stderr.write(`${safeMessage}\n`)
    return true
  }

  #envelope(kind: OutputEnvelopeKind, name: string, data: unknown): OutputEnvelope {
    const timestamp = this.#now().toISOString()
    return {
      schemaVersion: OUTPUT_SCHEMA_VERSION,
      kind,
      name,
      timestamp,
      data: redactForOutput(data),
    }
  }

  #serialize(envelope: OutputEnvelope, verbatimData?: Readonly<Record<string, unknown>>): string {
    if (verbatimData !== undefined) refuseReservedVerbatimFields(verbatimData)
    const redacted = redactForOutput(envelope)
    if (
      verbatimData === undefined ||
      redacted === null ||
      typeof redacted !== 'object' ||
      Array.isArray(redacted)
    ) {
      return `${stableJson(redacted, this.#mode === 'json' ? 2 : undefined)}\n`
    }
    // The caller-supplied fields replace redacted ones of the same name and
    // are serialized unredacted on purpose; everything else keeps its pass.
    const record = redacted as { readonly [key: string]: JsonValue }
    const redactedData = record['data']
    const withVerbatim: Record<string, unknown> = {
      ...record,
      data: {
        ...(isJsonRecord(redactedData) ? redactedData : {}),
        ...verbatimData,
      },
    }
    return `${stableJson(withVerbatim as JsonValue, this.#mode === 'json' ? 2 : undefined)}\n`
  }
}
