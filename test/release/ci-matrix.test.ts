import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const workflowPath = join(repoRoot, '.github', 'workflows', 'ci.yml')
const packageJson = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>
}

/**
 * The workflow's `validate` and `install` jobs run the contributor checks on
 * every supported OS. These assertions keep the OS coverage and the commands
 * they run from drifting: a matrix that loses an OS or an install/build/test
 * step would otherwise still pass this repository's own test run on Linux.
 */
const workflow = await readFile(workflowPath, 'utf8')

/** The text of the job block whose two-space-indented key is `jobId`. */
function jobBlock(text: string, jobId: string): string {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line === `  ${jobId}:`)
  if (start === -1) throw new Error(`ci.yml has no "${jobId}" job`)
  const body: string[] = []
  for (const line of lines.slice(start + 1)) {
    // Every other job begins at two-space indentation; inside this job nothing
    // can be less indented than its `runs-on:`/`steps:` keys.
    if (/^ {2}\S/.test(line)) break
    body.push(line)
  }
  return body.join('\n')
}

describe('CI OS matrix', () => {
  const validate = jobBlock(workflow, 'validate')
  const install = jobBlock(workflow, 'install')

  it('runs the validate job on Linux, macOS and Windows hosted runners', () => {
    expect(validate).toMatch(/runs-on:\s*\$\{\{\s*matrix\.os\s*\}\}/)
    for (const os of ['ubuntu-latest', 'macos-latest', 'windows-latest']) {
      expect(validate).toContain(os)
    }
    // A matrix restricted to hosted runners: self-hosted or a custom label
    // would silently narrow the OS coverage this job exists to provide.
    expect(validate).not.toContain('self-hosted')
  })

  it('installs from the lockfile, typechecks, builds and runs the unit tests', () => {
    for (const command of [
      'pnpm install --frozen-lockfile',
      'pnpm run typecheck',
      'pnpm run build',
      'pnpm run test',
    ]) {
      expect(validate).toContain(command)
    }
    // The Node 22 compatibility lane re-runs the unit suite explicitly.
    expect(validate).toContain('pnpm --config.runtimeOnFail=ignore run test:unit')
  })

  it('runs the install script against the locally packed release on every OS', () => {
    for (const os of ['ubuntu-latest', 'macos-latest', 'windows-latest']) {
      expect(install).toContain(os)
    }
    expect(install).toMatch(/runs-on:\s*\$\{\{\s*matrix\.os\s*\}\}/)
    // The script is pointed at dist/release, never at a real network release.
    expect(install).toContain('pnpm run pack:release')
    expect(install).toContain('node scripts/test-install.mjs')
    expect(install).not.toMatch(/curl[^\n]*github\.com\/[^\n]*releases/)
    // No live-service credentials: this gate installs a local artifact only.
    expect(install).not.toMatch(/secrets\./)
  })

  it('runs the packed installed-CLI journey self-test in the validate job', () => {
    // It installs the packed program and starts every command, on every OS.
    expect(packageJson.scripts['accept:installed']).toBe('node scripts/accept-installed.mjs')
    expect(validate).toContain('pnpm run accept:installed')
    expect(validate.indexOf('pnpm run cli:smoke')).toBeLessThan(
      validate.indexOf('pnpm run accept:installed'),
    )
  })

  it('pins every action by commit SHA and grants contents: read', () => {
    expect(workflow).toMatch(/^permissions:\s*\n\s+contents:\s*read\s*$/m)
    const uses = [...workflow.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)].map((match) =>
      String(match[1]),
    )
    expect(uses.length).toBeGreaterThan(0)
    for (const action of uses) {
      expect(action, `${action} must be pinned to a 40-hex commit SHA`).toMatch(/@[0-9a-f]{40}$/)
    }
  })

  it('keeps the contract gate secret-free and network-free', () => {
    // `api:check` compares the requests in the source with the vendored contract, so no job here
    // needs a secret, a token or the network.
    expect(workflow).not.toMatch(/secrets\./)
    expect(workflow).not.toMatch(/OCB_PRODUCT_REPO/)
    expect(validate).toContain('pnpm run api:check')
    expect(packageJson.scripts['api:check']).toBe('node scripts/check-api-contract.mjs')
  })

  it('keeps the install-script job runnable with the contributor scripts', () => {
    // The install steps invoke exactly these scripts; a rename in package.json
    // without the workflow update would leave the gate testing nothing.
    expect(packageJson.scripts['pack:release']).toBeDefined()
    expect(packageJson.scripts['test:unit']).toBeDefined()
  })
})
