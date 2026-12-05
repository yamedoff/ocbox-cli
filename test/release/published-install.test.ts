import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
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
  LATEST_RELEASE_API_URL,
  RELEASE_DOWNLOAD_URL_PREFIX,
  RELEASES_API_URL,
  REPOSITORY_URL,
  releaseTarballName,
} from '../../src/release/source.js'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const workflowPath = join(repoRoot, '.github', 'workflows', 'published-install.yml')

/** The setup-node pin release.yml publishes with; the gate must match it. */
const SETUP_NODE_ACTION = 'actions/setup-node@820762786026740c76f36085b0efc47a31fe5020'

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
/** The bash-executed fixtures; they skip on a Windows host without bash. */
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

/**
 * The workflow's own `run:` body copied into a script file and executed by
 * the given PowerShell. On Windows a `run:` block runs in a script of its
 * own, so writing it to a file reproduces that: `$LASTEXITCODE` starts unset
 * and a native command's exit status is the one it just set.
 *
 * `Invoke-WebRequest` cannot serve the file:// fixtures the other OS tests
 * use: its documentation says it "sends HTTP and HTTPS requests", so a
 * file:// URL is outside the contract the step relies on. The Windows tests
 * therefore serve the same fixture bytes from a loopback HTTP server bound to
 * 127.0.0.1 on an ephemeral port, and pass its origin as the step's
 * RELEASE_DOWNLOAD_BASE. No external host is contacted.
 */
async function runPowerShellStep(
  name: string,
  environment: Record<string, string>,
): Promise<{ status: number | null; output: string }> {
  const directory = await makeTempDir('ocbox-published-pwsh-')
  const scriptFile = join(directory, 'step.ps1')
  await writeFile(scriptFile, runBlock(workflow, name))
  const result = await new Promise<{ status: number | null; output: string }>((resolve, reject) => {
    // Keep this process's event loop running: the loopback HTTP server must be
    // able to answer PowerShell's Invoke-WebRequest calls. spawnSync deadlocks
    // that arrangement because it blocks both the server and test timers.
    const child = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-File', scriptFile], {
      env: { ...process.env, ...environment },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    let timedOut = false
    // Bound and terminate only this test's own child, never by process name.
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, 60_000)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (status) => {
      clearTimeout(timer)
      resolve({
        status: timedOut ? null : status,
        output: `${stdout}${stderr}${timedOut ? '\nPowerShell fixture timed out after 60000ms.' : ''}`,
      })
    })
  })
  return result
}

// `shell: pwsh` runs PowerShell 7, which every Windows hosted runner ships.
const POWERSHELL = 'pwsh'
const hasPowerShell =
  spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
    stdio: 'ignore',
    timeout: 30_000,
  }).status === 0
/** Windows-only executable tests; they skip elsewhere (pwsh is not shipped). */
const skipUnlessWindows = process.platform !== 'win32'

/** A loopback HTTP fixture server that serves `<root>/<path>` from disk. */
interface LoopbackReleaseServer {
  origin: string
  close: () => Promise<void>
}

async function makeLoopbackReleaseServer(root: string): Promise<LoopbackReleaseServer> {
  const server = createServer((request, response) => {
    // The release paths this fixture serves are `<tag>/<asset>` and
    // `<tag>/SHA256SUMS`; a backslash or `..` segment is refused so a request
    // cannot escape the fixture root.
    const name = decodeURIComponent(new URL(request.url ?? '/', 'http://fixture').pathname).replace(
      /^\//,
      '',
    )
    const segments = name.split('/')
    if (
      name === '' ||
      name.includes('\\') ||
      name.includes('..') ||
      segments.some((segment) => segment === '' || segment.startsWith('.'))
    ) {
      response.statusCode = 404
      response.end()
      return
    }
    readFile(join(root, ...segments)).then(
      (body) => {
        response.statusCode = 200
        response.end(body)
      },
      () => {
        response.statusCode = 404
        response.end()
      },
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('the fixture server did not bind a TCP port')
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

/** Git with an identity scoped to this command, never to the machine or repository config. */
function gitWithTestIdentity(root: string, args: readonly string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args],
    { cwd: root, encoding: 'utf8' },
  )
}

/** Create a lightweight or annotated tag without interpolating it into a shell. */
function makeTag(
  root: string,
  tag: string,
  options: { annotated?: boolean; force?: boolean } = {},
): void {
  const args = ['tag']
  if (options.force === true) args.push('--force')
  if (options.annotated === true) {
    args.push('--annotate', tag, '--message', 'fixture release')
  } else {
    args.push(tag)
  }
  gitWithTestIdentity(root, args)
}

/** A local repository with one commit and an optional tag, reachable by `git ls-remote`. */
async function makeTaggedRepository(
  tag?: string,
  options: { annotated?: boolean } = {},
): Promise<{ root: string; sha: string }> {
  const root = await makeTempDir('ocbox-published-tag-')
  gitWithTestIdentity(root, ['init', '-q'])
  await writeFile(join(root, 'README.md'), '# fixture\n')
  gitWithTestIdentity(root, ['add', '.'])
  gitWithTestIdentity(root, ['commit', '-q', '-m', 'fixture'])
  const sha = gitWithTestIdentity(root, ['rev-parse', 'HEAD']).trim()
  if (tag !== undefined) makeTag(root, tag, options)
  return { root, sha }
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

  it('pins Node 24.20.0 with the release workflow’s setup-node action before any step runs', async () => {
    const setup = stepText(workflow, 'Set up Node.js')
    expect(setup).toContain(`uses: ${SETUP_NODE_ACTION} # v7.0.0`)
    expect(SETUP_NODE_ACTION).toMatch(/^actions\/setup-node@[0-9a-f]{40}$/)
    // release.yml is the other half of "match existing release pin": if it
    // moves to another SHA, this test fails until the gate follows.
    const releaseWorkflow = await readFile(
      join(repoRoot, '.github', 'workflows', 'release.yml'),
      'utf8',
    )
    expect(releaseWorkflow).toContain(`uses: ${SETUP_NODE_ACTION} # v7.0.0`)
    expect(setup).toMatch(/node-version:\s*24\.20\.0/)
    expect(setup).toContain('check-latest: false')
    // The same pin release.yml publishes with, so the gate runs the published
    // release on the toolchain that built it.
    expect(workflow.indexOf('Set up Node.js')).toBeLessThan(
      workflow.indexOf('Resolve the published tag'),
    )

    const versions = runBlock(workflow, 'Print the Node.js and npm versions')
    expect(versions).toContain('node --version')
    expect(versions).toContain('npm --version')
    // Every OS job runs it: no `if:` narrows the version print to one OS.
    expect(stepText(workflow, 'Print the Node.js and npm versions')).not.toContain('if:')
  })

  it('has every declared action, pinned to a 40-hex SHA, and runs at least one', () => {
    const uses = [...workflow.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)].map((match) =>
      String(match[1]),
    )
    // A workflow with no `uses:` at all would make a pinning loop vacuous.
    expect(uses.length).toBeGreaterThan(0)
    expect(uses).toContain(SETUP_NODE_ACTION)
    for (const action of uses) {
      expect(action, `${action} must be pinned to a 40-hex commit SHA`).toMatch(/@[0-9a-f]{40}$/)
    }
  })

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
    expect(uses.length).toBeGreaterThan(0)
    for (const action of uses) {
      expect(action, `${action} must be pinned to a 40-hex commit SHA`).toMatch(/@[0-9a-f]{40}$/)
    }
  })
})

describe('published install workflow: triggers and exact tag', () => {
  it('runs only by manual dispatch with a required tag and approved source commit', () => {
    const triggers = triggerBlock(workflow)
    expect(triggers).toContain('workflow_dispatch:')
    expect(triggers).toMatch(
      /tag:\s*\n\s+description:[^\n]*\n\s+required:\s*true\s*\n\s+type:\s*string/,
    )
    expect(triggers).toMatch(
      /cli_sha:\s*\n\s+description:[^\n]*\n\s+required:\s*true\s*\n\s+type:\s*string/,
    )

    // A release event cannot carry the maintainer's explicit approved-SHA
    // attestation, so neither that event nor an event-selection branch remains.
    expect(workflow).not.toMatch(/^\s*release:/m)
    expect(workflow).not.toContain('github.event.release')
    expect(workflow).not.toContain('RELEASE_TAG_NAME')
    expect(workflow).not.toContain('github.event.release.tag_name || inputs.tag')
    expect(workflow).toMatch(/^ {2}group: published-install-\$\{\{ inputs\.tag \}\}$/m)

    // No event that could re-run on a branch push or a PR.
    expect(workflow).not.toMatch(/^\s*push:/m)
    expect(workflow).not.toMatch(/^\s*pull_request:/m)
    expect(workflow).not.toMatch(/^\s*pull_request_target:/m)
    expect(workflow).not.toMatch(/^\s*workflow_run:/m)
  })

  it('takes the exact tag and approved source commit only from dispatch inputs', () => {
    const resolve = stepText(workflow, 'Resolve the published tag')
    expect(resolve).toMatch(/INPUT_TAG:\s*\$\{\{\s*inputs\.tag\s*\}\}/)
    expect(resolve).toMatch(/INPUT_CLI_SHA:\s*\$\{\{\s*inputs\.cli_sha\s*\}\}/)
    expect(resolve).not.toContain('GITHUB_EVENT_NAME')
    expect(resolve).toContain('^[0-9a-f]{40}$')
    expect(resolve).toContain(
      'git ls-remote --exit-code --tags "$RELEASE_REPOSITORY" "refs/tags/$tag"',
    )
    expect(resolve).not.toContain('--refs')
    expect(resolve).toContain('refs/tags/$tag^{}')
    expect(resolve).toContain('not point at the approved commit')

    // The only latest read is the optional default-install comparison, which
    // reads public metadata and can only switch that optional check on or off.
    const latestReads = [...workflow.matchAll(/releases\/latest(?![A-Za-z])/gi)].map(
      (match) => workflow.slice(0, match.index).split('\n').at(-1) ?? '',
    )
    expect(latestReads).toHaveLength(1)
    expect(latestReads[0]).toContain('LATEST_RELEASE_API:')
    // Nothing may install from the latest alias: every install URL is either
    // the repository script or the exact tag's download path.
    expect(workflow).not.toMatch(/releases\/latest\/download/)
    expect(workflow).not.toContain('/releases/latest/download')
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

  it('resolves the remote tag and approves its commit before any install runs', () => {
    const resolve = stepText(workflow, 'Resolve the published tag')
    expect(resolve).toContain(`RELEASE_REPOSITORY: ${REPOSITORY_URL}`)
    expect(resolve).toContain('git ls-remote --exit-code --tags')
    expect(resolve).toContain('refs/tags/$tag')
    expect(resolve).toContain('was not found')
    expect(resolve).toContain('must look like v1.2.3')
    expect(resolve).toContain('40-character lowercase hex')
    expect(resolve.indexOf('^[0-9a-f]{40}$')).toBeLessThan(resolve.indexOf('git ls-remote'))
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

describe('published install workflow: executable tag and source commit resolution', () => {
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
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_OUTPUT: githubOutput,
        GITHUB_STEP_SUMMARY: '',
        ...environment,
      },
      encoding: 'utf8',
    })
    return {
      status: result.status,
      output: commandOutput(result),
      githubOutput: await readFile(githubOutput, 'utf8'),
    }
  }

  it.skipIf(skipOnWindows)('accepts an approved lightweight tag at its exact commit', async () => {
    const { root, sha } = await makeTaggedRepository('v1.2.3')
    const result = await runResolve({
      INPUT_TAG: 'v1.2.3',
      INPUT_CLI_SHA: sha,
      RELEASE_REPOSITORY: root,
    })

    expect(result.status, result.output).toBe(0)
    expect(result.githubOutput).toContain('tag=v1.2.3')
    expect(result.githubOutput).toContain('version=1.2.3')
  })

  it.skipIf(skipOnWindows)('accepts an approved annotated tag by its peeled commit', async () => {
    const { root, sha } = await makeTaggedRepository('v1.2.3', { annotated: true })
    const tagObjectSha = gitWithTestIdentity(root, ['rev-parse', 'refs/tags/v1.2.3']).trim()
    const peeledSha = gitWithTestIdentity(root, ['rev-parse', 'refs/tags/v1.2.3^{}']).trim()
    expect(tagObjectSha).not.toBe(sha)
    expect(peeledSha).toBe(sha)

    const result = await runResolve({
      INPUT_TAG: 'v1.2.3',
      INPUT_CLI_SHA: sha,
      RELEASE_REPOSITORY: root,
    })

    expect(result.status, result.output).toBe(0)
    expect(result.githubOutput).toContain('tag=v1.2.3')
    expect(result.githubOutput).toContain('version=1.2.3')
  })

  it.skipIf(skipOnWindows)('rejects a tag force-moved away from the approved commit', async () => {
    for (const annotated of [false, true]) {
      const { root, sha: approvedSha } = await makeTaggedRepository('v1.2.3')
      await writeFile(join(root, 'later.txt'), 'a different valid commit\n')
      gitWithTestIdentity(root, ['add', '.'])
      gitWithTestIdentity(root, ['commit', '-q', '-m', 'retarget the release fixture'])
      const replacementSha = gitWithTestIdentity(root, ['rev-parse', 'HEAD']).trim()
      expect(replacementSha).not.toBe(approvedSha)
      makeTag(root, 'v1.2.3', { annotated, force: true })

      const result = await runResolve({
        INPUT_TAG: 'v1.2.3',
        INPUT_CLI_SHA: approvedSha,
        RELEASE_REPOSITORY: root,
      })

      expect(result.status, `${annotated}: ${result.output}`).not.toBe(0)
      expect(result.output).toContain('not point at the approved commit')
      expect(result.githubOutput).not.toContain('tag=')
    }
  })

  it.skipIf(skipOnWindows)('rejects a different valid commit as cli_sha', async () => {
    const { root } = await makeTaggedRepository('v1.2.3')
    const result = await runResolve({
      INPUT_TAG: 'v1.2.3',
      INPUT_CLI_SHA: '0'.repeat(40),
      RELEASE_REPOSITORY: root,
    })

    expect(result.status, result.output).not.toBe(0)
    expect(result.output).toContain('not point at the approved commit')
    expect(result.githubOutput).not.toContain('tag=')
  })

  for (const cliSha of ['', 'abc123', 'A'.repeat(40), 'g'.repeat(40), `${'a'.repeat(39)}z`]) {
    it.skipIf(skipOnWindows)(
      `rejects a missing or malformed cli_sha: ${JSON.stringify(cliSha)}`,
      async () => {
        const { root } = await makeTaggedRepository('v1.2.3')
        const result = await runResolve({
          INPUT_TAG: 'v1.2.3',
          INPUT_CLI_SHA: cliSha,
          RELEASE_REPOSITORY: root,
        })

        expect(result.status, result.output).not.toBe(0)
        expect(result.output).toContain('40-character lowercase hex')
        expect(result.githubOutput).not.toContain('tag=')
      },
    )
  }

  it.skipIf(skipOnWindows)('accepts a published tag with build metadata', async () => {
    const { root, sha } = await makeTaggedRepository('v1.2.3+build.5')
    const result = await runResolve({
      INPUT_TAG: 'v1.2.3+build.5',
      INPUT_CLI_SHA: sha,
      RELEASE_REPOSITORY: root,
    })

    expect(result.status, result.output).toBe(0)
    expect(result.githubOutput).toContain('tag=v1.2.3+build.5')
    expect(result.githubOutput).toContain('version=1.2.3+build.5')
  })

  it.skipIf(skipOnWindows)('refuses a dispatched tag that does not exist', async () => {
    const { root, sha } = await makeTaggedRepository('v1.2.3')
    const result = await runResolve({
      INPUT_TAG: 'v1.2.4',
      INPUT_CLI_SHA: sha,
      RELEASE_REPOSITORY: root,
    })

    expect(result.status, result.output).not.toBe(0)
    expect(result.output).toContain('was not found')
    expect(result.githubOutput).not.toContain('tag=v1.2.4')
  })

  it.skipIf(skipOnWindows)('refuses a tag that is not a release tag', async () => {
    const { root, sha } = await makeTaggedRepository('v1.2.3')
    for (const tag of ['latest', 'main', 'v1.2.3;echo injected', 'v1.2.3 extra']) {
      const result = await runResolve({
        INPUT_TAG: tag,
        INPUT_CLI_SHA: sha,
        RELEASE_REPOSITORY: root,
      })
      expect(result.status, `${tag}: ${result.output}`).not.toBe(0)
      expect(result.githubOutput).not.toContain('tag=')
    }
  })

  it.skipIf(skipOnWindows)('refuses an empty dispatch tag', async () => {
    const { root, sha } = await makeTaggedRepository('v1.2.3')
    const result = await runResolve({
      INPUT_TAG: '',
      INPUT_CLI_SHA: sha,
      RELEASE_REPOSITORY: root,
    })

    expect(result.status, result.output).not.toBe(0)
    expect(result.output).toContain('must look like v1.2.3')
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

// The tests that follow run the workflow's own pwsh `run:` bodies. They skip
// off Windows: GitHub's Windows runner is the only environment these check,
// and PowerShell's `-File` semantics (a fresh $LASTEXITCODE, native command
// status after a call) are what the workflow relies on there.
describe('published install workflow: executable Windows checksum check (pwsh)', () => {
  const stepName = 'Download and verify the release tarball (Windows)'

  /**
   * Serves the same fixture bytes the bash test downloads over loopback HTTP,
   * under `<fixture tag>/`, and runs the step asking for `<request tag>/`. A
   * request tag with no fixture directory gets a 404, which
   * `Invoke-WebRequest` turns into a terminating error.
   */
  async function runChecksum(options: {
    checksum?: 'match' | 'mismatch' | 'missing'
    fixtureTag?: string
    requestTag?: string
  }): Promise<{ status: number | null; output: string }> {
    const fixtureTag = options.fixtureTag ?? 'v1.2.3'
    const requestTag = options.requestTag ?? fixtureTag
    const checksum = options.checksum ?? 'match'
    const root = await makeTempDir('ocbox-published-win-')
    const releaseDirectory = join(root, fixtureTag)
    await mkdir(releaseDirectory, { recursive: true })
    const version = fixtureTag.replace(/^v/, '')
    const asset = releaseTarballName(version)
    const bytes = Buffer.from(`fixture tarball for ${fixtureTag}\n`)
    await writeFile(join(releaseDirectory, asset), bytes)
    const digest = createHash('sha256').update(bytes).digest('hex')

    if (checksum === 'match') {
      await writeFile(join(releaseDirectory, CHECKSUM_FILE_NAME), `${digest}  ${asset}\r\n`)
    } else if (checksum === 'mismatch') {
      await writeFile(join(releaseDirectory, CHECKSUM_FILE_NAME), `${'0'.repeat(64)}  ${asset}\r\n`)
    } else {
      await writeFile(join(releaseDirectory, CHECKSUM_FILE_NAME), `${digest}  ocbox-9.9.9.tgz\r\n`)
    }

    // The step requests `<base>/<request tag>/<asset>`, so the server root is
    // the fixture's parent directory.
    const server = await makeLoopbackReleaseServer(root)
    const runnerTemp = await makeTempDir('ocbox-published-win-runner-')
    try {
      return await runPowerShellStep(stepName, {
        RUNNER_TEMP: runnerTemp,
        RELEASE_DOWNLOAD_BASE: server.origin,
        TAG: requestTag,
        VERSION: requestTag.replace(/^v/, ''),
      })
    } finally {
      await server.close()
    }
  }

  it.skipIf(skipUnlessWindows || !hasPowerShell)(
    'accepts a tarball that matches the published SHA256SUMS',
    async () => {
      const result = await runChecksum({})

      expect(result.status, result.output).toBe(0)
      expect(result.output).toContain('matches the published SHA256SUMS')
    },
  )

  it.skipIf(skipUnlessWindows || !hasPowerShell)(
    'refuses a tarball whose checksum differs',
    async () => {
      const result = await runChecksum({ checksum: 'mismatch' })

      expect(result.status, result.output).not.toBe(0)
      expect(result.output).toContain('Checksum mismatch for')
    },
  )

  it.skipIf(skipUnlessWindows || !hasPowerShell)(
    'refuses a SHA256SUMS that does not list the tarball',
    async () => {
      const result = await runChecksum({ checksum: 'missing' })

      expect(result.status, result.output).not.toBe(0)
      expect(result.output).toContain('SHA256SUMS does not list')
    },
  )

  it.skipIf(skipUnlessWindows || !hasPowerShell)(
    'fails when the tag has no published assets',
    async () => {
      const result = await runChecksum({ requestTag: 'v1.2.4' })

      expect(result.status, result.output).not.toBe(0)
    },
  )
})

/**
 * A native Windows command shim. A batch file invoked from PowerShell runs
 * through cmd.exe, so `exit /b N` becomes $LASTEXITCODE, exactly what the
 * workflow's Windows steps read. Nothing is written to stderr, which Windows
 * PowerShell's Stop preference would otherwise make fatal.
 */
function windowsShim(options: {
  version: string
  helpExitsZero?: boolean
  helpHasUsage?: boolean
}): string {
  const helpLines = options.helpHasUsage === false ? [] : ['echo USAGE']
  return [
    '@echo off',
    'if "%~1"=="--version" (',
    `  echo opencloudbox/${options.version} win32-x64 node-v24.20.0`,
    '  exit /b 0',
    ')',
    'if "%~1"=="--help" (',
    ...helpLines.map((line) => `  ${line}`),
    `  exit /b ${options.helpExitsZero === false ? 1 : 0}`,
    ')',
    'exit /b 1',
    '',
  ].join('\r\n')
}

/** An installed `ocbox.cmd` and its `opencloudbox.cmd` alias on a private directory. */
async function makeInstalledWindowsCli(options: {
  version: string
  aliasVersion?: string
  aliasPresent?: boolean
  helpExitsZero?: boolean
  helpHasUsage?: boolean
}): Promise<{ binDirectory: string }> {
  const binDirectory = await makeTempDir('ocbox-published-win-bin-')
  const shim = (version: string) => windowsShim({ ...options, version })
  await writeFile(join(binDirectory, 'ocbox.cmd'), shim(options.version))
  if (options.aliasPresent !== false) {
    await writeFile(
      join(binDirectory, 'opencloudbox.cmd'),
      shim(options.aliasVersion ?? options.version),
    )
  }
  return { binDirectory }
}

describe('published install workflow: executable Windows installed-version check (pwsh)', () => {
  const stepName = 'Verify the installed CLI is the published tag (Windows)'

  async function runVerify(
    binDirectory: string,
    environment: Record<string, string> = {},
  ): Promise<{ status: number | null; output: string }> {
    return runPowerShellStep(stepName, {
      // biome-ignore lint/complexity/useLiteralKeys: Environment is an index signature
      PATH: `${binDirectory};${process.env['PATH'] ?? ''}`,
      TAG: 'v1.2.3',
      VERSION: '1.2.3',
      ...environment,
    })
  }

  it.skipIf(skipUnlessWindows || !hasPowerShell)(
    'accepts a CLI and alias reporting the selected tag',
    async () => {
      const { binDirectory } = await makeInstalledWindowsCli({ version: '1.2.3' })
      const result = await runVerify(binDirectory)

      expect(result.status, result.output).toBe(0)
      expect(result.output).toContain('installed from v1.2.3')
      expect(result.output).toContain('opencloudbox --version reports 1.2.3')
    },
  )

  it.skipIf(skipUnlessWindows || !hasPowerShell)(
    'refuses a released tarball without the opencloudbox alias',
    async () => {
      const { binDirectory } = await makeInstalledWindowsCli({
        version: '1.2.3',
        aliasPresent: false,
      })
      const result = await runVerify(binDirectory)

      expect(result.status, result.output).not.toBe(0)
      expect(result.output).toContain('opencloudbox')
    },
  )

  it.skipIf(skipUnlessWindows || !hasPowerShell)(
    'refuses an opencloudbox alias reporting another version',
    async () => {
      const { binDirectory } = await makeInstalledWindowsCli({
        version: '1.2.3',
        aliasVersion: '9.9.9',
      })
      const result = await runVerify(binDirectory)

      expect(result.status, result.output).not.toBe(0)
      expect(result.output).toContain('opencloudbox --version reported 9.9.9')
      expect(result.output).toContain('expected 1.2.3 from v1.2.3')
    },
  )

  it.skipIf(skipUnlessWindows || !hasPowerShell)(
    'refuses a CLI reporting another version',
    async () => {
      const { binDirectory } = await makeInstalledWindowsCli({ version: '9.9.9' })
      const result = await runVerify(binDirectory)

      expect(result.status, result.output).not.toBe(0)
      expect(result.output).toContain('ocbox --version reported 9.9.9')
      expect(result.output).toContain('expected 1.2.3 from v1.2.3')
    },
  )

  it.skipIf(skipUnlessWindows || !hasPowerShell)('refuses a CLI whose --help fails', async () => {
    const { binDirectory } = await makeInstalledWindowsCli({
      version: '1.2.3',
      helpExitsZero: false,
    })
    const result = await runVerify(binDirectory)

    expect(result.status, result.output).not.toBe(0)
    expect(result.output).toContain('ocbox --help failed')
  })

  it.skipIf(skipUnlessWindows || !hasPowerShell)(
    'refuses a CLI whose --help prints no USAGE',
    async () => {
      const { binDirectory } = await makeInstalledWindowsCli({
        version: '1.2.3',
        helpHasUsage: false,
      })
      const result = await runVerify(binDirectory)

      expect(result.status, result.output).not.toBe(0)
      expect(result.output).toContain('printed no USAGE')
    },
  )

  it.skipIf(skipUnlessWindows || !hasPowerShell)('fails when no ocbox was installed', async () => {
    const emptyBin = await makeTempDir('ocbox-published-win-empty-')
    const result = await runVerify(emptyBin)

    expect(result.status, result.output).not.toBe(0)
  })
})

describe('published install workflow: executable Windows default-install check (pwsh)', () => {
  const stepName = 'Verify the default install reports the exact version (Windows)'

  async function runDefaultVerify(
    localAppData: string,
  ): Promise<{ status: number | null; output: string }> {
    return runPowerShellStep(stepName, {
      LOCALAPPDATA: localAppData,
      TAG: 'v1.2.3',
      VERSION: '1.2.3',
    })
  }

  async function makeDefaultInstall(version: string): Promise<string> {
    const localAppData = await makeTempDir('ocbox-published-win-localappdata-')
    await mkdir(join(localAppData, 'ocbox'), { recursive: true })
    await writeFile(join(localAppData, 'ocbox', 'ocbox.cmd'), windowsShim({ version }))
    return localAppData
  }

  it.skipIf(skipUnlessWindows || !hasPowerShell)(
    'accepts the exact version the latest metadata names',
    async () => {
      const result = await runDefaultVerify(await makeDefaultInstall('1.2.3'))

      expect(result.status, result.output).toBe(0)
      expect(result.output).toContain('installed exactly 1.2.3 from v1.2.3')
    },
  )

  it.skipIf(skipUnlessWindows || !hasPowerShell)(
    'refuses a default install reporting another version',
    async () => {
      const result = await runDefaultVerify(await makeDefaultInstall('2.0.0'))

      expect(result.status, result.output).not.toBe(0)
      expect(result.output).toContain('reported 2.0.0, expected 1.2.3')
    },
  )

  it.skipIf(skipUnlessWindows || !hasPowerShell)(
    'fails when the default install placed no command',
    async () => {
      const localAppData = await makeTempDir('ocbox-published-win-localappdata-empty-')
      const result = await runDefaultVerify(localAppData)

      expect(result.status, result.output).not.toBe(0)
    },
  )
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

describe('published install workflow: the default install only runs for the latest release', () => {
  const stepName = 'Record whether the tested tag is the latest release'

  it('runs the documented command with no OCBOX_VERSION or OCBOX_RELEASE_BASE', () => {
    for (const step of [
      'Install with the documented default command (macOS and Linux)',
      'Install with the documented default command (Windows)',
    ]) {
      const text = stepText(workflow, step)
      // The whole point of this step is the default path: any variable that
      // pins the release would make it a second copy of the exact-tag install.
      expect(text, step).not.toContain('OCBOX_VERSION:')
      expect(text, step).not.toContain('OCBOX_RELEASE_BASE:')
      expect(text).toContain(`steps.latest.outputs.match == 'true'`)
    }
    expect(workflow).toContain(`curl -fsSL ${INSTALL_SCRIPT_URL} | sh`)
    expect(workflow).toContain(`irm ${INSTALL_POWERSHELL_URL} | iex`)
    // Exactly one variable block per pin, both in the exact-tag steps.
    expect([...workflow.matchAll(/OCBOX_RELEASE_BASE:/g)]).toHaveLength(2)
  })

  it('keeps the exact-tag install mandatory and unchanged', () => {
    // Skipping the optional default check must never skip the pinned proof:
    // no condition on the exact-tag steps beyond the OS, and no `match` there.
    for (const step of [
      'Install with the documented one-line script (macOS and Linux)',
      'Install with the documented one-line script (Windows)',
      'Verify the installed CLI is the published tag (macOS and Linux)',
      'Verify the installed CLI is the published tag (Windows)',
    ]) {
      const text = stepText(workflow, step)
      expect(text, step).not.toContain('steps.latest')
      expect(text).toMatch(/if: runner\.os (?:==|!=) 'Windows'/)
    }
    // `set -euo pipefail` guards the Unix pipeline; without it a curl failure
    // before the pipe would be masked by sh's last-command status.
    expect(
      runBlock(workflow, 'Install with the documented one-line script (macOS and Linux)'),
    ).toMatch(/^set -euo pipefail\n/)
  })

  it('reads only public latest metadata and names the version it matched', () => {
    const text = stepText(workflow, stepName)
    expect(text).toContain(`LATEST_RELEASE_API: ${LATEST_RELEASE_API_URL}`)
    expect(text).toContain('"$LATEST_RELEASE_API"')
    expect(text).toContain('"match=" + matches')
    expect(text).toContain('tag_name')
    expect(text).toContain('$VERSION')
    // Public data only: no secret, no header value echoed, no JSON printed.
    expect(text).not.toMatch(/secrets\./)
    expect(text).not.toContain('Authorization')
    expect(text).not.toContain('GH_TOKEN')
    // A mismatch is a notice, never a silent pass.
    expect(text).toContain('::notice::Skipping the optional default-install check')
  })

  it('checks the default install before the pinned install replaces it', () => {
    const recordIndex = workflow.indexOf(`- name: ${stepName}`)
    const pinnedInstallIndex = workflow.indexOf(
      '- name: Install with the documented one-line script (macOS and Linux)',
    )
    for (const step of [
      'Install with the documented default command (macOS and Linux)',
      'Install with the documented default command (Windows)',
      'Verify the default install reports the exact version (macOS and Linux)',
      'Verify the default install reports the exact version (Windows)',
    ]) {
      const index = workflow.indexOf(`- name: ${step}`)
      expect(index, step).toBeGreaterThan(recordIndex)
      // The pinned install overwrites the same bin directory, so a check
      // after it would re-check the pinned copy and prove nothing.
      expect(index, step).toBeLessThan(pinnedInstallIndex)
    }
    // The match output gates every default-install step.
    const gates = [...workflow.matchAll(/steps\.latest\.outputs\.match == 'true'/g)]
    expect(gates.length).toBeGreaterThanOrEqual(4)
  })

  it.skipIf(skipOnWindows)('matches only the exact tag and version under test', async () => {
    async function runLatest(
      latest: { tag: string; raw?: string },
      testedTag = 'v1.2.3',
    ): Promise<{ status: number | null; output: string; githubOutput: string }> {
      const directory = await makeTempDir('ocbox-published-latest-')
      // The latest metadata is a file URL; the step reads it with curl, which
      // reads a local file for file://, so no network is involved.
      const apiFile = join(directory, 'latest-release.json')
      await writeFile(
        apiFile,
        latest.raw ??
          JSON.stringify({ tag_name: latest.tag, draft: false, prerelease: false, assets: [] }),
      )

      const githubOutput = join(directory, 'github-output')
      await writeFile(githubOutput, '')
      const summary = join(directory, 'step-summary')
      await writeFile(summary, '')
      const result = spawnSync('bash', ['-e', '-c', runBlock(workflow, stepName)], {
        env: {
          ...process.env,
          RUNNER_TEMP: await makeTempDir('ocbox-published-latest-runner-'),
          GITHUB_OUTPUT: githubOutput,
          GITHUB_STEP_SUMMARY: summary,
          LATEST_RELEASE_API: `file://${apiFile}`,
          TAG: testedTag,
          VERSION: testedTag.replace(/^v/, ''),
        },
        encoding: 'utf8',
      })
      return {
        status: result.status,
        output: commandOutput(result),
        githubOutput: await readFile(githubOutput, 'utf8'),
      }
    }

    // The tested tag is the latest release: the optional check is enabled.
    const match = await runLatest({ tag: 'v1.2.3' })
    expect(match.status, match.output).toBe(0)
    expect(match.githubOutput).toContain('match=true')
    expect(match.output).toContain('is the latest release')

    // Any other latest tag is a skip with a notice, never a pass or a swap.
    for (const tag of ['v1.2.4', 'v1.2.3-rc.1', 'v2.0.0', 'latest']) {
      const result = await runLatest({ tag })
      expect(result.status, `${tag}: ${result.output}`).toBe(0)
      expect(result.githubOutput).toContain('match=false')
      expect(result.output).toContain('::notice::Skipping the optional default-install check')
      expect(result.output).toContain('only the exact-tag install is proved')
    }

    // A tag that does not strip to the tested version cannot pass as it.
    const prefixed = await runLatest({ tag: 'v1.2.3' }, 'v1.2.3+build.5')
    expect(prefixed.githubOutput).toContain('match=false')

    // Unreadable metadata skips the optional check; it never fails the gate.
    for (const raw of ['not json', '[]', 'null', '']) {
      const result = await runLatest({ tag: 'v1.2.3', raw })
      expect(result.status, `${raw}: ${result.output}`).toBe(0)
      expect(result.githubOutput).toContain('match=false')
      expect(result.output).toContain('::notice::Skipping the optional default-install check')
    }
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
