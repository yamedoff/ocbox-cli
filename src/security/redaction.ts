import {
  hasHostLocalPath,
  hideMainLocalPaths,
  isClassifiableLength,
  isHostLocalToken,
  isServerRouteToken,
  mainLocalPathSpans,
  replaceHostPathTokens,
} from './route-path.js'
import { isCharsetMap, isEncodedStream, redactEncodedStream } from './redaction/encoded-stream.js'
import {
  isEncodingMetadataKey,
  isOutputPayloadKey,
  isProviderCredentialEnvironmentName,
  isSecretContainerKey,
  isSensitiveKey,
} from './redaction/field-policy.js'
import { hasSecretValue, scrubText } from './redaction/text.js'
import {
  type JsonValue,
  REDACTED_LOCAL_PATH,
  REDACTED_VALUE,
  type SensitiveMaterialFinding,
  type UnknownRecord,
} from './redaction/types.js'

export { isProviderCredentialEnvironmentName } from './redaction/field-policy.js'
export { sanitizeTelemetryPayload } from './redaction/telemetry.js'
export { REDACTED_LOCAL_PATH, REDACTED_VALUE } from './redaction/types.js'
export type {
  JsonValue,
  SensitiveMaterialFinding,
  SensitiveMaterialKind,
} from './redaction/types.js'

export function findSensitiveMaterial(
  value: unknown,
  path: readonly (string | number)[] = [],
  seen: ReadonlySet<object> = new Set<object>(),
): readonly SensitiveMaterialFinding[] {
  if (typeof value === 'string') {
    const findings: SensitiveMaterialFinding[] = []
    if (hasSecretValue(value)) findings.push({ kind: 'credential-value', path })
    if (
      !isClassifiableLength(value) ||
      hasHostLocalPath(value) ||
      mainLocalPathSpans(value).length > 0
    ) {
      findings.push({ kind: 'local-path', path })
    }
    return findings
  }
  if (value === null || typeof value !== 'object' || seen.has(value)) return []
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
    if (isOutputPayloadKey(key)) findings.push({ kind: 'command-output', path: itemPath })
    if (isSensitiveKey(key)) findings.push({ kind: 'credential-field', path: itemPath })
    if (isProviderCredentialEnvironmentName(key)) {
      findings.push({ kind: 'provider-byok', path: itemPath })
    }
    findings.push(...findSensitiveMaterial(item, itemPath, nextSeen))
  }
  return findings
}

function isPlainRecord(value: unknown): value is UnknownRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isSecretContainerValue(value: unknown): value is object {
  return Array.isArray(value) || isPlainRecord(value)
}

function redactSecretContainer(value: object, seen: ReadonlySet<object>): JsonValue {
  const nextSeen = new Set(seen)
  nextSeen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretContainerChild(item, nextSeen))
  }
  const output = Object.create(null) as { [key: string]: JsonValue }
  for (const [key, item] of Object.entries(value)) {
    const redacted: JsonValue = isSensitiveKey(key)
      ? REDACTED_VALUE
      : redactSecretContainerChild(item, nextSeen)
    Object.defineProperty(output, key, {
      configurable: true,
      enumerable: true,
      value: redacted,
      writable: true,
    })
  }
  return output
}

function redactSecretContainerChild(item: unknown, seen: ReadonlySet<object>): JsonValue {
  if (typeof item === 'string' || typeof item === 'boolean') return REDACTED_VALUE
  if (
    item !== null &&
    typeof item === 'object' &&
    !seen.has(item) &&
    isSecretContainerValue(item)
  ) {
    return redactSecretContainer(item, seen)
  }
  return redactForOutput(item, seen)
}

export function redactForOutput(value: unknown, seen: ReadonlySet<object> = new Set()): JsonValue {
  if (value === null) return null
  if (typeof value === 'string') {
    if (hasSecretValue(value)) return REDACTED_VALUE
    const rewritten = replaceHostPathTokens(value, (token) =>
      isHostLocalToken(token) && !isServerRouteToken(token) ? REDACTED_LOCAL_PATH : token,
    )
    return scrubText(hideMainLocalPaths(rewritten))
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
    return { name: value.name, message: redactForOutput(value.message, nextSeen) }
  }
  const output = Object.create(null) as { [key: string]: JsonValue }
  for (const [key, item] of Object.entries(value)) {
    let redacted: JsonValue
    if (isOutputPayloadKey(key) && isEncodedStream(item)) {
      redacted = redactEncodedStream(item, nextSeen, redactForOutput)
    } else if (isOutputPayloadKey(key) || isSensitiveKey(key)) {
      redacted = REDACTED_VALUE
    } else if (isEncodingMetadataKey(key) && isCharsetMap(item)) {
      const charsetMap = Object.create(null) as { [key: string]: JsonValue }
      for (const [stream, charset] of Object.entries(item)) {
        Object.defineProperty(charsetMap, stream, {
          configurable: true,
          enumerable: true,
          value: isSensitiveKey(stream) ? REDACTED_VALUE : charset,
          writable: true,
        })
      }
      redacted = charsetMap
    } else if (isSecretContainerKey(key) && isSecretContainerValue(item)) {
      redacted = redactSecretContainer(item, nextSeen)
    } else {
      redacted = redactForOutput(item, nextSeen)
    }
    Object.defineProperty(output, key, {
      configurable: true,
      enumerable: true,
      value: redacted,
      writable: true,
    })
  }
  return output
}
