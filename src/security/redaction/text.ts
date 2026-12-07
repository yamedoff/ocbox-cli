import { isAsciiLetter, isSchemeCharacter, isWhitespaceCode } from '../route-path.js'
import { canonicalFieldName } from './field-policy.js'
import { REDACTED_VALUE } from './types.js'

const SENSITIVE_QUERY_PARAMETERS: ReadonlySet<string> = new Set([
  'code',
  'key',
  'sig',
  'signature',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'apikey',
  'secret',
  'password',
  'credential',
  'clientsecret',
  'authorization',
  'jwt',
  'xamzsignature',
  'xamzcredential',
  'xamzsecuritytoken',
])

const SECRET_VALUE =
  /(?:-----BEGIN [A-Z ]+PRIVATE KEY-----|\bsk-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{8,}|\bAKIA[A-Z0-9]{12,}|\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*|(?:(?:proxy-)?authorization|(?:set-)?cookie|password|token|secret|api[_-]?key)\s*[:=]\s*\S+)/i
const JWT_HEADER_MAX_LENGTH = 4_096
const JWT_RUN = /[A-Za-z0-9_.=-]+/g

interface CredentialUrlSpan {
  readonly start: number
  readonly end: number
}

function credentialUrlEnd(value: string, colon: number): number {
  if (value.charCodeAt(colon + 1) !== 0x2f || value.charCodeAt(colon + 2) !== 0x2f) return -1
  const userinfoStart = colon + 3
  let userinfoEnd = userinfoStart
  while (userinfoEnd < value.length) {
    const code = value.charCodeAt(userinfoEnd)
    if (isWhitespaceCode(code) || code === 0x2f || code === 0x40) break
    userinfoEnd += 1
  }
  if (userinfoEnd === userinfoStart || value.charCodeAt(userinfoEnd) !== 0x40) return -1
  const separator = value.lastIndexOf(':', userinfoEnd - 2)
  if (separator <= userinfoStart) return -1
  return userinfoEnd + 1
}

export function scanCredentialUrls(
  value: string,
  visit: (span: CredentialUrlSpan) => boolean,
): void {
  let search = 0
  while (search < value.length) {
    const colon = value.indexOf('://', search)
    if (colon === -1) return
    search = colon + 3
    let runStart = colon
    while (runStart > 0 && isSchemeCharacter(value.charCodeAt(runStart - 1))) runStart -= 1
    let start = runStart
    while (start < colon && !isAsciiLetter(value.charCodeAt(start))) start += 1
    if (start === colon) continue
    const end = credentialUrlEnd(value, colon)
    if (end === -1) continue
    if (!visit({ end, start })) return
  }
}

export function hasSecretValue(value: string): boolean {
  if (SECRET_VALUE.test(value)) return true
  let found = false
  scanCredentialUrls(value, () => {
    found = true
    return false
  })
  return found
}

function redactSecretValues(value: string): string {
  const sticky = new RegExp(SECRET_VALUE.source, 'giy')
  const pieces: string[] = []
  let cursor = 0
  let index = 0
  let runLimit = 0
  let runColon = -1
  let runEnd = -1
  while (index < value.length) {
    sticky.lastIndex = index
    const match = sticky.exec(value)
    if (match !== null) {
      pieces.push(value.slice(cursor, index), REDACTED_VALUE)
      index = sticky.lastIndex
      cursor = index
      continue
    }
    if (index >= runLimit) {
      let cursorRun = index
      while (cursorRun < value.length && isSchemeCharacter(value.charCodeAt(cursorRun))) {
        cursorRun += 1
      }
      runColon = cursorRun
      runEnd = -1
      if (value.charCodeAt(cursorRun) === 0x3a) runEnd = credentialUrlEnd(value, cursorRun)
      runLimit = runEnd === -1 ? cursorRun + 1 : runEnd
    }
    if (runEnd !== -1 && isAsciiLetter(value.charCodeAt(index)) && index < runColon) {
      pieces.push(value.slice(cursor, index), REDACTED_VALUE)
      index = runEnd
      cursor = index
      continue
    }
    index += 1
  }
  pieces.push(value.slice(cursor))
  return pieces.join('')
}

function isJwtHeader(part: string): boolean {
  if (!part.startsWith('eyJ') || part.length > JWT_HEADER_MAX_LENGTH) return false
  try {
    const header: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    return (
      header !== null &&
      typeof header === 'object' &&
      'alg' in header &&
      typeof header.alg === 'string'
    )
  } catch (error) {
    if (error instanceof SyntaxError) return false
    throw error
  }
}

function queryParameterName(raw: string): string {
  let canonical = raw.length > 0
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    if (!((code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39))) {
      canonical = false
      break
    }
  }
  if (canonical) return raw
  let decoded: string
  try {
    decoded = decodeURIComponent(raw.replaceAll('+', ' '))
  } catch (error) {
    if (!(error instanceof URIError)) throw error
    decoded = raw
  }
  return canonicalFieldName(decoded)
}

function valueHidesSecretParameter(value: string): boolean {
  if (!value.includes('%')) return false
  let decoded = value
  for (let depth = 0; depth < 4; depth += 1) {
    try {
      decoded = decodeURIComponent(decoded)
    } catch (error) {
      if (error instanceof URIError) return false
      throw error
    }
    const question = decoded.indexOf('?')
    const hash = decoded.indexOf('#')
    const start = question === -1 ? hash : hash === -1 ? question : Math.min(question, hash)
    if (start !== -1) {
      const body = decoded.slice(start + 1)
      let parameterStart = 0
      let separator = -1
      for (let index = 0; index <= body.length; index += 1) {
        const code = index === body.length ? 0x26 : body.charCodeAt(index)
        if (code === 0x3d && separator === -1) {
          separator = index
          continue
        }
        if (code !== 0x26) continue
        if (
          separator > parameterStart &&
          SENSITIVE_QUERY_PARAMETERS.has(queryParameterName(body.slice(parameterStart, separator)))
        ) {
          return true
        }
        parameterStart = index + 1
        separator = -1
      }
    }
    if (!decoded.includes('%')) return false
  }
  return false
}

function redactQueryBody(body: string): string {
  let pieces: string[] | null = null
  let cursor = 0
  let parameterStart = 0
  let separator = -1
  for (let index = 0; index <= body.length; index += 1) {
    const code = index === body.length ? 0x26 : body.charCodeAt(index)
    if (code === 0x3d && separator === -1) {
      separator = index
      continue
    }
    if (code !== 0x26) continue
    if (separator > parameterStart && separator < index) {
      const name = body.slice(parameterStart, separator)
      const value = body.slice(separator + 1, index)
      if (
        SENSITIVE_QUERY_PARAMETERS.has(queryParameterName(name)) ||
        valueHidesSecretParameter(value)
      ) {
        pieces ??= []
        pieces.push(body.slice(cursor, parameterStart), `${name}=${REDACTED_VALUE}`)
        cursor = index
      }
    }
    parameterStart = index + 1
    separator = -1
  }
  if (pieces === null) return body
  pieces.push(body.slice(cursor))
  return pieces.join('')
}

function isQueryTerminator(code: number): boolean {
  return (
    isWhitespaceCode(code) ||
    code === 0x22 ||
    code === 0x27 ||
    code === 0x3c ||
    code === 0x3e ||
    code === 0x28 ||
    code === 0x29 ||
    code === 0x5b ||
    code === 0x5d ||
    code === 0x7b ||
    code === 0x7d ||
    code === 0x60
  )
}

function redactSensitiveQueryValues(value: string): string {
  if (!value.includes('?') && !value.includes('#')) return value
  let result = ''
  let cursor = 0
  let nextQuestion = value.indexOf('?')
  let nextHash = value.indexOf('#')
  while (cursor < value.length) {
    if (nextQuestion !== -1 && nextQuestion < cursor) nextQuestion = value.indexOf('?', cursor)
    if (nextHash !== -1 && nextHash < cursor) nextHash = value.indexOf('#', cursor)
    const start =
      nextQuestion === -1
        ? nextHash
        : nextHash === -1
          ? nextQuestion
          : Math.min(nextQuestion, nextHash)
    if (start === -1) break
    let end = start + 1
    while (end < value.length) {
      const code = value.charCodeAt(end)
      if (code === 0x3f || code === 0x23 || isQueryTerminator(code)) break
      end += 1
    }
    const body = value.slice(start + 1, end)
    result += value.slice(cursor, start + 1) + redactQueryBody(body)
    cursor = end
  }
  return cursor === 0 ? value : result + value.slice(cursor)
}

function redactBareJwts(value: string): string {
  if (!value.includes('.')) return value
  const pieces: string[] = []
  let cursor = 0
  for (const match of value.matchAll(JWT_RUN)) {
    const span = match[0]
    const spanStart = match.index
    const parts: Array<readonly [number, number]> = []
    let partStart = 0
    for (let index = 0; index <= span.length; index += 1) {
      if (index === span.length || span[index] === '.') {
        parts.push([partStart, index])
        partStart = index + 1
      }
    }
    let searchFrom = 0
    let prefixAt = span.indexOf('eyJ')
    while (searchFrom + 2 < parts.length) {
      const [firstStart, firstEnd] = parts[searchFrom] ?? [0, 0]
      const [secondStart, secondEnd] = parts[searchFrom + 1] ?? [0, 0]
      const [thirdStart, thirdEnd] = parts[searchFrom + 2] ?? [0, 0]
      if (prefixAt !== -1 && prefixAt < firstStart) prefixAt = span.indexOf('eyJ', firstStart)
      const headerStart = prefixAt !== -1 && prefixAt < firstEnd ? prefixAt : -1
      if (
        headerStart !== -1 &&
        secondStart < secondEnd &&
        thirdStart < thirdEnd &&
        isJwtHeader(span.slice(headerStart, firstEnd))
      ) {
        pieces.push(value.slice(cursor, spanStart + headerStart), REDACTED_VALUE)
        cursor = spanStart + thirdEnd
        searchFrom += 3
        prefixAt = span.indexOf('eyJ', thirdEnd)
        continue
      }
      searchFrom += 1
    }
  }
  if (cursor === 0) return value
  pieces.push(value.slice(cursor))
  return pieces.join('')
}

export function scrubText(value: string): string {
  return redactBareJwts(redactSensitiveQueryValues(redactSecretValues(value)))
}
