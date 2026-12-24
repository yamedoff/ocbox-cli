import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as Record<string, unknown>

describe('the package', () => {
  it('has what the install scripts and the release workflow count on', () => {
    expect(manifest).toMatchObject({
      name: 'opencloudbox',
      bin: { ocbox: './dist/index.js', opencloudbox: './dist/index.js' },
      engines: { node: '>=22' },
      publishConfig: { access: 'public', provenance: true },
    })
  })

  it('needs no other package to run', () => {
    expect(manifest).not.toHaveProperty('dependencies')
  })
})
