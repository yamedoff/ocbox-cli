import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  CHECKSUM_FILE_NAME,
  RELEASE_BASE_URL,
  releaseTarballName,
} from '../../src/release/source.js'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

interface PackageJson {
  name: string
  version: string
  private?: boolean
  scripts: Record<string, string>
  engines?: { node?: string }
  publishConfig?: {
    access?: string
    provenance?: boolean
  }
  devEngines?: {
    runtime?: {
      name?: string
      version?: string
      onFail?: string
    }
  }
}

async function readRepoFile(...segments: string[]): Promise<string> {
  return readFile(join(repoRoot, ...segments), 'utf8')
}

/** The text from `## <title>` up to (but not including) the next level-two heading. */
function section(readme: string, title: string): string {
  const heading = new RegExp(`^## ${title}$`, 'm').exec(readme)
  if (heading === null) {
    throw new Error(`README.md has no "## ${title}" section`)
  }
  const start = heading.index + heading[0].length
  const end = readme.indexOf('\n## ', start)
  return readme.slice(start, end === -1 ? undefined : end)
}

function githubOwnerAndRepo(): { owner: string; repo: string } {
  const [owner, repo] = new URL(RELEASE_BASE_URL).pathname.split('/').filter(Boolean)
  if (owner === undefined || repo === undefined) {
    throw new Error(`Cannot derive owner/repo from ${RELEASE_BASE_URL}`)
  }
  return { owner, repo }
}

/** A registry install of the CLI, which is not published and must not be offered. */
const REGISTRY_CLI_INSTALL =
  /\b(?:npm\s+(?:i|install)\s+(?:-g|--global)|pnpm\s+(?:add|install)\s+(?:-g|--global)|npx)\b[^\n]*\bopencloudbox\b/i

/** A `private` marker in any spelling a README might use for the package field. */
const PRIVATE_CLAIM = /(?:"private"|private)\s*:\s*true/i

describe('README install path', () => {
  it('leads with the release install from the repository scripts', async () => {
    const readme = await readRepoFile('README.md')
    const install = section(readme, 'Install')
    const pkg = JSON.parse(await readRepoFile('package.json')) as PackageJson
    const { owner, repo } = githubOwnerAndRepo()
    const tarball = releaseTarballName(pkg.version)

    // The script is served from the repository: latest/download/install.sh is
    // a 404 because the release assets are only the tarball, SHA256SUMS and LATEST.
    expect(install).toContain(`https://raw.githubusercontent.com/${owner}/${repo}/main/install.sh`)
    expect(install).not.toContain('latest/download/install.sh')
    expect(install).toContain(`https://raw.githubusercontent.com/${owner}/${repo}/main/install.ps1`)

    // The npm-from-tarball alternative names the release asset, not a registry.
    expect(install).toContain(
      `npm install -g https://github.com/${owner}/${repo}/releases/download/v${pkg.version}/${tarball}`,
    )

    // The primary path comes before the alternatives, and source is last.
    const scriptIndex = install.indexOf(
      `https://raw.githubusercontent.com/${owner}/${repo}/main/install.sh`,
    )
    const npmIndex = install.indexOf(`releases/download/v${pkg.version}/${tarball}`)
    const sourceIndex = install.indexOf('### Build from source')
    expect(scriptIndex).toBeGreaterThanOrEqual(0)
    expect(npmIndex).toBeGreaterThan(scriptIndex)
    expect(sourceIndex).toBeGreaterThan(npmIndex)

    // The source path keeps the release constants it builds locally.
    expect(install).toContain(`https://github.com/${owner}/${repo}.git`)
    expect(install).toContain(`cd ${repo}`)
    expect(install).toContain('pnpm install --frozen-lockfile')
    expect(install).toContain('pnpm run pack:release')
    expect(install).toContain('OCBOX_RELEASE_BASE')
    expect(install).toContain('"$PWD/dist/release"')
    expect(install).toContain('"$PWD\\dist\\release"')
    expect(install).toContain('install.ps1')
    expect(install).toContain(tarball)
    expect(install).toContain(CHECKSUM_FILE_NAME)
    expect(install).toContain('LATEST')
    // The prose names the release base the install script reads its assets
    // from, and never offers latest/download/install.sh (that path is a 404).
    expect(install).toContain(RELEASE_BASE_URL)
    expect(install).toContain('sha256sum --check SHA256SUMS')
    expect(install).toContain('shasum -a 256 --check SHA256SUMS')
    expect(install).not.toMatch(REGISTRY_CLI_INSTALL)

    const installIndex = install.indexOf('pnpm install --frozen-lockfile')
    const packIndex = install.indexOf('pnpm run pack:release')
    expect(installIndex).toBeGreaterThanOrEqual(0)
    expect(packIndex).toBeGreaterThan(installIndex)

    expect(await readRepoFile('install.sh')).toContain('OCBOX_RELEASE_BASE')
    expect(await readRepoFile('install.ps1')).toContain('OCBOX_RELEASE_BASE')
    expect(await readRepoFile('scripts', 'pack-release.mjs')).toContain(
      "join(root, 'dist', 'release')",
    )
    expect(pkg.scripts['pack:release']).toContain('scripts/pack-release.mjs')
    expect(pkg.scripts['pack:release']).toContain('pnpm run build')
  })

  it('states the Node.js minimum CI tests and the pinned development version', async () => {
    const readme = await readRepoFile('README.md')
    const install = section(readme, 'Install')
    const toolchain = section(readme, 'Toolchain')
    const pkg = JSON.parse(await readRepoFile('package.json')) as PackageJson

    const nodeVersion = pkg.devEngines?.runtime?.version
    if (nodeVersion === undefined) {
      throw new Error('package.json has no devEngines.runtime.version')
    }
    const engines = /^>=(\d+)$/.exec(pkg.engines?.node ?? '')
    if (engines === null) {
      throw new Error(`package.json engines.node is not a ">=N" floor: ${pkg.engines?.node}`)
    }
    // The floor, not the pinned version, is what an install needs, and CI runs
    // the unit and CLI suites on exactly that major (the Node 22 matrix row).
    expect(install).toContain(`Node.js ${engines[1]} or newer`)
    expect(install).toContain('`engines.node`')
    // The pin warns instead of refusing (OCB-K5): another Node 24 still installs and runs.
    expect(pkg.devEngines?.runtime?.onFail).toBe('warn')
    expect(install).toContain('warns on any other one')
    expect(install).toContain(`Node.js ${nodeVersion}`)
    expect(install).not.toMatch(/Requires Node\.js\s*[≥>]/)
    expect(install).toContain('devEngines')
    expect(toolchain).toContain(`Node.js \`${nodeVersion}\``)

    const ci = await readRepoFile('.github', 'workflows', 'ci.yml')
    expect(ci).toContain(`node: ${engines[1]}`)
  })

  it('states the publication state without an npm-registry install command', async () => {
    const readme = await readRepoFile('README.md')
    const install = section(readme, 'Install')
    const pkg = JSON.parse(await readRepoFile('package.json')) as PackageJson

    expect(pkg.name).toBe('opencloudbox')
    expect(install).toContain(`${pkg.name}@${pkg.version}`)
    expect(install).toMatch(
      /\bnpm\b[^\n]*\b(?:not|isn't)\b[^\n]*\bpublished\b|\b(?:not|isn't)\b[^\n]*\b(?:on|to)\s+npm\b/i,
    )
    expect(pkg.publishConfig?.access).toBe('public')
    expect(install).toMatch(/publishConfig\.access[^\n]*\bis\b[^\n]*\bpublic\b/i)
    expect(readme).not.toMatch(REGISTRY_CLI_INSTALL)

    if (pkg.private === true) {
      expect(readme).toMatch(PRIVATE_CLAIM)
    } else {
      expect(readme).not.toMatch(PRIVATE_CLAIM)
    }
  })

  it('documents ocbox update and its --check flag', async () => {
    const readme = await readRepoFile('README.md')
    const update = section(readme, 'Update')

    expect(update).toContain('ocbox update --check')
    expect(update).toContain('ocbox update')
    expect(update).toMatch(/same source the install script uses/i)
    expect(update).toMatch(/SHA-256|SHA256SUMS/)
    expect(update).toMatch(/checksum mismatch/i)
    // The install script is the documented install; update never offers a
    // registry install of the unpublished package.
    expect(update).not.toMatch(REGISTRY_CLI_INSTALL)
  })

  it('says in the README that the checksum covers only the release tarball', async () => {
    const readme = await readRepoFile('README.md')
    const update = section(readme, 'Update')

    // npm installs the package's dependencies from the npm registry after the
    // verified tarball; the README must not let the checksum sentence imply
    // more than it proves. It names the registry, says those packages are not
    // checked against SHA256SUMS, and names the dependencies npm fetches.
    expect(update).toMatch(/checksum covers the release tarball only/i)
    expect(update).toMatch(/npm registry/i)
    expect(update).toMatch(/not check(?:ed)? them against `?SHA256SUMS/i)
    for (const dependency of ['@oclif/core', 'smol-toml', 'zod']) {
      expect(update).toContain(dependency)
    }
  })

  it('says the same in the update command help', async () => {
    const Update = (await import('../../src/commands/update.js')).default
    const help = Update.description

    expect(help).toMatch(/checksum covers the tarball only/i)
    expect(help).toMatch(/npm registry/i)
    expect(help).toMatch(/not checked against SHA256SUMS/i)
  })

  it('reads stored logs between exec and stop in the first-box journey', async () => {
    const readme = await readRepoFile('README.md')
    const journey = section(readme, 'Your first box')
    const execIndex = journey.indexOf('ocbox exec --timeout-seconds')
    const execOutput = /execution (exe_[a-z0-9]+) accepted/.exec(journey)
    const execId = execOutput?.[1]
    if (execId === undefined) {
      throw new Error('README.md first-box journey has no accepted execution ID')
    }
    const logsIndex = journey.indexOf(`ocbox logs ${execId}`)
    const stopIndex = journey.indexOf('ocbox stop')

    expect(execIndex).toBeGreaterThanOrEqual(0)
    expect(logsIndex).toBeGreaterThan(execIndex)
    expect(stopIndex).toBeGreaterThan(logsIndex)
    expect(journey).toMatch(/### \d+\. Read stored logs/)
  })

  it('documents workspace discovery and explicit shell commands', async () => {
    const readme = await readRepoFile('README.md')
    const journey = section(readme, 'Your first box')
    const sync = section(readme, 'Sync to a hosted sandbox')

    expect(journey).toContain("box's workspace folder")
    expect(journey).toContain('ocbox exec -- pwd')
    expect(sync).toContain('ocbox exec -- pwd')
    expect(sync).not.toContain('/workspace/<projectId>')

    expect(journey).toContain('not evaluated by a shell')
    expect(journey).toContain("ocbox exec -- sh -c '")
    expect(journey).toContain('ocbox exec -- cat picked.txt')
    expect(journey).toContain('The second command prints `two`.')
    expect(journey).toContain('`--shell COMMAND`')
    expect(journey).toContain('/bin/bash -lc')
  })

  it('walks through pull and snapshots with their conflict and deletion controls', async () => {
    const readme = await readRepoFile('README.md')
    const journey = section(readme, 'Your first box')

    expect(journey).toContain('ocbox sync pull')
    expect(journey).toContain('--keep-local')
    expect(journey).toContain('--overwrite-local')
    expect(journey).toContain('--overwrite-local --delete --yes')

    expect(journey).toContain('ocbox snapshot save')
    expect(journey).toContain('ocbox snapshot list')
    expect(journey).toContain('ocbox snapshot restore <snapshot-id>')
    expect(journey).toContain('ocbox snapshot delete <snapshot-id> --yes')
    expect(journey).toContain('--no-wait')
    expect(journey).toContain('interactive prompt')
  })

  it('explains how to leave an errored Session', async () => {
    const readme = await readRepoFile('README.md')
    const error = section(readme, 'If a Session is in error')

    expect(error).toContain('does not resume a selected Session whose state is `error`')
    expect(error).toContain(
      'Session <id> is in state error; run `ocbox start --new` to create a new Session, or `ocbox destroy --yes` to remove it.',
    )
    expect(error).toMatch(/creates and selects a new Session without deleting the old\s+one/)
    expect(error).toContain('ocbox start --new')
    expect(error).toContain('ocbox destroy --yes')
  })
})
