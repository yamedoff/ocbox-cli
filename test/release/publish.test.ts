import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readExpectedChecksum } from '../../src/release/release.js'
import {
  CHECKSUM_FILE_NAME,
  RELEASE_TARBALL_PREFIX,
  releaseTarballName,
} from '../../src/release/source.js'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const workflowPath = join(repoRoot, '.github', 'workflows', 'release.yml')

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

/** Lines belonging to one `- name:` step, stopping before the next step. */
function stepLines(workflowText: string, name: string): string[] {
  const lines = workflowText.split(/\r?\n/)
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`)
  if (start === -1) throw new Error(`release.yml has no step named "${name}"`)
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

async function makeTempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  directories.push(directory)
  return directory
}

async function writePackageJson(root: string, version: string): Promise<void> {
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'opencloudbox', version }))
}

function commandOutput(result: {
  readonly stdout: string | Buffer | null
  readonly stderr: string | Buffer | null
}): string {
  return `${result.stdout ?? ''}${result.stderr ?? ''}`
}

// The resolve step must not branch on the event that started the suite. CI runs
// under workflow_dispatch and normal events, so every dispatch test pins an
// event explicitly instead of inheriting the runner's; the step ignores it.
const workflowDispatchEvent = { GITHUB_EVENT_NAME: 'workflow_dispatch' }
const normalEvent = { GITHUB_EVENT_NAME: 'push' }
// The maintainer-supplied evidence run lives in another repository, so the
// public smoke in this repository can never certify itself. The names are
// placeholders, not a real host or repository.
const externalReleaseCheck =
  'https://github.com/example-org/staging-evidence/actions/runs/1234567890'
const thisRepository = 'yamedoff/ocbox-cli'

/** package.json 1.2.3 plus the three assets scripts/pack-release.mjs writes. */
async function makeReleaseFixture(): Promise<string> {
  const version = '1.2.3'
  const root = await makeTempDir('ocbox-release-check-')
  await writePackageJson(root, version)

  const releaseDir = join(root, 'dist', 'release')
  await mkdir(releaseDir, { recursive: true })
  const bytes = Buffer.from('fixture release tarball bytes\n')
  const tarball = releaseTarballName(version)
  const digest = createHash('sha256').update(bytes).digest('hex')
  await writeFile(join(releaseDir, tarball), bytes)
  await writeFile(join(releaseDir, CHECKSUM_FILE_NAME), `${digest}  ${tarball}\n`)
  await writeFile(join(releaseDir, 'LATEST'), `${version}\n`)
  return root
}

/** A real commit so the workflow can resolve a tag pointing at it. */
async function makeTaggedCommit(
  tag?: string,
  options: { annotated?: boolean } = {},
): Promise<{ root: string; sha: string }> {
  const root = await makeTempDir('ocbox-release-resolve-')
  execFileSync('git', ['init', '-q'], { cwd: root })
  execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: root })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root })
  await writePackageJson(root, '1.2.3')
  execFileSync('git', ['add', '.'], { cwd: root })
  execFileSync('git', ['commit', '-q', '-m', 'fixture'], { cwd: root })
  if (tag !== undefined) {
    if (options.annotated === true) {
      execFileSync('git', ['tag', '-a', tag, '-m', 'fixture release'], { cwd: root })
    } else {
      execFileSync('git', ['tag', tag], { cwd: root })
    }
  }
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  return { root, sha }
}

describe('release workflow', () => {
  it('publishes only when a maintainer dispatches it by hand', () => {
    expect(workflow).toMatch(/^on:\s*\n(\s+#.*\n)*\s+workflow_dispatch:/m)
    // A green smoke run must never publish on its own, and a tag push or the
    // smoke's head branch/head SHA must never select what gets published.
    expect(workflow).not.toMatch(/^\s*workflow_run:/m)
    expect(workflow).not.toMatch(/^\s*push:/m)
    expect(workflow).not.toMatch(/workflow_run\./)
    expect(workflow).not.toMatch(/head_sha/)
    expect(workflow).not.toMatch(/head_branch/)
    expect(workflow).not.toMatch(/git tag --points-at/)
    expect(workflow).not.toMatch(/--list 'v\*'/)
    expect(workflow).toContain('contents: write')
    expect(workflow).toContain('gh release create')

    const uses = [...workflow.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)].map((match) =>
      String(match[1]),
    )
    expect(uses.length).toBeGreaterThan(0)
    for (const action of uses) {
      expect(action, `${action} must be pinned to a 40-hex commit SHA`).toMatch(/@[0-9a-f]{40}$/)
    }
  })
})

describe('release workflow: publish started by hand', () => {
  /**
   * Runs the Resolve the release tag step as a by-hand dispatch and returns
   * the step's exit status plus the GITHUB_OUTPUT and GITHUB_STEP_SUMMARY files.
   */
  async function dispatchRun(inputs: {
    tag: string
    cliSha?: string
    releaseCheck?: string
    createTag?: boolean
    annotated?: boolean
    event?: Record<string, string>
  }): Promise<{ status: number | null; output: string; summary: string; text: string }> {
    const { root, sha } = await makeTaggedCommit(
      inputs.createTag === false ? undefined : inputs.tag,
      { annotated: inputs.annotated === true },
    )
    const output = join(root, 'github-output')
    const summary = join(root, 'step-summary')
    await writeFile(output, '')
    await writeFile(summary, '')

    const result = spawnSync('bash', ['-e', '-c', runBlock(workflow, 'Resolve the release tag')], {
      cwd: root,
      env: {
        ...process.env,
        ...(inputs.event ?? workflowDispatchEvent),
        INPUT_TAG: inputs.tag,
        CLI_SHA: inputs.cliSha ?? sha,
        RELEASE_CHECK: inputs.releaseCheck ?? externalReleaseCheck,
        REPOSITORY: thisRepository,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
      encoding: 'utf8',
    })

    return {
      status: result.status,
      output: await readFile(output, 'utf8'),
      summary: await readFile(summary, 'utf8'),
      text: commandOutput(result),
    }
  }

  it('resolves the tag from the inputs, never from a run branch or head SHA', () => {
    const resolve = runBlock(workflow, 'Resolve the release tag')
    expect(resolve).toContain('INPUT_TAG')
    expect(resolve).toContain('CLI_SHA')
    expect(resolve).not.toContain('HEAD_SHA')
    expect(resolve).not.toContain('HEAD_BRANCH')
    expect(resolve).not.toContain('GITHUB_EVENT_NAME')
    expect(resolve).not.toContain('nothing to publish')
  })

  it.skipIf(skipOnWindows)(
    'publishes an existing tag when cli_sha and the external evidence URL match',
    async () => {
      const run = await dispatchRun({ tag: 'v1.2.3' })

      expect(run.status, run.text).toBe(0)
      expect(run.output).toContain('tag=v1.2.3')
      expect(run.summary).toContain(externalReleaseCheck)
      expect(run.text).toContain('external release check')
    },
  )

  it.skipIf(skipOnWindows)('peels an annotated tag before comparing cli_sha', async () => {
    const run = await dispatchRun({ tag: 'v1.2.3', annotated: true })

    expect(run.status, run.text).toBe(0)
    expect(run.output).toContain('tag=v1.2.3')
    // The tag object's own SHA differs from the commit it names; only the
    // peeled ^{commit} value can equal cli_sha.
    expect(run.summary).toContain('Tag commit:')
  })

  it.skipIf(skipOnWindows)(
    'refuses an annotated tag whose cli_sha is the tag object SHA',
    async () => {
      const tagObjectSha = await (async () => {
        const probe = await makeTaggedCommit('v1.2.3', { annotated: true })
        return execFileSync('git', ['rev-parse', 'refs/tags/v1.2.3'], {
          cwd: probe.root,
          encoding: 'utf8',
        }).trim()
      })()
      const run = await dispatchRun({ tag: 'v1.2.3', annotated: true, cliSha: tagObjectSha })

      expect(run.status, run.text).not.toBe(0)
      expect(run.text).toContain('not the requested cli_sha')
      expect(run.output).not.toContain('tag=')
    },
  )

  it.skipIf(skipOnWindows)('refuses a cli_sha that is not the tagged commit', async () => {
    const run = await dispatchRun({ tag: 'v1.2.3', cliSha: '0'.repeat(40) })

    expect(run.status, run.text).not.toBe(0)
    expect(run.text).toContain('not the requested cli_sha')
    expect(run.output).not.toContain('tag=')
  })

  for (const cliSha of ['', 'abc123', 'A'.repeat(40), 'g'.repeat(40), `${'a'.repeat(39)}z`]) {
    it.skipIf(skipOnWindows)(
      `refuses a cli_sha that is not 40 lowercase hex: "${cliSha}"`,
      async () => {
        const run = await dispatchRun({ tag: 'v1.2.3', cliSha })

        expect(run.status, run.text).not.toBe(0)
        expect(run.text).toContain('40-character lowercase hex')
        expect(run.output).not.toContain('tag=')
      },
    )
  }

  it.skipIf(skipOnWindows)(
    'accepts a prerelease tag in the shape parseVersion supports',
    async () => {
      // src/version/version.ts allows a -prerelease/+build suffix after the core.
      const run = await dispatchRun({ tag: 'v1.2.3-rc.1' })

      expect(run.status, run.text).toBe(0)
      expect(run.output).toContain('tag=v1.2.3-rc.1')
    },
  )

  it.skipIf(skipOnWindows)('refuses a tag input that does not exist', async () => {
    const run = await dispatchRun({ tag: 'v1.2.4', createTag: false })

    expect(run.status, run.text).not.toBe(0)
    expect(run.text).toContain('does not exist')
    expect(run.output).not.toContain('tag=')
  })

  it.skipIf(skipOnWindows)(
    'refuses a release_check run in this repository, so the smoke cannot self-certify',
    async () => {
      const run = await dispatchRun({
        tag: 'v1.2.3',
        releaseCheck: `https://github.com/${thisRepository}/actions/runs/1234567890`,
      })

      expect(run.status, run.text).not.toBe(0)
      expect(run.text).toContain('must be an external run')
      expect(run.output).not.toContain('tag=')
    },
  )

  it.skipIf(skipOnWindows)(
    'refuses a this-repository URL whatever its case or trailing characters',
    async () => {
      const run = await dispatchRun({
        tag: 'v1.2.3',
        releaseCheck: `https://github.com/${thisRepository.toUpperCase()}/actions/runs/1`,
      })

      expect(run.status, run.text).not.toBe(0)
      expect(run.text).toContain('must be an external run')
    },
  )

  const malformedReleaseChecks = [
    'https://example.test/actions/runs/1',
    'https://github.com/example-org/staging-evidence/actions/runs/not-a-number',
    'https://github.com/example-org/staging-evidence/actions/runs/',
    'https://github.com/example-org/actions/runs/1',
    'http://github.com/example-org/staging-evidence/actions/runs/1',
    'https://github.com/example-org/staging-evidence/actions/runs/1?foo=bar',
    'https://github.com/example-org/staging-evidence/actions/runs/1/attempts/2',
    'https://gitlab.com/example-org/staging-evidence/actions/runs/1',
    'https://github.com.example.test/example-org/staging-evidence/actions/runs/1',
    '',
  ]
  for (const releaseCheck of malformedReleaseChecks) {
    it.skipIf(skipOnWindows)(
      `refuses a release_check that is not a concrete external Actions run: "${releaseCheck}"`,
      async () => {
        const run = await dispatchRun({ tag: 'v1.2.3', releaseCheck })

        expect(run.status, run.text).not.toBe(0)
        expect(run.text).toContain('release_check must be a https://github.com/')
        expect(run.output).not.toContain('tag=')
      },
    )
  }

  it.skipIf(skipOnWindows)(
    'refuses a matching cli_sha when HEAD is not that commit (dispatch from a branch)',
    async () => {
      const { root, sha } = await makeTaggedCommit('v1.2.3')
      await writeFile(join(root, 'later.txt'), 'later\n')
      execFileSync('git', ['add', '.'], { cwd: root })
      execFileSync('git', ['commit', '-q', '-m', 'later'], { cwd: root })
      const output = join(root, 'github-output')
      const summary = join(root, 'step-summary')
      await writeFile(output, '')
      await writeFile(summary, '')

      const result = spawnSync(
        'bash',
        ['-e', '-c', runBlock(workflow, 'Resolve the release tag')],
        {
          cwd: root,
          env: {
            ...process.env,
            ...workflowDispatchEvent,
            INPUT_TAG: 'v1.2.3',
            CLI_SHA: sha,
            RELEASE_CHECK: externalReleaseCheck,
            REPOSITORY: thisRepository,
            GITHUB_OUTPUT: output,
            GITHUB_STEP_SUMMARY: summary,
          },
          encoding: 'utf8',
        },
      )

      expect(result.status, commandOutput(result)).not.toBe(0)
      expect(commandOutput(result)).toContain('Checked-out HEAD is')
      expect(await readFile(output, 'utf8')).not.toContain('tag=')
    },
  )

  it.skipIf(skipOnWindows)(
    'runs identically under a normal event, since it does not branch on the event',
    async () => {
      const run = await dispatchRun({ tag: 'v1.2.3', event: normalEvent })

      expect(run.status, run.text).toBe(0)
      expect(run.output).toContain('tag=v1.2.3')
    },
  )

  // A tag created from each value proves the shape check, not the missing-ref
  // check, is what refuses it: git accepts every one of these as a ref name.
  for (const tag of ['1.2.3', 'v1', 'v1.2', 'v1garbage', 'v1.2.3.4', 'V1.2.3']) {
    it.skipIf(skipOnWindows)(`refuses a malformed tag input ${tag}`, async () => {
      const run = await dispatchRun({ tag })

      expect(run.status, run.text).not.toBe(0)
      expect(run.text).toContain('must look like v1.2.3')
      expect(run.output).not.toContain('tag=')
    })
  }

  it('needs an existing tag, its commit SHA and an external evidence run', () => {
    const dispatch = workflow.slice(
      workflow.indexOf('workflow_dispatch:'),
      workflow.indexOf('permissions:'),
    )
    expect(dispatch).toContain('inputs:')
    expect(dispatch).toMatch(/tag:[\s\S]*?required: true/)
    expect(dispatch).toMatch(/cli_sha:[\s\S]*?required: true/)
    expect(dispatch).toMatch(/release_check:[\s\S]*?required: true/)
    expect(workflow).toContain("github.event_name == 'workflow_dispatch'")
    expect(workflow).toMatch(/^\s+ref: refs\/tags\/\$\{\{ inputs\.tag \}\}$/m)
    const resolve = stepText(workflow, 'Resolve the release tag')
    expect(resolve).toContain('does not exist')
    expect(resolve).toContain('refs/tags/$INPUT_TAG^{commit}')
    expect(resolve).toContain('actions/runs/[0-9]+')
    expect(resolve).toContain('must be an external run')
    expect(resolve).toContain('GITHUB_STEP_SUMMARY')
    // The workflow records that the evidence came from the maintainer and
    // cannot read its conclusion; it never claims to have verified the run.
    expect(resolve).toContain("cannot read that run's conclusion")
    expect(resolve).toContain('supplied by the maintainer')
  })
})

describe('release workflow: safe manual publication', () => {
  it('serializes publication and refuses an existing release before build work', () => {
    expect(workflow).toMatch(
      /^concurrency:\s*\n(?:\s+#.*\n)*\s+group:\s*publish-release\s*\n\s+cancel-in-progress:\s*false\s*$/m,
    )
    const resolveAt = workflow.indexOf('- name: Resolve the release tag')
    const duplicateAt = workflow.indexOf('- name: Refuse an already published release')
    const buildAt = workflow.indexOf('- name: Require the tag to match package.json')
    expect(duplicateAt).toBeGreaterThan(resolveAt)
    expect(duplicateAt).toBeLessThan(buildAt)
  })

  it.skipIf(skipOnWindows)('runs the duplicate-release guard against gh', async () => {
    const run = async (alreadyReleased: boolean) => {
      const root = await makeTempDir('ocbox-release-duplicate-')
      const gh = join(root, 'gh')
      await writeFile(gh, `#!/bin/sh\nexit ${alreadyReleased ? 0 : 1}\n`)
      await chmod(gh, 0o755)
      const result = spawnSync(
        'bash',
        ['-e', '-c', runBlock(workflow, 'Refuse an already published release')],
        {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${root}:${process.env['PATH'] ?? ''}`,
            RELEASE_TAG: 'v9.9.9',
            GH_TOKEN: 'fixture-token-not-a-real-secret',
          },
          encoding: 'utf8',
        },
      )
      return result
    }

    expect((await run(false)).status).toBe(0)
    const existing = await run(true)
    expect(existing.status).not.toBe(0)
    expect(commandOutput(existing)).toContain('already published')
  })
})

describe('release workflow: tag matches package.json', () => {
  const script = () => runBlock(workflow, 'Require the tag to match package.json')

  it('checks the tag the resolve step read from the dispatch input', () => {
    expect(stepText(workflow, 'Require the tag to match package.json')).toMatch(
      /RELEASE_TAG:\s*\$\{\{\s*steps\.tag\.outputs\.tag\s*\}\}/,
    )
    expect(workflow).toMatch(/^\s+ref: refs\/tags\/\$\{\{ inputs\.tag \}\}$/m)
  })

  it.skipIf(skipOnWindows)('accepts v<version> from package.json', async () => {
    const root = await makeTempDir('ocbox-release-tag-')
    await writePackageJson(root, '1.2.3')

    const result = spawnSync('bash', ['-e', '-c', script()], {
      cwd: root,
      env: { ...process.env, RELEASE_TAG: 'v1.2.3' },
      encoding: 'utf8',
    })

    expect(result.status, commandOutput(result)).toBe(0)
  })

  it.skipIf(skipOnWindows)('rejects a tag that does not match the package version', async () => {
    const root = await makeTempDir('ocbox-release-tag-')
    await writePackageJson(root, '1.2.3')

    const result = spawnSync('bash', ['-e', '-c', script()], {
      cwd: root,
      env: { ...process.env, RELEASE_TAG: 'v1.2.4' },
      encoding: 'utf8',
    })

    const output = commandOutput(result)
    expect(result.status, output).not.toBe(0)
    expect(output).toContain('v1.2.4')
    expect(output).toContain('1.2.3')
  })

  it.skipIf(skipOnWindows)('rejects a tag without the leading v', async () => {
    const root = await makeTempDir('ocbox-release-tag-')
    await writePackageJson(root, '1.2.3')

    const result = spawnSync('bash', ['-e', '-c', script()], {
      cwd: root,
      env: { ...process.env, RELEASE_TAG: '1.2.3' },
      encoding: 'utf8',
    })

    expect(result.status, commandOutput(result)).not.toBe(0)
  })
})

describe('release workflow: release files', () => {
  const script = () => runBlock(workflow, 'Check the release files')

  it('builds the files with the repository pack step', () => {
    expect(workflow).toContain('pnpm run pack:release')
  })

  it('checks the files on the macOS runner without GNU-only tools', () => {
    const check = script()
    expect(check).not.toContain('-maxdepth')
    expect(check).toContain('shasum -a 256')
    expect(check).toContain('openssl dgst -sha256')
  })

  it.skipIf(skipOnWindows)('accepts the three assets pack-release writes', async () => {
    const root = await makeReleaseFixture()

    const result = spawnSync('bash', ['-e', '-c', script()], {
      cwd: root,
      env: { ...process.env },
      encoding: 'utf8',
    })

    expect(result.status, commandOutput(result)).toBe(0)
  })

  it.skipIf(skipOnWindows)('rejects a fourth file in dist/release', async () => {
    const root = await makeReleaseFixture()
    await writeFile(join(root, 'dist', 'release', 'notes.txt'), 'unexpected\n')

    const result = spawnSync('bash', ['-e', '-c', script()], {
      cwd: root,
      env: { ...process.env },
      encoding: 'utf8',
    })

    expect(result.status, commandOutput(result)).not.toBe(0)
  })

  it.skipIf(skipOnWindows)('rejects a checksum that does not match the tarball', async () => {
    const root = await makeReleaseFixture()
    await writeFile(
      join(root, 'dist', 'release', CHECKSUM_FILE_NAME),
      `${'0'.repeat(64)}  ${releaseTarballName('1.2.3')}\n`,
    )

    const result = spawnSync('bash', ['-e', '-c', script()], {
      cwd: root,
      env: { ...process.env },
      encoding: 'utf8',
    })

    expect(result.status, commandOutput(result)).not.toBe(0)
  })

  it.skipIf(skipOnWindows)(
    'rejects a LATEST file that does not name the package version',
    async () => {
      const root = await makeReleaseFixture()
      await writeFile(join(root, 'dist', 'release', 'LATEST'), '9.9.9\n')

      const result = spawnSync('bash', ['-e', '-c', script()], {
        cwd: root,
        env: { ...process.env },
        encoding: 'utf8',
      })

      expect(result.status, commandOutput(result)).not.toBe(0)
    },
  )
})

describe('release workflow: published assets', () => {
  const publishStep = () => stepText(workflow, 'Publish the GitHub release')
  const checkStep = () => stepText(workflow, 'Check the release files')
  // Resolves to tarball="$release_dir/ocbox-${version}.tgz".
  const tarballExpression = `tarball="$release_dir/${releaseTarballName('${version}')}"`

  it('authenticates with GITHUB_TOKEN and names the resolved tag', () => {
    expect(publishStep()).toMatch(/GH_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/)
    expect(publishStep()).toMatch(/RELEASE_TAG:\s*\$\{\{\s*steps\.tag\.outputs\.tag\s*\}\}/)
  })

  it('uploads the same three asset names the clients download', () => {
    expect(publishStep()).toContain('release_dir=dist/release')
    expect(publishStep()).toContain(tarballExpression)
    expect(publishStep()).toContain(`sums="$release_dir/${CHECKSUM_FILE_NAME}"`)
    expect(publishStep()).toContain('latest="$release_dir/LATEST"')
  })

  it('passes the assets explicitly instead of uploading a glob', () => {
    expect(publishStep().replace(/\s+/g, ' ')).toContain(
      'gh release create "$RELEASE_TAG" --title "$RELEASE_TAG" --generate-notes --verify-tag "$tarball" "$sums" "$latest"',
    )
    expect(publishStep()).not.toContain('dist/release/*')
    expect(publishStep()).not.toMatch(/\$release_dir\/\*/)
  })

  it('requires exactly three files before publishing', () => {
    expect(checkStep()).toContain('-ne 3')
  })

  it('starts acceptance after the release with main, the exact tag and validated cli_sha', () => {
    const dispatchStep = stepText(workflow, 'Start the published-install acceptance workflow')
    // `gh workflow run` explicitly supplies the attestation that a release
    // event cannot carry. The value is the input checked against tag and HEAD.
    expect(dispatchStep.replace(/\\\r?\n/g, ' ').replace(/\s+/g, ' ')).toContain(
      'gh workflow run published-install.yml --ref main --field tag="$RELEASE_TAG" --field cli_sha="$RELEASE_CLI_SHA"',
    )
    expect(dispatchStep).toMatch(/GH_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/)
    expect(dispatchStep).toMatch(/RELEASE_TAG:\s*\$\{\{\s*steps\.tag\.outputs\.tag\s*\}\}/)
    expect(dispatchStep).toMatch(/RELEASE_CLI_SHA:\s*\$\{\{\s*inputs\.cli_sha\s*\}\}/)
    expect(dispatchStep).toContain('already validated')
    // The step must follow the release upload; a dispatch before the assets
    // exist would run the acceptance jobs against a missing release.
    expect(
      workflow.indexOf('- name: Start the published-install acceptance workflow'),
    ).toBeGreaterThan(workflow.indexOf('- name: Publish the GitHub release'))
    // No alternate trigger path: the release must not rely on `release: published`
    // and must not send a repository_dispatch.
    expect(workflow).not.toMatch(/^\s*release:\s*$/m)
    expect(workflow).not.toContain('repository_dispatch')
  })

  it.skipIf(skipOnWindows)('forwards exactly the validated cli_sha to the dispatch', async () => {
    const root = await makeTempDir('ocbox-release-dispatch-')
    const gh = join(root, 'gh')
    const argumentsFile = join(root, 'gh-arguments')
    await writeFile(gh, `#!/bin/sh\nprintf '%s\\n' "$@" > "$GH_ARGS_FILE"\n`)
    await chmod(gh, 0o755)
    const cliSha = 'a'.repeat(40)

    const result = spawnSync(
      'bash',
      ['-e', '-c', runBlock(workflow, 'Start the published-install acceptance workflow')],
      {
        cwd: root,
        env: {
          ...process.env,
          // biome-ignore lint/complexity/useLiteralKeys: Environment is an index signature
          PATH: `${root}:${process.env['PATH'] ?? ''}`,
          GH_ARGS_FILE: argumentsFile,
          GH_TOKEN: 'fixture-token-not-a-real-secret',
          RELEASE_TAG: 'v1.2.3',
          RELEASE_CLI_SHA: cliSha,
        },
        encoding: 'utf8',
      },
    )

    expect(result.status, commandOutput(result)).toBe(0)
    expect(await readFile(argumentsFile, 'utf8')).toBe(
      [
        'workflow',
        'run',
        'published-install.yml',
        '--ref',
        'main',
        '--field',
        'tag=v1.2.3',
        '--field',
        `cli_sha=${cliSha}`,
        '',
      ].join('\n'),
    )
  })

  it('grants only contents: write and actions: write, nothing broader', () => {
    const permissions = workflow.slice(workflow.indexOf('permissions:'), workflow.indexOf('jobs:'))
    expect(permissions).toMatch(/^\s+contents:\s*write\s*$/m)
    expect(permissions).toMatch(/^\s+actions:\s*write\s*$/m)
    // Write scopes beyond those two would widen the token this workflow needs.
    for (const scope of ['packages', 'pull-requests', 'issues', 'deployments', 'id-token']) {
      expect(permissions).not.toMatch(new RegExp(`^\\s+${scope}:`, 'm'))
    }
    expect(permissions).not.toMatch(/permissions:\s*write-all/)
  })
})

describe('release asset formats', () => {
  it('pins the SHA256SUMS and LATEST formats pack-release writes', async () => {
    const pack = await readFile(join(repoRoot, 'scripts', 'pack-release.mjs'), 'utf8')

    expect(pack).toContain("writeFileSync(join(dir, 'SHA256SUMS'), `${hash}  ${name}\\n`)")
    expect(pack).toContain("writeFileSync(join(dir, 'LATEST'), `${pkg.version}\\n`)")
  })

  it('reads the digest the workflow publishes', async () => {
    const root = await makeTempDir('ocbox-release-sums-')
    const digest = createHash('sha256').update('fixture release bytes\n').digest('hex')
    const asset = releaseTarballName('1.2.3')
    const sums = join(root, CHECKSUM_FILE_NAME)
    await writeFile(sums, `${digest}  ${asset}\n`)

    await expect(readExpectedChecksum(sums, asset)).resolves.toBe(digest)
  })

  it('keeps the install scripts on the same names and second checksum field', async () => {
    const shell = await readFile(join(repoRoot, 'install.sh'), 'utf8')
    const powerShell = await readFile(join(repoRoot, 'install.ps1'), 'utf8')

    expect(shell).toContain(`tarball_name="${RELEASE_TARBALL_PREFIX}\${version}.tgz"`)
    expect(shell).toContain(`"${CHECKSUM_FILE_NAME}"`)
    expect(shell).toContain('file=$2')
    expect(shell).toContain('sub(/^\\*/, "", file)')

    expect(powerShell).toContain(`$tarballName = "${RELEASE_TARBALL_PREFIX}$version.tgz"`)
    expect(powerShell).toContain(`'${CHECKSUM_FILE_NAME}'`)
    expect(powerShell).toContain("-split '\\s+', 2")
  })
})
