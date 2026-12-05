import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

/** A checkout with one current command plus stale versions of both oclif cache shapes. */
async function manifestFixture(version: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ocbox-manifest-regeneration-'))
  roots.push(root)
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'opencloudbox',
      version,
      type: 'module',
      oclif: {
        bin: 'ocbox',
        dirname: 'opencloudbox',
        commands: './dist/commands',
        topicSeparator: ' ',
      },
    }),
  )
  await cp(
    join(repoRoot, 'scripts', 'build-cli-manifest.mjs'),
    join(root, 'scripts', 'build-cli-manifest.mjs'),
  )
  await mkdir(join(root, 'dist', 'commands'), { recursive: true })
  await writeFile(
    join(root, 'dist', 'commands', 'current.js'),
    "import { Command } from '@oclif/core'; export default class Current extends Command { static id = 'current' }\n",
  )
  await symlink(join(repoRoot, 'node_modules'), join(root, 'node_modules'), 'junction')
  for (const name of ['oclif.manifest.json', '.oclif.manifest.json']) {
    await writeFile(
      join(root, name),
      JSON.stringify({
        version,
        commands: {
          stale: { id: 'stale', isESM: true, relativePath: ['dist', 'commands', 'stale.js'] },
        },
      }),
    )
  }
  return root
}

describe('oclif cache regeneration', () => {
  it('does not let a hidden same-version cache mask freshly compiled commands', async () => {
    const root = await manifestFixture('0.1.1')
    const script = join(root, 'scripts', 'build-cli-manifest.mjs')

    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      encoding: 'utf8',
      timeout: 30_000,
    })

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
    const manifest = JSON.parse(await readFile(join(root, 'oclif.manifest.json'), 'utf8')) as {
      commands: Record<string, unknown>
    }
    expect(Object.keys(manifest.commands)).toEqual(['current'])
    expect(existsSync(join(root, '.oclif.manifest.json'))).toBe(false)
  })
})
