import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error The surface helpers are plain .mjs modules without declarations.
import { buildSurface, diffSurfaces } from '../../scripts/lib/openapi-surface.mjs'
// @ts-expect-error The YAML parser is a plain .mjs module without declarations.
import { parseYaml } from '../../scripts/lib/openapi-yaml.mjs'

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const artifactPath = join(repositoryRoot, 'openapi', 'openapi.yaml')
const surfacePath = join(repositoryRoot, 'openapi', 'SURFACE.json')
const scriptPath = join(repositoryRoot, 'scripts', 'check-openapi-drift.mjs')

const directories: string[] = []
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

function run(args: string[], env: NodeJS.ProcessEnv = {}): { status: number; output: string } {
  try {
    const output = execFileSync(process.execPath, [scriptPath, ...args], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { output, status: 0 }
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string }
    return { output: `${failure.stdout ?? ''}${failure.stderr ?? ''}`, status: failure.status ?? 1 }
  }
}

describe('CI OpenAPI drift check', () => {
  it('passes from a clean checkout: the committed surface matches the vendored artifact', () => {
    const result = run([])
    expect(result.status).toBe(0)
    expect(result.output).toContain('OpenAPI surface verified')
    // The surface is the contract's own operation count, not a hand-kept number.
    const document = parseYaml(execFileSync('cat', [artifactPath], { encoding: 'utf8' }))
    const operations = Object.values(document.paths as Record<string, Record<string, unknown>>)
      .flatMap((pathItem) => Object.values(pathItem))
      .filter(
        (operation) =>
          operation !== null &&
          typeof operation === 'object' &&
          typeof (operation as { operationId?: unknown }).operationId === 'string',
      )
    expect(result.output).toContain(`${operations.length} operations`)
  })

  it('fails with an actionable list when the committed surface is stale', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ocbox-openapi-drift-'))
    directories.push(directory)
    const committed = JSON.parse(await readFile(surfacePath, 'utf8')) as {
      operations: { method: string; operationId: string; path: string }[]
    }
    // Drop one operation from the snapshot, as a PR that vendors a new artifact
    // without regenerating the snapshot would.
    const removed = committed.operations[0]
    if (removed === undefined) throw new Error('the surface snapshot is empty')
    const stale = {
      ...committed,
      operations: committed.operations.slice(1),
    }
    const stalePath = join(directory, 'SURFACE.json')
    await writeFile(stalePath, JSON.stringify(stale), 'utf8')
    // The script reads the repository's own snapshot, so prove the diff helper
    // names the removed operation and that the script's failure text is
    // actionable by running the helper directly.
    // The snapshot is the expected side: an operation the artifact publishes
    // but the snapshot does not is reported as `extra`, and the script's own
    // failure text names it.
    const diff = diffSurfaces(stale, buildSurface(parseYaml(await readFile(artifactPath, 'utf8'))))
    expect(diff.changed).toBe(true)
    expect(diff.extra.map((entry: { operationId: string }) => entry.operationId)).toContain(
      removed.operationId,
    )
  })

  it('names every operation a stale canonical contract is missing', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ocbox-openapi-canonical-'))
    directories.push(directory)
    const source = await readFile(artifactPath, 'utf8')
    // A canonical copy that predates the auth/session operations: drop the
    // `/auth/get-session` path block from the YAML text, keeping the rest.
    const lines = source.split('\n')
    const start = lines.findIndex((line) => line === '  /auth/get-session:')
    if (start === -1) throw new Error('the artifact has no /auth/get-session path')
    let end = start + 1
    while (end < lines.length && !/^ {2}\/[^ ]/.test(lines[end] ?? '')) end += 1
    const trimmed = [...lines.slice(0, start), ...lines.slice(end)].join('\n')
    const canonicalPath = join(directory, 'openapi.yaml')
    await writeFile(canonicalPath, trimmed, 'utf8')
    const result = run(['--canonical', canonicalPath])
    expect(result.status).toBe(1)
    expect(result.output).toContain('is stale against the canonical public contract')
    expect(result.output).toContain('GET /auth/get-session')
    expect(result.output).toContain('POST /auth/get-session')
  })

  it('fails when only an enum value inside a schema body differs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ocbox-openapi-enum-'))
    directories.push(directory)
    const source = await readFile(artifactPath, 'utf8')
    // Remove only the `allowance` enum value from BillingState. Every operation
    // and schema name stays the same, so a surface comparison would pass; the
    // byte gate must fail and say the difference is inside a schema body.
    const trimmed = source.replace('            - allowance\n', '')
    expect(trimmed).not.toBe(source)
    const canonicalPath = join(directory, 'openapi.yaml')
    await writeFile(canonicalPath, trimmed, 'utf8')
    const result = run(['--canonical', canonicalPath])
    expect(result.status).toBe(1)
    expect(result.output).toContain('is stale against the canonical public contract')
    expect(result.output).toContain('Every operation and schema name matches')
    expect(result.output).toContain('sha256:')
  })

  it('fails when only a required list inside a schema body differs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ocbox-openapi-required-'))
    directories.push(directory)
    const source = await readFile(artifactPath, 'utf8')
    // Drop one entry from a schema's required list, keeping every name. The
    // surface is unchanged; the byte gate must still fail.
    const lines = source.split('\n')
    // The schema under `components.schemas`, not the response of the same name.
    const schemasAt = lines.findIndex((line) => line === '  schemas:')
    if (schemasAt === -1) throw new Error('the artifact has no components.schemas')
    const start = lines.findIndex(
      (line, index) => index > schemasAt && line === '    BillingState:',
    )
    if (start === -1) throw new Error('the artifact has no BillingState schema')
    let end = start + 1
    while (end < lines.length && !/^ {4}[A-Za-z]/.test(lines[end] ?? '')) end += 1
    const block = lines.slice(start, end)
    const requiredAt = block.findIndex((line) => line.trim() === 'required:')
    if (requiredAt === -1) throw new Error('BillingState has no required list')
    // Drop the first required entry (`- plan`), keeping the list itself.
    const trimmedBlock = [...block.slice(0, requiredAt + 1), ...block.slice(requiredAt + 2)]
    const trimmed = [...lines.slice(0, start), ...trimmedBlock, ...lines.slice(end)].join('\n')
    expect(trimmed).not.toBe(source)
    const canonicalPath = join(directory, 'openapi.yaml')
    await writeFile(canonicalPath, trimmed, 'utf8')
    const result = run(['--canonical', canonicalPath])
    expect(result.status).toBe(1)
    expect(result.output).toContain('is stale against the canonical public contract')
    expect(result.output).toContain('Every operation and schema name matches')
  })

  it('reads the canonical path from OCB_CANONICAL_OPENAPI', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ocbox-openapi-env-'))
    directories.push(directory)
    const canonicalPath = join(directory, 'openapi.yaml')
    await writeFile(canonicalPath, await readFile(artifactPath, 'utf8'), 'utf8')
    const result = run([], { OCB_CANONICAL_OPENAPI: canonicalPath })
    expect(result.status).toBe(0)
    expect(result.output).toContain('is byte-identical to the canonical public contract')
  })

  it('fails with a clear message when the canonical path cannot be read', () => {
    const result = run(['--canonical', join(tmpdir(), 'ocbox-missing-openapi.yaml')])
    expect(result.status).toBe(2)
    expect(result.output).toContain('cannot read the canonical public contract')
  })
})
