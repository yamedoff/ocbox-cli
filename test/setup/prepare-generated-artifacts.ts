import { spawnSync } from 'node:child_process'
import { access } from 'node:fs/promises'
import { join } from 'node:path'

const GENERATED_PATHS = [
  'dist',
  'dist.next',
  'oclif.manifest.json',
  '.oclif.manifest.json',
] as const

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** Refreshes generated output using the repo's normal build entrypoint. */
function buildCurrentSource(root: string): void {
  const result = spawnSync(process.execPath, ['scripts/build.mjs'], {
    cwd: root,
    stdio: 'inherit',
  })
  if (result.error !== undefined) {
    throw new Error('Could not start the build before unit tests', { cause: result.error })
  }
  if (result.status !== 0 || result.signal !== null) {
    throw new Error('The build before unit tests did not complete successfully')
  }
}

/**
 * A stale generated manifest or `dist` can make otherwise source-only unit
 * tests import commands from another version of the checkout. If such output
 * exists, replace it through `scripts/build.mjs` before testing. With no build
 * directory there is nothing to refresh, so a fresh checkout stays unchanged.
 *
 * Nothing is moved into a shared cache, and nothing is subsequently restored.
 * Tests exercise the actual generated artifacts at package.json's version. A
 * build that runs concurrently owns the same normal build-output contract it
 * has when invoked outside tests; no test hook deletes that newer output.
 */
export async function prepareGeneratedArtifacts(
  root: string,
  build: () => void | Promise<void> = () => buildCurrentSource(root),
): Promise<void> {
  for (const path of GENERATED_PATHS) {
    if (await exists(join(root, path))) {
      await build()
      return
    }
  }
}
