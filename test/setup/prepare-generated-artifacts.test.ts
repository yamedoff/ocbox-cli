import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { prepareGeneratedArtifacts } from './prepare-generated-artifacts.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function checkout(path: string, contents: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ocbox-prepare-generated-'))
  roots.push(root)
  await mkdir(join(root, path, '..'), { recursive: true })
  await writeFile(join(root, path), contents)
  return root
}

describe('refreshing generated artifacts before unit tests', () => {
  it('does nothing in a fresh checkout', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ocbox-prepare-fresh-'))
    roots.push(root)
    let builds = 0

    await prepareGeneratedArtifacts(root, () => {
      builds += 1
    })

    expect(builds).toBe(0)
    expect(existsSync(join(root, 'node_modules', '.cache'))).toBe(false)
  })

  for (const artifact of ['dist', 'dist.next', 'oclif.manifest.json', '.oclif.manifest.json']) {
    it(`refreshes ${artifact} once through the build entrypoint`, async () => {
      const root = await checkout(artifact, 'stale generated output')
      const calls: string[] = []

      await prepareGeneratedArtifacts(root, () => {
        calls.push(root)
      })

      expect(calls).toEqual([root])
      // No shared cache, moved stash or later restoration path is involved.
      expect(existsSync(join(root, 'node_modules', '.cache'))).toBe(false)
    })
  }

  it('does not itself delete generated output or create an artifact stash', async () => {
    const root = await checkout('dist/commands/providers.js', 'stale')
    await writeFile(join(root, 'oclif.manifest.json'), JSON.stringify({ version: '0.0.1' }))
    let builds = 0

    await prepareGeneratedArtifacts(root, () => {
      builds += 1
    })

    expect(builds).toBe(1)
    expect(await readFile(join(root, 'dist', 'commands', 'providers.js'), 'utf8')).toBe('stale')
    expect(existsSync(join(root, 'node_modules', '.cache'))).toBe(false)
  })

  it('fails the unit run if the build fails', async () => {
    const root = await checkout('dist/index.js', 'stale')

    await expect(
      prepareGeneratedArtifacts(root, () => {
        throw new Error('build failed')
      }),
    ).rejects.toThrow('build failed')
  })
})
