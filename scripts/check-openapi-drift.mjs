/**
 * CI OpenAPI drift check.
 *
 *   node scripts/check-openapi-drift.mjs                 # committed surface vs the vendored artifact
 *   node scripts/check-openapi-drift.mjs --canonical <path>  # vendored artifact vs a canonical public copy
 *   node scripts/check-openapi-drift.mjs --write         # rewrite openapi/SURFACE.json from the artifact
 *
 * `OCB_CANONICAL_OPENAPI` names the canonical copy when `--canonical` is not
 * passed, so a workflow that has a product checkout can wire the comparison
 * without changing the command line.
 *
 * Two checks, both safe from a clean checkout with no network and no build:
 *
 * 1. The committed `openapi/SURFACE.json` must match the surface of the
 *    vendored `openapi/openapi.yaml`. That snapshot is what makes a silent
 *    contract change visible in review: a PR that vendors a new artifact
 *    without regenerating the snapshot fails here, and the failure names every
 *    added, removed or renamed operation and every schema that moved.
 *
 * 2. With `--canonical <path>`, the vendored artifact must be byte-identical
 *    to the canonical public contract exported by the hosted product. A
 *    surface comparison alone would miss a changed enum value or a new
 *    required field inside a schema that keeps its name, so the gate is byte
 *    equality; the surface diff is printed only as the actionable diagnostic
 *    that names what moved. The check never fetches the network itself, so it
 *    runs the same on a laptop and on a runner.
 *
 * Exit code 1 on drift, with the exact operations and schemas listed.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { relative } from 'node:path'

import { artifactPath, repositoryRoot } from './lib/openapi-contract.mjs'
import { parseYaml } from './lib/openapi-yaml.mjs'
import {
  buildSurface,
  describeDiff,
  diffSurfaces,
  loadCommittedSurface,
  surfaceOfFile,
  surfacePath,
} from './lib/openapi-surface.mjs'

/** The lowercase hex SHA-256 of a byte buffer, for the drift diagnostics. */
function sha256Of(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

const args = process.argv.slice(2)
const canonicalIndex = args.indexOf('--canonical')
// biome-ignore lint/complexity/useLiteralKeys: NodeJS.ProcessEnv is an index signature (TS4111)
const environmentCanonical = process.env['OCB_CANONICAL_OPENAPI']?.trim() || undefined
const canonicalPath = canonicalIndex === -1 ? environmentCanonical : args[canonicalIndex + 1]
const write = args.includes('--write')

if (canonicalIndex !== -1 && (canonicalPath === undefined || canonicalPath.startsWith('--'))) {
  console.error('Usage: node scripts/check-openapi-drift.mjs [--canonical <path>] [--write]')
  process.exit(2)
}

const artifact = surfaceOfFile(artifactPath)

if (write) {
  writeFileSync(surfacePath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8')
  console.log(
    `Wrote ${relative(repositoryRoot, surfacePath)}: ${artifact.operations.length} operations, ` +
      `${artifact.schemas.length} schemas, ${artifact.responses.length} responses`,
  )
  process.exit(0)
}

let failed = false

const committed = loadCommittedSurface()
if (committed === null) {
  console.error(
    `OpenAPI surface drift: ${relative(repositoryRoot, surfacePath)} is missing. ` +
      'Run `pnpm run api:surface` and commit the result.',
  )
  failed = true
} else {
  const diff = diffSurfaces(committed, artifact)
  if (diff.changed) {
    console.error(
      `OpenAPI surface drift: ${relative(repositoryRoot, surfacePath)} does not match ` +
        `${relative(repositoryRoot, artifactPath)}. The vendored contract changed without ` +
        'regenerating the surface snapshot. Run `pnpm run api:surface` and commit the result, ' +
        'and review every operation below as a client-visible change:',
    )
    for (const line of describeDiff(diff)) console.error(line)
    failed = true
  }
}

if (canonicalPath !== undefined) {
  let canonicalBytes
  let canonical
  try {
    canonicalBytes = readFileSync(canonicalPath)
    canonical = buildSurface(parseYaml(canonicalBytes.toString('utf8')))
  } catch (error) {
    console.error(
      `OpenAPI drift check: cannot read the canonical public contract at ${canonicalPath}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(2)
  }
  // Success is byte equality with the canonical artifact, not surface equality.
  // The surface names operations and schemas; it cannot see a changed enum
  // value, a new required field or a narrowed type inside a schema that keeps
  // its name. The vendored file is a verbatim copy of the canonical export, so
  // any byte difference is drift. The surface diff below is kept only as the
  // actionable diagnostic that names what moved.
  const vendoredBytes = readFileSync(artifactPath)
  const byteEqual = vendoredBytes.equals(canonicalBytes)
  const diff = diffSurfaces(canonical, artifact)
  if (!byteEqual) {
    console.error(
      'OpenAPI drift: the vendored openapi/openapi.yaml is stale against the canonical public ' +
        `contract (${canonicalPath}). Vendor the canonical artifact, repin openapi/PROVENANCE.json ` +
        'to its SHA-256 and byte length, then run `pnpm run api:generate` and `pnpm run api:surface`. ' +
        `The vendored file is ${vendoredBytes.length} bytes (sha256:${sha256Of(vendoredBytes)}); the ` +
        `canonical file is ${canonicalBytes.length} bytes (sha256:${sha256Of(canonicalBytes)}).`,
    )
    if (diff.changed) {
      console.error('The operations and schemas that differ:')
      for (const line of describeDiff(diff)) console.error(line)
    } else {
      console.error(
        'Every operation and schema name matches, so the difference is inside a schema body ' +
          '(an enum value, a required list or a type). Compare the two files directly.',
      )
    }
    failed = true
  } else {
    console.log(
      `OpenAPI drift check: the vendored artifact is byte-identical to the canonical public ` +
        `contract (${artifact.operations.length} operations, ${artifact.schemas.length} schemas, ` +
        `sha256:${sha256Of(vendoredBytes)})`,
    )
  }
}

if (failed) process.exit(1)

console.log(
  `OpenAPI surface verified: ${artifact.operations.length} operations, ` +
    `${artifact.schemas.length} schemas, ${artifact.responses.length} responses`,
)
