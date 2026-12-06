import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parseYaml } from './openapi-yaml.mjs'
import { repositoryRoot } from './openapi-contract.mjs'

/**
 * The operation and schema surface of one OpenAPI document, in a stable order.
 *
 * The surface is the part of the contract a client can observe: every
 * `method path` with its `operationId`, and every component schema name. Two
 * documents with the same surface describe the same routes and the same named
 * shapes; a difference is exactly the drift a client must know about.
 */
export const surfacePath = join(repositoryRoot, 'openapi', 'SURFACE.json')

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace']

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Builds the sorted surface of a parsed OpenAPI document. */
export function buildSurface(document) {
  const operations = []
  const paths = isRecord(document.paths) ? document.paths : {}
  for (const [path, pathItem] of Object.entries(paths)) {
    if (!isRecord(pathItem)) continue
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method]
      if (!isRecord(operation) || typeof operation.operationId !== 'string') continue
      operations.push({ method: method.toUpperCase(), operationId: operation.operationId, path })
    }
  }
  operations.sort((left, right) =>
    `${left.path}\u0000${left.method}`.localeCompare(`${right.path}\u0000${right.method}`),
  )
  const components = isRecord(document.components) ? document.components : {}
  const schemas = isRecord(components.schemas) ? Object.keys(components.schemas).sort() : []
  const responses = isRecord(components.responses) ? Object.keys(components.responses).sort() : []
  return { operations, responses, schemas }
}

/** Reads and parses one OpenAPI YAML file into a surface. */
export function surfaceOfFile(path) {
  return buildSurface(parseYaml(readFileSync(path, 'utf8')))
}

/** The committed surface snapshot, or null when the file is missing. */
export function loadCommittedSurface() {
  try {
    return JSON.parse(readFileSync(surfacePath, 'utf8'))
  } catch {
    return null
  }
}

function keyOf(operation) {
  return `${operation.method} ${operation.path}`
}

/**
 * The exact differences between two surfaces, grouped so a failure can name
 * each one. An operation that keeps its `method path` but changes its
 * `operationId` is reported as a rename, because the generated client method
 * name changes with it.
 */
export function diffSurfaces(expected, actual) {
  const expectedByKey = new Map(expected.operations.map((entry) => [keyOf(entry), entry]))
  const actualByKey = new Map(actual.operations.map((entry) => [keyOf(entry), entry]))
  const missing = []
  const extra = []
  const renamed = []
  for (const [key, entry] of expectedByKey) {
    const found = actualByKey.get(key)
    if (found === undefined) missing.push(entry)
    else if (found.operationId !== entry.operationId)
      renamed.push({
        from: entry.operationId,
        method: entry.method,
        path: entry.path,
        to: found.operationId,
      })
  }
  for (const [key, entry] of actualByKey) {
    if (!expectedByKey.has(key)) extra.push(entry)
  }
  const listDiff = (expectedList, actualList) => {
    const actualSet = new Set(actualList)
    const expectedSet = new Set(expectedList)
    return {
      missing: expectedList.filter((name) => !actualSet.has(name)),
      extra: actualList.filter((name) => !expectedSet.has(name)),
    }
  }
  const schemas = listDiff(expected.schemas, actual.schemas)
  const responses = listDiff(expected.responses, actual.responses)
  const changed =
    missing.length > 0 ||
    extra.length > 0 ||
    renamed.length > 0 ||
    schemas.missing.length > 0 ||
    schemas.extra.length > 0 ||
    responses.missing.length > 0 ||
    responses.extra.length > 0
  return { changed, extra, missing, renamed, responses, schemas }
}

function formatOperation(operation) {
  return `${operation.method} ${operation.path} (${operation.operationId})`
}

/** Renders a diff as the lines a failure prints; empty when nothing changed. */
export function describeDiff(diff) {
  const lines = []
  for (const operation of diff.missing) lines.push(`  missing: ${formatOperation(operation)}`)
  for (const operation of diff.extra) lines.push(`  extra:   ${formatOperation(operation)}`)
  for (const rename of diff.renamed)
    lines.push(`  renamed: ${rename.method} ${rename.path} ${rename.from} -> ${rename.to}`)
  for (const name of diff.schemas.missing) lines.push(`  missing schema: ${name}`)
  for (const name of diff.schemas.extra) lines.push(`  extra schema:   ${name}`)
  for (const name of diff.responses.missing) lines.push(`  missing response: ${name}`)
  for (const name of diff.responses.extra) lines.push(`  extra response:   ${name}`)
  return lines
}
