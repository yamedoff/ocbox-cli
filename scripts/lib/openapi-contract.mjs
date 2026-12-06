import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseYaml } from './openapi-yaml.mjs'

const here = dirname(fileURLToPath(import.meta.url))
export const repositoryRoot = join(here, '..', '..')
export const artifactPath = join(repositoryRoot, 'openapi', 'openapi.yaml')
export const provenancePath = join(repositoryRoot, 'openapi', 'PROVENANCE.json')
export const generatedPath = join(repositoryRoot, 'src', 'api', 'generated', 'client.ts')

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete']

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Reads and SHA-256 verifies the pinned artifact against its provenance. */
export function loadContract() {
  const bytes = readFileSync(artifactPath)
  const provenance = JSON.parse(readFileSync(provenancePath, 'utf8'))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (sha256 !== provenance.sha256) {
    throw new Error(
      `Pinned OpenAPI checksum drift: expected ${provenance.sha256}, computed ${sha256} for openapi/openapi.yaml`,
    )
  }
  if (bytes.length !== provenance.bytes) {
    throw new Error(
      `Pinned OpenAPI size drift: expected ${provenance.bytes} bytes, computed ${bytes.length}`,
    )
  }
  const document = parseYaml(bytes.toString('utf8'))
  if (!isRecord(document)) throw new TypeError('OpenAPI document must be a mapping')
  return { document, provenance, sha256, source: bytes.toString('utf8') }
}

function refName(ref) {
  const segments = ref.split('/')
  return segments[segments.length - 1] ?? 'Unknown'
}

function literal(value) {
  return JSON.stringify(value)
}

function resolveNode(document, node) {
  if (isRecord(node) && typeof node.$ref === 'string') {
    const segments = node.$ref.replace(/^#\//, '').split('/')
    let current = document
    for (const segment of segments) {
      const decoded = segment.replace(/~1/g, '/').replace(/~0/g, '~')
      if (!isRecord(current)) return undefined
      current = current[decoded]
    }
    return current
  }
  return node
}

function emitType(schema) {
  if (!isRecord(schema)) return 'unknown'
  if (typeof schema.$ref === 'string') return refName(schema.$ref)
  if (Array.isArray(schema.oneOf)) return schema.oneOf.map((item) => emitType(item)).join(' | ')
  if (Array.isArray(schema.anyOf)) return schema.anyOf.map((item) => emitType(item)).join(' | ')
  if (Array.isArray(schema.allOf)) return schema.allOf.map((item) => emitType(item)).join(' & ')

  const declared = schema.type
  const typeList = Array.isArray(declared) ? declared : declared === undefined ? [] : [declared]
  const parts = typeList.map((single) => {
    switch (single) {
      case 'array': {
        const item = emitType(schema.items)
        // A union item type needs its own parentheses: `readonly "a" | "b"[]` is a
        // syntax error, `readonly ("a" | "b")[]` is not.
        return item.includes(' | ') ? `readonly (${item})[]` : `readonly ${item}[]`
      }
      case 'boolean':
        return 'boolean'
      case 'integer':
      case 'number':
        return 'number'
      case 'null':
        return 'null'
      case 'object':
        return isRecord(schema.properties)
          ? emitObjectLiteral(schema)
          : isRecord(schema.additionalProperties)
            ? `Record<string, ${emitType(schema.additionalProperties)}>`
            : 'Record<string, unknown>'
      case 'string':
        return Array.isArray(schema.enum)
          ? schema.enum.map((value) => literal(value)).join(' | ')
          : 'string'
      default:
        return 'unknown'
    }
  })
  if (parts.length > 0) return parts.join(' | ')
  if (Array.isArray(schema.enum)) return schema.enum.map((value) => literal(value)).join(' | ')
  if (isRecord(schema.properties)) return emitObjectLiteral(schema)
  if (isRecord(schema.additionalProperties))
    return `Record<string, ${emitType(schema.additionalProperties)}>`
  return 'unknown'
}

function emitObjectLiteral(schema) {
  const properties = isRecord(schema.properties) ? schema.properties : {}
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const members = Object.entries(properties).map(([key, value]) => {
    const optional = required.has(key) ? '' : '?'
    return `readonly ${propertyName(key)}${optional}: ${emitType(value)}`
  })
  if (members.length === 0) return 'Record<string, unknown>'
  return `{ ${members.join('; ')} }`
}

function propertyName(key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : literal(key)
}

function emitNamedSchema(name, schema) {
  if (isRecord(schema) && (schema.type === 'object' || isRecord(schema.properties))) {
    const properties = isRecord(schema.properties) ? schema.properties : {}
    const required = new Set(Array.isArray(schema.required) ? schema.required : [])
    const members = Object.entries(properties).map(([key, value]) => {
      const optional = required.has(key) ? '' : '?'
      return `  readonly ${propertyName(key)}${optional}: ${emitType(value)}`
    })
    if (members.length === 0) return `export type ${name} = Record<string, unknown>`
    return `export interface ${name} {\n${members.join('\n')}\n}`
  }
  return `export type ${name} = ${emitType(schema)}`
}

function resolveParameters(document, pathItem, operation) {
  const raw = [
    ...(Array.isArray(pathItem.parameters) ? pathItem.parameters : []),
    ...(Array.isArray(operation.parameters) ? operation.parameters : []),
  ]
  return raw.map((parameter) => resolveNode(document, parameter)).filter(isRecord)
}

function parameterType(parameter) {
  const schema = isRecord(parameter.schema) ? parameter.schema : {}
  return schema.type === 'integer' || schema.type === 'number' ? 'number' : 'string'
}

function pathParameterNames(path) {
  return [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1])
}

/** The request media types the generator knows how to serialize. */
const JSON_MEDIA_TYPE = 'application/json'
const FORM_MEDIA_TYPE = 'application/x-www-form-urlencoded'

/**
 * Picks the declared JSON or form schema of a request body. The route model
 * carries the media type with the schema so rendering can encode it: JSON
 * stays `JSON.stringify`, form bodies become `URLSearchParams`. The declared
 * schema is kept as written so the emitted body type stays the named one, and
 * a form body also carries its resolved schema, whose property names the
 * `URLSearchParams` rendering reads.
 */
function requestBodySchema(document, operation) {
  const requestBody = resolveNode(document, operation.requestBody)
  if (!isRecord(requestBody) || !isRecord(requestBody.content)) return null
  for (const mediaType of [JSON_MEDIA_TYPE, FORM_MEDIA_TYPE]) {
    const media = requestBody.content[mediaType]
    if (!isRecord(media)) continue
    const schema = media.schema
    if (schema === undefined || schema === null) continue
    const resolvedForm = mediaType === FORM_MEDIA_TYPE ? resolveNode(document, schema) : null
    return { formSchema: isRecord(resolvedForm) ? resolvedForm : null, mediaType, schema }
  }
  return null
}

/**
 * The JSON schema of a response component. The response `$ref` is resolved so
 * a named component (`#/components/responses/Actor`) is read; the schema inside
 * stays as written, so a `$ref` body still emits its named type.
 */
function responseJsonSchema(document, response) {
  const resolved = resolveNode(document, response)
  if (!isRecord(resolved) || !isRecord(resolved.content)) return null
  const json = resolved.content[JSON_MEDIA_TYPE]
  if (!isRecord(json)) return null
  const schema = json.schema
  return isRecord(schema) || Array.isArray(schema) ? schema : null
}

/** The emitted TypeScript type a response schema describes, or null. */
function responseSchemaType(schema) {
  if (schema === null) return null
  const type = emitType(schema)
  return type === 'unknown' ? null : type
}

/**
 * The declared failure types of one operation. Every non-2xx response with a
 * JSON body contributes the type its schema describes; a schema that emits the
 * fallback `unknown` contributes nothing. The order the statuses appear in the
 * contract is kept so generation stays deterministic, and a repeated type is
 * listed once.
 */
function failureTypes(document, operation) {
  const responses = isRecord(operation.responses) ? operation.responses : {}
  const types = []
  for (const [status, response] of Object.entries(responses)) {
    if (/^2/.test(status)) continue
    const type = responseSchemaType(responseJsonSchema(document, response))
    if (type !== null && !types.includes(type)) types.push(type)
  }
  return types
}

/** The success body schema of an operation, resolved through any `$ref`. */
function responseSchema(document, operation) {
  const responses = isRecord(operation.responses) ? operation.responses : {}
  for (const status of ['200', '201', '202', '204']) {
    const response = responses[status]
    if (response === undefined) continue
    const schema = responseJsonSchema(document, response)
    if (schema === null) continue
    return schema
  }
  return null
}

/** Builds the route model used for deterministic client generation. */
export function buildRoutes(document) {
  const routes = []
  const paths = isRecord(document.paths) ? document.paths : {}
  for (const [path, pathItem] of Object.entries(paths)) {
    if (!isRecord(pathItem)) continue
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method]
      if (!isRecord(operation) || typeof operation.operationId !== 'string') continue
      const parameters = resolveParameters(document, pathItem, operation)
      const body = requestBodySchema(document, operation)
      const requestBody = resolveNode(document, operation.requestBody)
      routes.push({
        bodyFormSchema: body?.formSchema ?? null,
        bodyMediaType: body?.mediaType ?? null,
        bodyRequired: isRecord(requestBody) && requestBody.required === true,
        bodySchema: body?.schema ?? null,
        failureTypes: failureTypes(document, operation),
        idempotencyRequired: method !== 'get' && operation['x-idempotency'] !== 'none',
        method,
        operationId: operation.operationId,
        path,
        pathParameters: pathParameterNames(path).map((name) => {
          const parameter = parameters.find(
            (candidate) => candidate.in === 'path' && candidate.name === name,
          )
          return { name, type: parameter === undefined ? 'string' : parameterType(parameter) }
        }),
        queryParameters: parameters
          .filter((parameter) => parameter.in === 'query')
          .map((parameter) => ({ name: parameter.name, type: parameterType(parameter) })),
        responseSchema: responseSchema(document, operation),
      })
    }
  }
  return routes
}

/**
 * The argument fields of a route, each with its own requiredness. The flag is
 * kept beside the text because an inline object type carries `?:` inside its
 * members: a substring check would read a required body as optional.
 */
function argFields(route) {
  const fields = []
  if (route.pathParameters.length > 0) {
    const members = route.pathParameters.map(
      (parameter) => `readonly ${propertyName(parameter.name)}: ${parameter.type}`,
    )
    fields.push({ required: true, text: `readonly path: { ${members.join('; ')} }` })
  }
  if (route.queryParameters.length > 0) {
    const members = route.queryParameters.map(
      (parameter) => `readonly ${propertyName(parameter.name)}?: ${parameter.type}`,
    )
    fields.push({ required: false, text: `readonly query?: { ${members.join('; ')} }` })
  }
  if (route.bodySchema !== null) {
    // A declared body is required unless the contract says otherwise; a form
    // endpoint has nothing to send without one, so its body is always required.
    const required = route.bodyRequired || route.bodyMediaType === FORM_MEDIA_TYPE
    const optional = required ? '' : '?'
    fields.push({ required, text: `readonly body${optional}: ${emitType(route.bodySchema)}` })
  }
  if (route.idempotencyRequired)
    fields.push({ required: true, text: 'readonly idempotencyKey: string' })
  fields.push({ required: false, text: 'readonly signal?: AbortSignal' })
  return fields
}

function renderArgumentList(route) {
  const fields = argFields(route)
  const hasRequired = fields.some((field) => field.required)
  const optional = hasRequired ? '' : '?'
  return `args${optional}: { ${fields.map((field) => field.text).join('; ')} }`
}

function outputType(route) {
  if (route.responseSchema === null) return 'unknown'
  const success = emitType(route.responseSchema)
  // The declared failure shapes ride beside the fallback every route already
  // has, so a refusal body a caller reads is typed as the contract describes.
  const failures = route.failureTypes.filter((type) => type !== 'ErrorEnvelope' && type !== success)
  return [...new Set([success, 'ErrorEnvelope', ...failures])].join(' | ')
}

/** Whether a form field's schema is an array, whose name repeats per item. */
function formFieldIsArray(property) {
  if (!isRecord(property)) return false
  return Array.isArray(property.type) ? property.type.includes('array') : property.type === 'array'
}

/**
 * Renders the `URLSearchParams` that carries a form body. Every declared field
 * is optional except those the schema requires; `undefined` is skipped so an
 * absent optional field is never sent as the string `undefined`, and an array
 * field appends one entry per item, which is how `application/x-www-form-
 * urlencoded` repeats a name.
 */
function renderFormBody(route, indent) {
  const lines = [`${indent}const form = new URLSearchParams()`]
  const schema = route.bodyFormSchema
  const properties = isRecord(schema) && isRecord(schema.properties) ? schema.properties : null
  if (properties === null) {
    lines.push(
      `${indent}for (const [key, value] of Object.entries(args.body as Readonly<Record<string, unknown>>)) {`,
    )
    lines.push(`${indent}  if (value === undefined) continue`)
    lines.push(`${indent}  if (Array.isArray(value)) {`)
    lines.push(`${indent}    for (const item of value) form.append(key, String(item))`)
    lines.push(`${indent}  } else {`)
    lines.push(`${indent}    form.set(key, String(value))`)
    lines.push(`${indent}  }`)
    lines.push(`${indent}}`)
    return lines
  }
  for (const [name, property] of Object.entries(properties)) {
    const access = `args.body.${propertyName(name)}`
    const literalName = literal(name)
    if (formFieldIsArray(property)) {
      lines.push(`${indent}if (${access} !== undefined) {`)
      lines.push(
        `${indent}  for (const value of ${access}) form.append(${literalName}, String(value))`,
      )
      lines.push(`${indent}}`)
    } else {
      lines.push(
        `${indent}if (${access} !== undefined) form.set(${literalName}, String(${access}))`,
      )
    }
  }
  return lines
}

function renderOperation(route) {
  const args = renderArgumentList(route)
  const lines = []
  lines.push(`    async ${route.operationId}(${args}): Promise<ApiResult<${outputType(route)}>> {`)
  const renderedPath = route.path.replace(
    /\{([^}]+)\}/g,
    (_match, name) => `\${encodeURIComponent(String(args.path.${propertyName(name)}))}`,
  )
  lines.push(`      const url = new URL(\`\${normalizedBase}/v1${renderedPath}\`)`)
  if (route.queryParameters.length > 0) {
    lines.push('      if (args?.query !== undefined) {')
    for (const parameter of route.queryParameters) {
      lines.push(
        `        if (args.query.${propertyName(parameter.name)} !== undefined) url.searchParams.set(${literal(parameter.name)}, String(args.query.${propertyName(parameter.name)}))`,
      )
    }
    lines.push('      }')
  }
  lines.push('      const headers: Record<string, string> = { ...defaultHeaders }')
  if (route.bodySchema !== null && route.bodyMediaType === FORM_MEDIA_TYPE) {
    lines.push(`      headers['content-type'] = ${literal(FORM_MEDIA_TYPE)}`)
    lines.push(...renderFormBody(route, '      '))
  } else if (route.bodySchema !== null) {
    lines.push("      if (args?.body !== undefined) headers['content-type'] = 'application/json'")
  }
  if (route.idempotencyRequired) {
    lines.push("      headers['idempotency-key'] = args.idempotencyKey")
  }
  lines.push('      const response = await transport.fetch(url, {')
  lines.push(`        method: ${literal(route.method.toUpperCase())},`)
  lines.push('        headers,')
  if (route.bodySchema !== null && route.bodyMediaType === FORM_MEDIA_TYPE) {
    lines.push('        body: form.toString(),')
  } else if (route.bodySchema !== null) {
    lines.push('        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),')
  }
  lines.push('        ...(args?.signal === undefined ? {} : { signal: args.signal }),')
  lines.push('      })')
  lines.push('      const text = await response.text()')
  lines.push('      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)')
  lines.push('      return {')
  lines.push(`        body: parsed as ${outputType(route)},`)
  lines.push("        requestId: response.headers.get('x-request-id'),")
  lines.push("        replay: response.headers.get('idempotency-replayed') === 'true',")
  lines.push("        retryAfter: response.headers.get('retry-after'),")
  lines.push('        status: response.status,')
  lines.push('      }')
  lines.push('    },')
  return lines
}

/** Deterministically emits the public TypeScript client from the pinned contract. */
export function generateClient({ document, provenance, sha256 }) {
  const lines = []
  lines.push('/**')
  lines.push(' * Generated from openapi/openapi.yaml. DO NOT EDIT BY HAND.')
  lines.push(' *')
  lines.push(` * Pinned source commit: ${provenance.sourceCommit}`)
  lines.push(` * Pinned source SHA-256: ${sha256}`)
  lines.push(' * Regenerate with: pnpm run api:generate')
  lines.push(' *')
  lines.push(' * This file depends only on the standard Web Fetch surface provided by the')
  lines.push(' * Node runtime. It never imports private implementation or domain code.')
  lines.push(' */')
  lines.push('')
  // The pinned commit and checksum stay in the header comment and in
  // openapi/PROVENANCE.json. They are deliberately not emitted as runtime
  // constants: nothing imports them, and a 40-hex assignment reads as a key to
  // the secret scanner, which then flags public revision provenance.
  lines.push('export interface ApiTransport {')
  lines.push('  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>')
  lines.push('}')
  lines.push('')
  lines.push('export interface ReadRequestOptions {')
  lines.push('  readonly signal?: AbortSignal')
  lines.push('}')
  lines.push('')
  lines.push('export interface MutatingRequestOptions {')
  lines.push('  readonly idempotencyKey: string')
  lines.push('  readonly signal?: AbortSignal')
  lines.push('}')
  lines.push('')
  lines.push('export interface ApiResult<ResponseType> {')
  lines.push('  readonly status: number')
  lines.push('  readonly body: ResponseType')
  lines.push('  readonly requestId: string | null')
  lines.push('  readonly replay: boolean')
  lines.push('  readonly retryAfter?: string | null')
  lines.push('}')
  lines.push('')

  const schemas = isRecord(document.components) ? document.components.schemas : null
  if (isRecord(schemas)) {
    const names = Object.keys(schemas).filter((name) => name !== 'ErrorEnvelope')
    for (const name of names) {
      if (!isRecord(schemas[name])) continue
      lines.push(emitNamedSchema(name, schemas[name]))
      lines.push('')
    }
    if (isRecord(schemas.ErrorEnvelope)) {
      lines.push(emitNamedSchema('ErrorEnvelope', schemas.ErrorEnvelope))
      lines.push('')
    }
  }

  const routes = buildRoutes(document)
  lines.push('export interface OpenCloudBoxClient {')
  for (const route of routes) {
    lines.push(
      `  ${route.operationId}(${renderArgumentList(route)}): Promise<ApiResult<${outputType(route)}>>`,
    )
  }
  lines.push('}')
  lines.push('')
  lines.push('export interface ClientOptions {')
  lines.push('  readonly transport?: ApiTransport')
  lines.push('  readonly headers?: Readonly<Record<string, string>>')
  lines.push('}')
  lines.push('')
  lines.push(
    'export function createClient(baseUrl: string, options: ClientOptions = {}): OpenCloudBoxClient {',
  )
  lines.push('  const transport = options.transport ?? (globalThis as unknown as ApiTransport)')
  lines.push('  const defaultHeaders = options.headers ?? {}')
  lines.push("  const normalizedBase = baseUrl.replace(/\\/v1\\/?$/, '').replace(/\\/$/, '')")
  lines.push('  return {')
  for (const route of routes) {
    lines.push(...renderOperation(route))
  }
  lines.push('  }')
  lines.push('}')
  lines.push('')
  return lines.join('\n')
}
