import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const artifact = readFileSync(join(repositoryRoot, 'openapi', 'openapi.yaml'))
const provenance = JSON.parse(
  readFileSync(join(repositoryRoot, 'openapi', 'PROVENANCE.json'), 'utf8'),
) as { bytes: number; generated: string[]; sha256: string; sourceCommit: string }
const generated = readFileSync(join(repositoryRoot, 'src', 'api', 'generated', 'client.ts'), 'utf8')

describe('pinned OpenAPI contract', () => {
  it('matches the pinned commit and SHA-256 exactly', () => {
    const sha256 = createHash('sha256').update(artifact).digest('hex')
    expect(provenance.sourceCommit).toMatch(/^[0-9a-f]{40}$/)
    expect(provenance.sha256).toBe(sha256)
    expect(provenance.bytes).toBe(artifact.length)
    expect(provenance.generated).toContain('src/api/generated/client.ts')
  })

  it('embeds the pinned provenance in the generated client header', () => {
    // Provenance is a comment, not a runtime constant: a 40-hex assignment
    // reads as a key to the secret scanner even though it is a public commit.
    expect(generated).toContain(`Pinned source commit: ${provenance.sourceCommit}`)
    expect(generated).toContain(`Pinned source SHA-256: ${provenance.sha256}`)
    expect(generated).not.toContain('OPENAPI_SOURCE_COMMIT')
    expect(generated).not.toContain('OPENAPI_CHECKSUM')
    // The exported contract publishes the OAuth2 token operation, not the
    // retired CLI-specific token shapes the old copy carried.
    for (const name of ['OAuthTokenRequest', 'OAuthTokenResponse']) {
      expect(generated).toContain(`interface ${name}`)
    }
  })

  it('passes the regeneration drift and checksum gate', () => {
    const output = execFileSync(
      process.execPath,
      [join(repositoryRoot, 'scripts', 'check-api-contract.mjs')],
      {
        cwd: repositoryRoot,
        encoding: 'utf8',
      },
    )
    expect(output).toContain('API contract verified')
  })
})
