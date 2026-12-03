import {
  hasHostLocalPath,
  isClassifiableLength,
  isHostLocalToken,
  isServerRouteToken,
  replaceHostPathTokens,
} from './route-path.js'

/** JSON values accepted by output, logging, and telemetry boundaries. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

export const REDACTED_VALUE = '[REDACTED]'
export const REDACTED_LOCAL_PATH = '[LOCAL_PATH]'

const SENSITIVE_KEY =
  /(?:secret|credential|password|passphrase|token|authorization|cookie|api[_-]?key|private[_-]?key)/i
/**
 * Public metadata whose names mention secrets but whose values are not secret:
 * opaque secret-reference locators and the provider's supported exposure modes.
 * Their string values still pass through the value-level credential checks.
 */
const PUBLIC_METADATA_KEY = /^(?:secretExposureModes|secretReferenceIds)$/
const COMMAND_OUTPUT_KEY =
  /^(?:command|argv|stdout|stderr|command[_-]?output|raw[_-]?output|source[_-]?content)$/i
const BASE64_STREAM_DATA = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const PROVIDER_BYOK_NAME =
  /(?:^|_)(?:API_KEY|ACCESS_KEY|SECRET_KEY|TOKEN|PASSWORD|CREDENTIALS?)(?:$|_)/i
// The scheme run is bounded to 32 characters, as the host-path scanner's is: an
// unbounded `[a-z][a-z0-9+.-]*:\/\/` retries at every `.` and `-` of a long
// `a.a.a…` string that never reaches `://`, which is quadratic. No real scheme
// comes close to the bound.
const SECRET_VALUE =
  /(?:-----BEGIN [A-Z ]+PRIVATE KEY-----|\bsk-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{8,}|\bAKIA[A-Z0-9]{12,}|\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*|(?:(?:proxy-)?authorization|(?:set-)?cookie|password|token|secret|api[_-]?key)\s*[:=]\s*\S+|[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/@]+:[^\s/@]+@)/i
export type SensitiveMaterialKind =
  | 'command-output'
  | 'credential-field'
  | 'credential-value'
  | 'local-path'
  | 'provider-byok'

export interface SensitiveMaterialFinding {
  readonly kind: SensitiveMaterialKind
  readonly path: readonly (string | number)[]
}

function normalizedKey(key: string): string {
  return key.replaceAll(/[^A-Za-z0-9_-]/g, '_')
}

/** True when the key names a field that carries credential material. */
function isSensitiveKey(key: string): boolean {
  const normalized = normalizedKey(key)
  if (PUBLIC_METADATA_KEY.test(normalized)) return false
  return SENSITIVE_KEY.test(normalized)
}

/** True when an environment variable name conventionally carries provider credentials. */
export function isProviderCredentialEnvironmentName(name: string): boolean {
  return PROVIDER_BYOK_NAME.test(name) || SENSITIVE_KEY.test(normalizedKey(name))
}

/** True when the value is a base64 stream object, as `exec --json` emits. */
function isEncodedStream(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const { encoding, data } = value as { encoding?: unknown; data?: unknown }
  return encoding === 'base64' && typeof data === 'string' && BASE64_STREAM_DATA.test(data)
}

/**
 * Keeps the encoded stream shape but redacts secret-shaped values in its decoded
 * text. Only the `data` payload is touched; the other fields keep normal rules.
 * The byte counters move with the redacted payload so they still describe the
 * bytes a consumer decodes from `data`.
 */
function redactEncodedStream(
  value: Readonly<Record<string, unknown>>,
  seen: ReadonlySet<object>,
): JsonValue {
  const nextSeen = new Set(seen)
  nextSeen.add(value)
  const output: Record<string, JsonValue> = {}
  const decoded = Buffer.from(String(value['data']), 'base64').toString('utf8')
  const redacted = decoded.replace(new RegExp(SECRET_VALUE.source, 'gi'), REDACTED_VALUE)
  const retainedBytes = Buffer.byteLength(redacted, 'utf8')
  const truncated = value['truncated'] === true
  for (const [key, item] of Object.entries(value)) {
    if (key === 'data') {
      output[key] = Buffer.from(redacted, 'utf8').toString('base64')
    } else if (key === 'retainedBytes' && typeof item === 'number') {
      output[key] = retainedBytes
    } else if (key === 'totalBytes' && typeof item === 'number') {
      // A truncated stream keeps the total the command produced; an
      // untruncated stream has no other total than its redacted bytes.
      output[key] = truncated ? Math.max(item, retainedBytes) : retainedBytes
    } else {
      output[key] = redactForOutput(item, nextSeen)
    }
  }
  return output
}

/**
 * Finds material that must not cross persistence or telemetry boundaries.
 * Findings contain schema paths only; the sensitive values are never copied.
 */
export function findSensitiveMaterial(
  value: unknown,
  path: readonly (string | number)[] = [],
  seen: ReadonlySet<object> = new Set<object>(),
): readonly SensitiveMaterialFinding[] {
  if (typeof value === 'string') {
    const findings: SensitiveMaterialFinding[] = []
    if (SECRET_VALUE.test(value)) findings.push({ kind: 'credential-value', path })
    // A string past the field cap is refused as host-local, the same refusal
    // the public-error schema makes. The path scan is skipped for it — the cap
    // exists to bound that scan — but `redactForOutput` still scans it. A
    // finding is a refusal, and nothing that long can be published.
    if (!isClassifiableLength(value) || hasHostLocalPath(value)) {
      findings.push({ kind: 'local-path', path })
    }
    return findings
  }
  if (value === null || typeof value !== 'object') return []
  if (seen.has(value)) return []

  const nextSeen = new Set(seen)
  nextSeen.add(value)
  const findings: SensitiveMaterialFinding[] = []

  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      findings.push(...findSensitiveMaterial(item, [...path, index], nextSeen))
    }
    return findings
  }

  for (const [key, item] of Object.entries(value)) {
    const itemPath = [...path, key]
    if (COMMAND_OUTPUT_KEY.test(key)) findings.push({ kind: 'command-output', path: itemPath })
    if (isSensitiveKey(key)) {
      findings.push({ kind: 'credential-field', path: itemPath })
    }
    if (isProviderCredentialEnvironmentName(key)) {
      findings.push({ kind: 'provider-byok', path: itemPath })
    }
    findings.push(...findSensitiveMaterial(item, itemPath, nextSeen))
  }
  return findings
}

/**
 * Recursively converts arbitrary values into safe JSON. Credential fields,
 * command output, token-shaped strings, and host-local paths are redacted.
 */
export function redactForOutput(value: unknown, seen: ReadonlySet<object> = new Set()): JsonValue {
  if (value === null) return null
  if (typeof value === 'string') {
    if (SECRET_VALUE.test(value)) return REDACTED_VALUE
    return replaceHostPathTokens(value, (token) =>
      isHostLocalToken(token) && !isServerRouteToken(token) ? REDACTED_LOCAL_PATH : token,
    )
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
    return null
  }
  if (seen.has(value)) return '[CIRCULAR]'

  const nextSeen = new Set(seen)
  nextSeen.add(value)
  if (Array.isArray(value)) return value.map((item) => redactForOutput(item, nextSeen))
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactForOutput(value.message, nextSeen),
    }
  }

  const output: Record<string, JsonValue> = {}
  for (const [key, item] of Object.entries(value)) {
    if (COMMAND_OUTPUT_KEY.test(key) && isEncodedStream(item)) {
      output[key] = redactEncodedStream(item, nextSeen)
    } else if (COMMAND_OUTPUT_KEY.test(key) || isSensitiveKey(key)) {
      output[key] = REDACTED_VALUE
    } else {
      output[key] = redactForOutput(item, nextSeen)
    }
  }
  return output
}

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

/**
 * Telemetry is a flat allowlist, not a copy of user-visible output. Arbitrary
 * objects, names, commands and environment/source metadata are never captured.
 */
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
            !SECRET_VALUE.test(item))),
    ),
  ) as JsonValue
}
