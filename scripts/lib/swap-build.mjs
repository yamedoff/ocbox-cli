import { copyFile, mkdir, readdir, rm } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'

async function filesUnder(root) {
  try {
    const entries = await readdir(root, { recursive: true, withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => relative(root, join(entry.parentPath ?? entry.path, entry.name)))
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

/** Entry files are written last so they never import a chunk that is not there yet. */
function isEntry(path) {
  return !path.includes(sep) && !path.includes('/') && /^(index|execution-helper)\.js$/.test(path)
}

/**
 * Moves a finished build from `next` into `target` without ever leaving
 * `target` empty. The old approach (tsup `clean: true` on `dist`) deleted the
 * installed CLI before the new one existed, so a failed or interrupted build
 * on a fresh machine left `ocbox` missing. Here the new files are copied over
 * the old ones (chunks first, entry points last), and only then are files the
 * new build no longer has removed. A failed build never reaches this step and
 * leaves the previous `target` untouched.
 */
export async function replaceBuildOutput(next, target) {
  const fresh = await filesUnder(next)
  if (fresh.length === 0) throw new Error(`The new build at ${next} is empty; ${target} was kept`)
  const ordered = [...fresh.filter((path) => !isEntry(path)), ...fresh.filter(isEntry)]
  for (const path of ordered) {
    await mkdir(dirname(join(target, path)), { recursive: true })
    await copyFile(join(next, path), join(target, path))
  }
  const keep = new Set(fresh)
  for (const path of await filesUnder(target)) {
    if (!keep.has(path)) await rm(join(target, path), { force: true })
  }
  await rm(next, { recursive: true, force: true })
}
