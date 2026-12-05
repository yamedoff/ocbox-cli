import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CHECKSUM_FILE_NAME,
  expectedReleaseAssetNames,
  INSTALL_POWERSHELL_URL,
  INSTALL_SCRIPT_URL,
  LATEST_FILE_NAME,
  RELEASE_DOWNLOAD_URL_PREFIX,
  RELEASES_API_URL,
  REPOSITORY_URL,
  releaseTarballName,
} from '../../src/release/source.js'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const workflowPath = join(repoRoot, '.github', 'workflows', 'published-install.yml')

/**
 * The published-install gate exists to prove the release as users get it. These
 * tests pin the parts a green local `pack:release` run cannot prove: the exact
 * published tag is selected, the documented public URLs are the ones executed,
 * the independently downloaded tarball is checked against the published
 * SHA256SUMS, and the installed CLI reports that tag.
 *
 * The executable tests below run the workflow's own `run:` blocks against
 * fixtures, so a step that only checks an exit code (or silently reads
 * `latest`) fails here even when the workflow file itself is present.
 */

// Every test depends on the workflow: the beforeEach read makes a checkout
// without it fail each test instead of quietly skipping the checks.
let workflow = ''

const directories: string[] = []
const skipOnWindows = process.platform === 'win32'

beforeEach(async () => {
  workflow = await readFile(workflowPath, 'utf8')
})

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

function indentation(line: string): number {
  return /^(\s*)/.exec(line)?.[1]?.length ?? 0
}

/** The text of the job block whose two-space-indented key is `jobId`. */
function jobBlock(text: string, jobId: string): string {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line === `  ${jobId}:`)
  if (start === -1) throw new Error(`published-install.yml has no "${jobId}" job`)
  const body: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/.test(line)) break
    body.push(line)
  }
  return body.join('\n')
}

/** Lines belonging to one `- name:` step, stopping before the next step. */
function stepLines(workflowText: string, name: string): string[] {
  const lines = workflowText.split(/\r?\n/)
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`)
  if (start === -1) throw new Error(`published-install.yml has no step named "${name}"`)
  const end = lines.findIndex((line, index) => index > start && /^\s*- name:/.test(line))
  return lines.slice(start, end === -1 ? lines.length : end)
}

function stepText(workflowText: string, name: string): string {
  return stepLines(workflowText, name).join('\n')
}

/** Body of the step's `run: |` block, dedented so bash can execute it. */
function runBlock(workflowText: string, name: string): string {
  const lines = stepLines(workflowText, name)
  const runIndex = lines.findIndex((line) => /^\s*run:\s*\|/.test(line))
  if (runIndex === -1) throw new Error(`step "${name}" has no run: | block`)
  const runIndent = indentation(lines[runIndex] ?? '')

  const body: string[] = []
  for (const line of lines.slice(runIndex + 1)) {
    if (line.trim() === '') {
      body.push('')
      continue
    }
    if (indentation(line) <= runIndent) break
    body.push(line)
  }

  const nonBlank = body.filter((line) => line.trim() !== '')
  if (nonBlank.length === 0) throw new Error(`step "${name}" has an empty run: | block`)
  const base = Math.min(...nonBlank.map(indentation))
  return body.map((line) => line.slice(base)).join('\n')
}

/** The `on:` trigger block, up to the workflow's first top-level key after it. */
function triggerBlock(text: string): string {
  const start = text.indexOf('on:')
  const end = text.indexOf('\npermissions:', start)
  if (start === -1 || end === -1) throw new Error('published-install.yml has no on: block')
  return text.slice(start, end)
}

async function makeTempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  directories.push(directory)
  return directory
}

function commandOutput(result: {
  readonly stdout: string | Buffer | null
  readonly stderr: string | Buffer | null
}): string {
  return `${result.stdout ?? ''}${result.stderr ?? ''}`
}

/** A local repository with one commit and an optional tag, reachable by `git ls-remote`. */
async function makeTaggedRepository(tag?: string): Promise<string> {
  const root = await makeTempDir('ocbox-published-tag-')
  execFileSync('git', ['init', '-q'], { cwd: root })
  execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: root })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root })
  await writeFile(join(root, 'README.md'), '# fixture\n')
  execFileSync('git', ['add', '.'], { cwd: root })
  execFileSync('git', ['commit', '-q', '-m', 'fixture'], { cwd: root })
  if (tag !== undefined) execFileSync('git', ['tag', tag], { cwd: root })
  return root
}

/** A fixture release served under the tag-addressed path the workflow downloads. */
async function makePublishedFixture(options: {
  tag: string
  checksum?: 'match' | 'mismatch' | 'missing'
}): Promise<{ downloadBase: string }> {
  const root = await makeTempDir('ocbox-published-assets-')
  const version = options.tag.replace(/^v/, '')
  const asset = releaseTarballName(version)
  const releaseDirectory = join(root, 'releases', 'download', options.tag)
  await mkdir(releaseDirectory, { recursive: true })

  const bytes = Buffer.from(`fixture tarball for ${options.tag}\n`)
  await writeFile(join(releaseDirectory, asset), bytes)
  const digest = createHash('sha256').update(bytes).digest('hex')

  const checksum = options.checksum ?? 'match'
  if (checksum === 'match') {
    await writeFile(join(releaseDirectory, CHECKSUM_FILE_NAME), `${digest}  ${asset}\n`)
  } else if (checksum === 'mismatch') {
    await writeFile(join(releaseDirectory, CHECKSUM_FILE_NAME), `${'0'.repeat(64)}  ${asset}\n`)
  } else {
    await writeFile(join(releaseDirectory, CHECKSUM_FILE_NAME), `${digest}  ocbox-9.9.9.tgz\n`)
  }
  return { downloadBase: `file://${join(root, 'releases', 'download')}` }
}

/**
 * A fixture release metadata response in the shape GitHub documents for
 * `GET /repos/{owner}/{repo}/releases/tags/{tag}`: a release object whose
 * `assets` array lists each uploaded asset's `name`. `assets` defaults to the
 * three files pack-release writes; `tag_name` defaults to the tag under test,
 * so a test names only the field it is breaking.
 */
async function makeReleaseMetadata(options: {
  tag: string
  version: string
  tagName?: string
  assetNames?: readonly string[]
  assetEntries?: readonly unknown[]
  draft?: boolean
  raw?: string
}): Promise<string> {
  const root = await makeTempDir('ocbox-published-metadata-')
  const names = options.assetNames ?? expectedReleaseAssetNames(options.version)
  const body =
    options.raw ??
    JSON.stringify({
      tag_name: options.tagName ?? options.tag,
      draft: options.draft ?? false,
      prerelease: false,
      name: options.tag,
      assets:
        options.assetEntries ??
        names.map((name, index) => ({
          id: index + 1,
          name,
          state: 'uploaded',
          content_type: 'application/octet-stream',
          browser_download_url: `https://github.com/yamedoff/ocbox-cli/releases/download/${options.tag}/${name}`,
        })),
    })
  const file = join(root, 'release.json')
  await writeFile(file, body)
  return file
}

/** An installed `ocbox` shim and its `opencloudbox` alias on a private PATH. */
async function makeInstalledCli(options: {
  version: string
  /** The version the `opencloudbox` alias reports; defaults to `version`. */
  aliasVersion?: string
  /** `false` leaves the alias out, as a tarball without that bin entry would. */
  aliasPresent?: boolean
  helpExitsZero?: boolean
  helpHasUsage?: boolean
}): Promise<{ binDirectory: string }> {
  const binDirectory = await makeTempDir('ocbox-published-bin-')
  const shim = (version: string) =>
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then',
      `  echo "opencloudbox/${version} linux-x64 node-v24.20.0"`,
      '  exit 0',
      'fi',
      'if [ "$1" = "--help" ]; then',
      ...(options.helpHasUsage === false ? [] : ["  echo 'USAGE'"]),
      ...(options.helpExitsZero === false ? ['  exit 1'] : ['  exit 0']),
      'fi',
      'exit 1',
      '',
    ].join('\n')
  await writeFile(join(binDirectory, 'ocbox'), shim(options.version))
  await chmod(join(binDirectory, 'ocbox'), 0o755)
  if (options.aliasPresent !== false) {
    await writeFile(
      join(binDirectory, 'opencloudbox'),
      shim(options.aliasVersion ?? options.version),
    )
    await chmod(join(binDirectory, 'opencloudbox'), 0o755)
  }
  return { binDirectory }
}

describe('published install workflow: public release instead of the local pack', () => {
  const job = () => jobBlock(workflow, 'install')

  it('installs on fresh Linux, macOS and Windows hosted runners', () => {
    expect(job()).toMatch(/runs-on:\s*\$\{\{\s*matrix\.os\s*\}\}/)
    for (const os of ['ubuntu-latest', 'macos-latest', 'windows-latest']) {
      expect(job()).toContain(os)
    }
    expect(job()).not.toContain('self-hosted')
  })

  it('runs the documented one-line install commands by URL', () => {
    expect(workflow).toContain(`curl -fsSL ${INSTALL_SCRIPT_URL} | sh`)
    expect(workflow).toContain(`irm ${INSTALL_POWERSHELL_URL} | iex`)

    for (const step of [
      'Install with the documented one-line script (macOS and Linux)',
      'Install with the documented one-line script (Windows)',
    ]) {
      expect(stepText(workflow, step)).toMatch(
        /OCBOX_VERSION:\s*\$\{\{\s*steps\.tag\.outputs\.tag\s*\}\}/,
      )
      expect(stepText(workflow, step)).toContain(
        `OCBOX_RELEASE_BASE: ${RELEASE_DOWNLOAD_URL_PREFIX}/\${{ steps.tag.outputs.tag }}`,
      )
    }
    expect([...workflow.matchAll(/OCBOX_RELEASE_BASE:/g)]).toHaveLength(2)
  })

  it('never builds from the checkout or substitutes locally packed assets', () => {
    // The local gate (ci.yml's install job) proves pack:release; this one must
    // prove the published assets, so any of these would substitute local proof.
    expect(workflow).not.toContain('pack:release')
    expect(workflow).not.toContain('test-install.mjs')
    expect(workflow).not.toContain('dist/release')
    expect(workflow).not.toContain('OCBOX_RELEASE_BASE: ${{ github.workspace }}')
    expect(workflow).not.toContain('pnpm')
    expect(workflow).not.toContain('actions/checkout')
  })

  it('uses no repository secret or staging credential', () => {
    expect(workflow).not.toMatch(/secrets\./)
    expect(workflow).not.toContain('OCB_STAGING')
    expect(workflow).toMatch(/^permissions:\s*\n\s+contents:\s*read\s*$/m)
  })

  it('pins every action by commit SHA', () => {
    const uses = [...workflow.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)].map((match) =>
      String(match[1]),
    )
    for (const action of uses) {
      expect(action, `${action} must be pinned to a 40-hex commit SHA`).toMatch(/@[0-9a-f]{40}$/)
    }
  })
})

describe('published install workflow: triggers and exact tag', () => {
  it('runs on release publication and on a manual dispatch with a required tag', () => {
    const triggers = triggerBlock(workflow)
    expect(triggers).toMatch(/release:\s*\n\s+types:\s*\[\s*published\s*\]/)
    expect(triggers).toContain('workflow_dispatch:')
    expect(triggers).toMatch(/tag:[\s\S]*?required:\s*true/)

    // No event that could re-run on a branch push or a PR.
    expect(workflow).not.toMatch(/^\s*push:/m)
    expect(workflow).not.toMatch(/^\s*pull_request:/m)
    expect(workflow).not.toMatch(/^\s*pull_request_target:/m)
    expect(workflow).not.toMatch(/^\s*workflow_run:/m)
  })

  it('takes the tag from the published release or the dispatch input, never latest', () => {
    const resolve = stepText(workflow, 'Resolve the published tag')
    expect(resolve).toMatch(/RELEASE_TAG_NAME:\s*\$\{\{\s*github\.event\.release\.tag_name\s*\}\}/)
    expect(resolve).toMatch(/INPUT_TAG:\s*\$\{\{\s*inputs\.tag\s*\}\}/)
    expect(resolve).toContain('GITHUB_EVENT_NAME')

    // Nothing may resolve "latest" as the release under test: that would test
    // a newer release than the one this run is about. (`/LATEST` is the asset
    // file the install scripts read, addressed by the exact tag below.)
    expect(workflow).not.toMatch(/releases\/(latest)(?![A-Za-z])/i)
    expect(workflow).not.toContain('/releases/latest')
  })

  it('reads only the exact-tag metadata endpoint, never the latest alias', () => {
    const metadata = stepText(workflow, 'Verify the release metadata')

    // The releases API is named once, by constant, and used only with /tags/.
    expect(metadata).toContain(`RELEASES_API: ${RELEASES_API_URL}`)
    expect(metadata).toContain('"$RELEASES_API/tags/$TAG"')
    expect(metadata).toContain('TAG: ${{ steps.tag.outputs.tag }}')
    expect(metadata).toContain('VERSION: ${{ steps.tag.outputs.version }}')
    expect(metadata).not.toMatch(/\/releases\/latest/)
    expect(metadata).not.toMatch(/api\.github\.com\/repos\/[^/\s]+\/[^/\s]+\/releases\/latest/)

    // Public data only: no secret, and no JSON or header values printed.
    expect(metadata).not.toMatch(/secrets\./)
    expect(metadata).not.toContain('Authorization')
    expect(metadata).not.toContain('GH_TOKEN')
    expect(metadata).toContain('::error::')
  })

  it('checks the exact-tag LATEST asset before any install', () => {
    const metadata = stepText(workflow, 'Verify the release metadata')
    expect(metadata).toContain('"$RELEASE_DOWNLOAD_BASE/$TAG/LATEST"')

    // The metadata step runs before the download and install steps.
    const order = [
      'Resolve the published tag',
      'Verify the release metadata',
      'Download and verify the release tarball (macOS and Linux)',
      'Install with the documented one-line script (macOS and Linux)',
    ].map((name) => workflow.indexOf(`- name: ${name}`))
    expect(order.every((index) => index >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  it('refuses a tag that does not exist publicly before any install runs', () => {
    const resolve = stepText(workflow, 'Resolve the published tag')
    expect(resolve).toContain(`RELEASE_REPOSITORY: ${REPOSITORY_URL}`)
    expect(resolve).toContain('git ls-remote --exit-code --tags')
    expect(resolve).toContain('refs/tags/$tag')
    expect(resolve).toContain('was not found')
    expect(resolve).toContain('must look like v1.2.3')
    expect(resolve).toMatch(/echo "tag=\$tag" >> "\$GITHUB_OUTPUT"/)
    expect(resolve).toMatch(/echo "version=\$version" >> "\$GITHUB_OUTPUT"/)
  })

  it('downloads the tarball and SHA256SUMS from the tag-addressed release', () => {
    for (const step of [
      'Download and verify the release tarball (macOS and Linux)',
      'Download and verify the release tarball (Windows)',
    ]) {
      const text = stepText(workflow, step)
      expect(text).toContain(`RELEASE_DOWNLOAD_BASE: ${RELEASE_DOWNLOAD_URL_PREFIX}`)
      expect(text).toMatch(/VERSION:\s*\$\{\{\s*steps\.tag\.outputs\.version\s*\}\}/)
      expect(text).toMatch(/TAG:\s*\$\{\{\s*steps\.tag\.outputs\.tag\s*\}\}/)
      expect(text).toContain(CHECKSUM_FILE_NAME)
    }
    expect(workflow).toContain(`asset="ocbox-\${VERSION}.tgz"`)
    expect(workflow).toContain('$asset = "ocbox-$env:VERSION.tgz"')
  })

  it('verifies the checksum on every OS and refuses a mismatch', () => {
    const shell = runBlock(workflow, 'Download and verify the release tarball (macOS and Linux)')
    expect(shell).toContain('curl -fsSL "$release_url/$asset"')
    expect(shell).toContain('curl -fsSL "$release_url/SHA256SUMS"')
    // The second field, with the binary marker stripped, names the asset.
    expect(shell).toContain('file=$2')
    expect(shell).toContain('sub(/^\\*/, "", file)')
    expect(shell).toContain('sub(/\\r$/, "", file)')
    expect(shell).toContain('SHA256SUMS does not list')
    expect(shell).toContain('Checksum mismatch for')
    // BSD macOS has no sha256sum; keep install.sh's fallback order.
    const sha = shell.indexOf('sha256sum')
    const shasum = shell.indexOf('shasum -a 256')
    const openssl = shell.indexOf('openssl dgst -sha256')
    expect(sha).toBeGreaterThanOrEqual(0)
    expect(shasum).toBeGreaterThan(sha)
    expect(openssl).toBeGreaterThan(shasum)

    const powerShell = stepText(workflow, 'Download and verify the release tarball (Windows)')
    expect(powerShell).toContain('Invoke-WebRequest')
    expect(powerShell).toContain("-split '\\s+', 2")
    expect(powerShell).toContain("TrimStart('*')")
    expect(powerShell).toContain('[System.Security.Cryptography.SHA256]::Create()')
    expect(powerShell).toContain('Checksum mismatch for')
  })

  it('compares ocbox --version with the selected tag and requires --help on every OS', () => {
    for (const step of [
      'Verify the installed CLI is the published tag (macOS and Linux)',
      'Verify the installed CLI is the published tag (Windows)',
    ]) {
      const text = stepText(workflow, step)
      expect(text).toMatch(/VERSION:\s*\$\{\{\s*steps\.tag\.outputs\.version\s*\}\}/)
      expect(text).toMatch(/TAG:\s*\$\{\{\s*steps\.tag\.outputs\.tag\s*\}\}/)
      expect(text).toContain('--version')
      expect(text).toContain('--help')
      expect(text).toMatch(/reported/)
      expect(text).toContain('USAGE')
    }
  })

  it('checks the documented opencloudbox alias reports the selected tag too', () => {
    // README.md ("also available as an alias") and package.json's bin map both
    // promise the alias, so both steps must run it and compare its version.
    for (const step of [
      'Verify the installed CLI is the published tag (macOS and Linux)',
      'Verify the installed CLI is the published tag (Windows)',
    ]) {
      const text = stepText(workflow, step)
      expect(text).toContain('opencloudbox --version')
      expect(text).toMatch(/opencloudbox --version reported/)
      expect(text).toContain('alias')
      // The exact-tag comparison for ocbox must remain in the same step.
      expect(text).toContain('ocbox --version')
    }
    // The Windows step runs under pwsh and is source-checked here; only the
    // bash step is executed locally.
    expect(stepText(workflow, 'Verify the installed CLI is the published tag (Windows)')).toContain(
      'shell: pwsh',
    )
  })
})

describe('published install workflow: executable tag resolution', () => {
  const script = () => runBlock(workflow, 'Resolve the published tag')

  async function runResolve(environment: Record<string, string>): Promise<{
    status: number | null
    output: string
    githubOutput: string
  }> {
    const directory = await makeTempDir('ocbox-published-resolve-')
    const githubOutput = join(directory, 'github-output')
    await writeFile(githubOutput, '')
    const result = spawnSync('bash', ['-e', '-c', script()], {
      cwd: directory,
      env: { ...process.env, GITHUB_OUTPUT: githubOutput, ...environment },
      encoding: 'utf8',
    })
    return {
      status: result.status,
      output: commandOutput(result),
      githubOutput: await readFile(githubOutput, 'utf8'),
    }
  }

  it.skipIf(skipOnWindows)('accepts the dispatched tag when the tag exists', async () => {
    const repository = await makeTaggedRepository('v1.2.3')
    const result = await runResolve({
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      INPUT_TAG: 'v1.2.3',
      RELEASE_TAG_NAME: '',
      RELEASE_REPOSITORY: repository,
    })

    expect(result.status, result.output).toBe(0)
    expect(result.githubOutput).toContain('tag=v1.2.3')
    expect(result.githubOutput).toContain('version=1.2.3')
  })

  it.skipIf(skipOnWindows)('accepts a published tag with build metadata', async () => {
    const repository = await makeTaggedRepository('v1.2.3+build.5')
    const result = await runResolve({
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      INPUT_TAG: 'v1.2.3+build.5',
      RELEASE_TAG_NAME: '',
      RELEASE_REPOSITORY: repository,
    })

    expect(result.status, result.output).toBe(0)
    expect(result.githubOutput).toContain('tag=v1.2.3+build.5')
    expect(result.githubOutput).toContain('version=1.2.3+build.5')
  })

  it.skipIf(skipOnWindows)('refuses a dispatched tag that does not exist', async () => {
    const repository = await makeTaggedRepository('v1.2.3')
    const result = await runResolve({
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      INPUT_TAG: 'v1.2.4',
      RELEASE_TAG_NAME: '',
      RELEASE_REPOSITORY: repository,
    })

    expect(result.status, result.output).not.toBe(0)
    expect(result.output).toContain('was not found')
    expect(result.githubOutput).not.toContain('tag=v1.2.4')
  })

  it.skipIf(skipOnWindows)('refuses a tag that is not a release tag', async () => {
    const repository = await makeTaggedRepository('v1.2.3')
    for (const tag of ['latest', 'main', 'v1.2.3;echo injected', 'v1.2.3 extra']) {
      const result = await runResolve({
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        INPUT_TAG: tag,
        RELEASE_TAG_NAME: '',
        RELEASE_REPOSITORY: repository,
      })
      expect(result.status, `${tag}: ${result.output}`).not.toBe(0)
      expect(result.githubOutput).not.toContain('tag=')
    }
  })

  it.skipIf(skipOnWindows)('refuses an empty dispatch tag', async () => {
    const repository = await makeTaggedRepository('v1.2.3')
    const result = await runResolve({
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      INPUT_TAG: '',
      RELEASE_TAG_NAME: '',
      RELEASE_REPOSITORY: repository,
    })

    expect(result.status, result.output).not.toBe(0)
    expect(result.output).toContain('must look like v1.2.3')
  })

  it.skipIf(skipOnWindows)('uses the published release tag on a release event', async () => {
    const repository = await makeTaggedRepository('v1.2.3')
    const result = await runResolve({
      GITHUB_EVENT_NAME: 'release',
      INPUT_TAG: '',
      RELEASE_TAG_NAME: 'v1.2.3',
      RELEASE_REPOSITORY: repository,
    })

    expect(result.status, result.output).toBe(0)
    expect(result.githubOutput).toContain('tag=v1.2.3')
    expect(result.githubOutput).toContain('version=1.2.3')
  })
})

describe('published install workflow: executable checksum verification', () => {
  const script = () =>
    runBlock(workflow, 'Download and verify the release tarball (macOS and Linux)')

  async function runChecksum(
    downloadBase: string,
    tag: string,
  ): Promise<{
    status: number | null
    output: string
  }> {
    const runnerTemp = await makeTempDir('ocbox-published-runner-')
    const result = spawnSync('bash', ['-e', '-c', script()], {
      env: {
        ...process.env,
        RUNNER_TEMP: runnerTemp,
        RELEASE_DOWNLOAD_BASE: downloadBase,
        TAG: tag,
        VERSION: tag.replace(/^v/, ''),
      },
      encoding: 'utf8',
    })
    return { status: result.status, output: commandOutput(result) }
  }

  it.skipIf(skipOnWindows)('accepts a tarball that matches the published SHA256SUMS', async () => {
    const { downloadBase } = await makePublishedFixture({ tag: 'v1.2.3' })
    const result = await runChecksum(downloadBase, 'v1.2.3')

    expect(result.status, result.output).toBe(0)
    expect(result.output).toContain('matches the published SHA256SUMS')
  })

  it.skipIf(skipOnWindows)('refuses a tarball whose checksum differs', async () => {
    const { downloadBase } = await makePublishedFixture({ tag: 'v1.2.3', checksum: 'mismatch' })
    const result = await runChecksum(downloadBase, 'v1.2.3')

    expect(result.status, result.output).not.toBe(0)
    expect(result.output).toContain('Checksum mismatch for')
  })

  it.skipIf(skipOnWindows)('refuses a SHA256SUMS that does not list the tarball', async () => {
    const { downloadBase } = await makePublishedFixture({ tag: 'v1.2.3', checksum: 'missing' })
    const result = await runChecksum(downloadBase, 'v1.2.3')

    expect(result.status, result.output).not.toBe(0)
    expect(result.output).toContain('SHA256SUMS does not list')
  })

  it.skipIf(skipOnWindows)('fails when the tag has no published assets', async () => {
    const { downloadBase } = await makePublishedFixture({ tag: 'v1.2.3' })
    const result = await runChecksum(downloadBase, 'v1.2.4')

    expect(result.status, result.output).not.toBe(0)
  })
})

describe('published install workflow: executable installed-version check', () => {
  const script = () =>
    runBlock(workflow, 'Verify the installed CLI is the published tag (macOS and Linux)')

  async function runVerify(
    binDirectory: string,
    environment: Record<string, string> = {},
  ): Promise<{ status: number | null; output: string }> {
    const result = spawnSync('bash', ['-e', '-c', script()], {
      env: {
        ...process.env,
        // biome-ignore lint/complexity/useLiteralKeys: Environment is an index signature
        PATH: `${binDirectory}:${process.env['PATH'] ?? ''}`,
        TAG: 'v1.2.3',
        VERSION: '1.2.3',
        ...environment,
      },
      encoding: 'utf8',
    })
    return { status: result.status, output: commandOutput(result) }
  }

  it.skipIf(skipOnWindows)('accepts a CLI reporting the selected tag', async () => {
    const { binDirectory } = await makeInstalledCli({ version: '1.2.3' })
    const result = await runVerify(binDirectory)

    expect(result.status, result.output).toBe(0)
    expect(result.output).toContain('installed from v1.2.3')
    expect(result.output).toContain('opencloudbox --version reports 1.2.3')
  })

  it.skipIf(skipOnWindows)(
    'refuses a released tarball without the opencloudbox alias',
    async () => {
      // The alias is documented; a release that installs only `ocbox` would make
      // README's alias promise false, so the gate must fail rather than pass it.
      const { binDirectory } = await makeInstalledCli({ version: '1.2.3', aliasPresent: false })
      const result = await runVerify(binDirectory)

      expect(result.status, result.output).not.toBe(0)
      expect(result.output).toContain('opencloudbox --version failed')
    },
  )

  it.skipIf(skipOnWindows)('refuses an opencloudbox alias reporting another version', async () => {
    const { binDirectory } = await makeInstalledCli({ version: '1.2.3', aliasVersion: '9.9.9' })
    const result = await runVerify(binDirectory)

    expect(result.status, result.output).not.toBe(0)
    expect(result.output).toContain('opencloudbox --version reported 9.9.9')
    expect(result.output).toContain('expected 1.2.3 from v1.2.3')
  })

  it.skipIf(skipOnWindows)('refuses a CLI reporting another version', async () => {
    const { binDirectory } = await makeInstalledCli({ version: '9.9.9' })
    const result = await runVerify(binDirectory)

    expect(result.status, result.output).not.toBe(0)
    expect(result.output).toContain('expected 1.2.3 from v1.2.3')
  })

  it.skipIf(skipOnWindows)('refuses a CLI whose --help fails', async () => {
    const { binDirectory } = await makeInstalledCli({ version: '1.2.3', helpExitsZero: false })
    const result = await runVerify(binDirectory)

    expect(result.status, result.output).not.toBe(0)
  })

  it.skipIf(skipOnWindows)('refuses a CLI whose --help prints no USAGE', async () => {
    const { binDirectory } = await makeInstalledCli({ version: '1.2.3', helpHasUsage: false })
    const result = await runVerify(binDirectory)

    expect(result.status, result.output).not.toBe(0)
    expect(result.output).toContain('printed no USAGE')
  })

  it.skipIf(skipOnWindows)('fails when no ocbox was installed', async () => {
    // On Windows `irm | iex` reports a script error without failing the step,
    // so this step is what proves the install happened.
    const emptyBin = await makeTempDir('ocbox-published-empty-')
    const result = await runVerify(emptyBin)

    expect(result.status, result.output).not.toBe(0)
    expect(result.output).toContain('ocbox: command not found')
  })
})

describe('published install workflow: executable release metadata check', () => {
  const stepName = 'Verify the release metadata'
  const script = () => runBlock(workflow, stepName)

  /**
   * Serves the metadata step's two public reads from a filesystem fixture:
   * `<download base>/<tag>/LATEST`, and the releases API's
   * `<api root>/tags/<tag>`. curl reads both over file://, so the step runs
   * exactly as written and no network is involved.
   */
  async function runMetadata(options: {
    tag: string
    version?: string
    latestContents?: string
    metadata?: string
  }): Promise<{ status: number | null; output: string; summary: string }> {
    const version = options.version ?? options.tag.replace(/^v/, '')
    const root = await makeTempDir('ocbox-published-metadata-run-')
    const downloadBase = join(root, 'releases', 'download')
    const apiRoot = join(root, 'releases')
    const releaseDirectory = join(downloadBase, options.tag)
    const tagDirectory = join(apiRoot, 'tags')
    await mkdir(releaseDirectory, { recursive: true })
    await mkdir(tagDirectory, { recursive: true })

    await writeFile(
      join(releaseDirectory, LATEST_FILE_NAME),
      options.latestContents ?? `${version}\n`,
    )
    const metadataFile =
      options.metadata ?? (await makeReleaseMetadata({ tag: options.tag, version }))
    await writeFile(join(tagDirectory, options.tag), await readFile(metadataFile))

    const runnerTemp = await makeTempDir('ocbox-published-metadata-temp-')
    const summary = join(root, 'step-summary')
    await writeFile(summary, '')
    const result = spawnSync('bash', ['-e', '-c', script()], {
      env: {
        ...process.env,
        RUNNER_TEMP: runnerTemp,
        GITHUB_STEP_SUMMARY: summary,
        RELEASE_DOWNLOAD_BASE: `file://${downloadBase}`,
        RELEASES_API: `file://${apiRoot}`,
        TAG: options.tag,
        VERSION: version,
      },
      encoding: 'utf8',
    })
    return {
      status: result.status,
      output: commandOutput(result),
      summary: await readFile(summary, 'utf8'),
    }
  }

  it.skipIf(skipOnWindows)('accepts LATEST and exactly the three uploaded assets', async () => {
    const result = await runMetadata({ tag: 'v1.2.3' })

    expect(result.status, result.output).toBe(0)
    expect(result.output).toContain('LATEST contains exactly 1.2.3')
    expect(result.summary).toContain('LATEST contains exactly 1.2.3')
    expect(result.summary).toContain('exactly the three uploaded assets')
    // No metadata is echoed back, and the success line is one fixed sentence.
    expect(result.output).not.toContain('tag_name')
    expect(result.output).not.toContain('browser_download_url')
  })

  it.skipIf(skipOnWindows)('accepts a prerelease and a build-metadata tag', async () => {
    for (const tag of ['v1.2.3-rc.1', 'v1.2.3+build.5', 'v1.2.3-rc.1+build.5']) {
      const result = await runMetadata({ tag })
      expect(result.status, `${tag}: ${result.output}`).toBe(0)
      expect(result.output).toContain(`LATEST contains exactly ${tag.replace(/^v/, '')}`)
    }
  })

  it.skipIf(skipOnWindows)('refuses a malformed LATEST', async () => {
    for (const latestContents of ['9.9.9\n', 'v1.2.3\n', '1.2.3 \n', '1.2.3', '', '1.2.3\r\n']) {
      const result = await runMetadata({ tag: 'v1.2.3', latestContents })
      expect(result.status, `${JSON.stringify(latestContents)}: ${result.output}`).not.toBe(0)
      expect(result.output).toContain('LATEST does not contain exactly 1.2.3')
    }
  })

  it.skipIf(skipOnWindows)('refuses a missing uploaded asset', async () => {
    for (const assetNames of [
      [releaseTarballName('1.2.3'), CHECKSUM_FILE_NAME],
      [releaseTarballName('1.2.3'), LATEST_FILE_NAME],
      [CHECKSUM_FILE_NAME, LATEST_FILE_NAME],
      [],
    ]) {
      const metadata = await makeReleaseMetadata({ tag: 'v1.2.3', version: '1.2.3', assetNames })
      const result = await runMetadata({ tag: 'v1.2.3', metadata })

      expect(result.status, `${assetNames.join(',')}: ${result.output}`).not.toBe(0)
      expect(result.output).toContain('not exactly')
    }
  })

  it.skipIf(skipOnWindows)('refuses an additional uploaded asset', async () => {
    // GitHub's generated source archive and zipball are not uploaded assets;
    // any fourth name is a file the publisher did not intend to ship.
    for (const extra of ['ocbox-1.2.3.zip', 'notes.txt', 'ocbox-v1.2.3.tgz']) {
      const metadata = await makeReleaseMetadata({
        tag: 'v1.2.3',
        version: '1.2.3',
        assetNames: [...expectedReleaseAssetNames('1.2.3'), extra],
      })
      const result = await runMetadata({ tag: 'v1.2.3', metadata })

      expect(result.status, `${extra}: ${result.output}`).not.toBe(0)
      expect(result.output).toContain('not exactly')
    }
  })

  it.skipIf(skipOnWindows)('refuses metadata for another tag', async () => {
    const metadata = await makeReleaseMetadata({
      tag: 'v1.2.3',
      version: '1.2.3',
      tagName: 'v1.2.4',
    })
    const result = await runMetadata({ tag: 'v1.2.3', metadata })

    expect(result.status, result.output).not.toBe(0)
    expect(result.output).toContain('is for tag v1.2.4, not v1.2.3')
  })

  it.skipIf(skipOnWindows)(
    'refuses assets from a different version than LATEST names',
    async () => {
      // LATEST says 1.2.3 while the release carries a 1.2.4 tarball: the exact
      // three names must be checked against the version under test, not counted.
      const metadata = await makeReleaseMetadata({
        tag: 'v1.2.3',
        version: '1.2.3',
        assetNames: expectedReleaseAssetNames('1.2.4'),
      })
      const result = await runMetadata({ tag: 'v1.2.3', metadata })

      expect(result.status, result.output).not.toBe(0)
      expect(result.output).toContain('not exactly')
      expect(result.output).toContain('ocbox-1.2.4.tgz')
    },
  )

  it.skipIf(skipOnWindows)('refuses a draft release', async () => {
    const metadata = await makeReleaseMetadata({ tag: 'v1.2.3', version: '1.2.3', draft: true })
    const result = await runMetadata({ tag: 'v1.2.3', metadata })

    expect(result.status, result.output).not.toBe(0)
    expect(result.output).toContain('not a published release')
  })

  it.skipIf(skipOnWindows)('refuses unreadable or non-object metadata', async () => {
    for (const raw of ['not json', '[]', 'null', '']) {
      const metadata = await makeReleaseMetadata({ tag: 'v1.2.3', version: '1.2.3', raw })
      const result = await runMetadata({ tag: 'v1.2.3', metadata })

      expect(result.status, `${raw}: ${result.output}`).not.toBe(0)
    }
  })

  it.skipIf(skipOnWindows)('refuses a release object with no assets array', async () => {
    const metadata = await makeReleaseMetadata({
      tag: 'v1.2.3',
      version: '1.2.3',
      assetEntries: [],
    })
    const result = await runMetadata({ tag: 'v1.2.3', metadata })

    expect(result.status, result.output).not.toBe(0)
    expect(result.output).toContain('not exactly')
  })

  it.skipIf(skipOnWindows)('refuses malformed asset entries without printing them', async () => {
    const metadata = await makeReleaseMetadata({
      tag: 'v1.2.3',
      version: '1.2.3',
      assetEntries: [null, { name: 42 }, { name: LATEST_FILE_NAME }],
    })
    const result = await runMetadata({ tag: 'v1.2.3', metadata })

    expect(result.status, result.output).not.toBe(0)
    expect(result.output).toContain('not exactly')
    expect(result.output).not.toContain('browser_download_url')
    expect(result.output).not.toContain('"name"')
  })
})
