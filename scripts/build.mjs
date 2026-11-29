import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { replaceBuildOutput } from './lib/swap-build.mjs'

// Builds into dist.next and swaps it into dist only after every bundling step
// succeeded, so `ocbox` (bin -> dist/index.js) keeps working until the new
// build is complete. The command manifest is generated from the swapped dist.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const next = join(root, 'dist.next')

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', shell: true })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run('pnpm', ['exec', 'tsup', '--out-dir', 'dist.next'])
run('pnpm', ['exec', 'tsup', '--config', 'tsup.helper.config.ts', '--out-dir', 'dist.next'])
await replaceBuildOutput(next, join(root, 'dist'))
run('node', ['scripts/build-cli-manifest.mjs'])
