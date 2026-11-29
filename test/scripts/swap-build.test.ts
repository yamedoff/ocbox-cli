import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error The build helper is a plain .mjs script without declarations.
import { replaceBuildOutput } from '../../scripts/lib/swap-build.mjs'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function tree(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'ocbox-swap-'))
  roots.push(root)
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), content)
  }
  return root
}

describe('build output swap', () => {
  it('replaces dist with the new build and drops files the new build no longer has', async () => {
    const target = await tree({
      'index.js': 'old',
      'chunk-OLD.js': 'old chunk',
      'commands/start.js': 'old',
    })
    const next = await tree({
      'index.js': 'new',
      'chunk-NEW.js': 'new chunk',
      'commands/start.js': 'new',
    })
    await replaceBuildOutput(next, target)
    expect(await readFile(join(target, 'index.js'), 'utf8')).toBe('new')
    expect(await readFile(join(target, 'commands', 'start.js'), 'utf8')).toBe('new')
    expect((await readdir(target)).sort()).toEqual(['chunk-NEW.js', 'commands', 'index.js'])
    await expect(readdir(next)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps the existing dist when the new build is empty', async () => {
    const target = await tree({ 'index.js': 'old' })
    const next = await tree({})
    await expect(replaceBuildOutput(next, target)).rejects.toThrow(/was kept/)
    expect(await readFile(join(target, 'index.js'), 'utf8')).toBe('old')
  })
})
