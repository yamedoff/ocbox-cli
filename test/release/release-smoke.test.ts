import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const workflowPath = join(repoRoot, '.github', 'workflows', 'release-smoke.yml')
const publishWorkflowPath = join(repoRoot, '.github', 'workflows', 'release.yml')

const stepName = 'Assert the PATH ocbox is the packed release'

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
  if (start === -1) throw new Error(`release-smoke.yml has no step named "${name}"`)
  const end = lines.findIndex((line, index) => index > start && /^\s*- name:/.test(line))
  return lines.slice(start, end === -1 ? lines.length : end)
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

/**
 * A stand-in `ocbox` command that prints the line the real CLI prints
 * (`opencloudbox/<version> <platform>-<arch> node-<version>`) for the version
 * given, or fails outright when `version` is null.
 */
async function writeFakeOcbox(root: string, version: string | null): Promise<string> {
  const bin = join(root, 'bin')
  await mkdir(bin, { recursive: true })
  const script = join(bin, 'ocbox')
  if (version === null) {
    await writeFile(script, '#!/bin/sh\necho "ocbox: broken install" >&2\nexit 1\n')
  } else {
    await writeFile(script, `#!/bin/sh\necho "opencloudbox/${version} linux-x64 node-v24.20.0"\n`)
  }
  await chmod(script, 0o755)
  return bin
}

/** The step must parse and run as a POSIX sh script; bash runs it here. */
function runStep(root: string, binDirectory: string | null) {
  // No shim (binDirectory === null) still gives node its own directory plus the
  // shell homedirs, never an unrelated real `ocbox` already installed on PATH.
  const { PATH: inheritedPath, SystemRoot: windowsRoot = 'C:\\Windows\\System32' } = process.env
  const usableDirectories: string[] =
    binDirectory !== null
      ? [binDirectory, inheritedPath ?? '']
      : [
          dirname(process.execPath),
          ...(process.platform === 'win32'
            ? [windowsRoot, 'C:\\Program Files\\Git\\bin']
            : ['/usr/bin', '/bin']),
        ]
  const path = usableDirectories.filter(Boolean).join(delimiter)
  return spawnSync('bash', ['-e', '-c', runBlock(workflow, stepName)], {
    cwd: root,
    env: { ...process.env, PATH: path },
    encoding: 'utf8',
  })
}

function commandOutput(result: {
  readonly stdout: string | Buffer | null
  readonly stderr: string | Buffer | null
}): string {
  return `${result.stdout ?? ''}${result.stderr ?? ''}`
}

describe('release staging smoke: the PATH command is the packed release', () => {
  it('asserts the installed version before the live staging smoke', () => {
    const stepIndex = workflow.indexOf(`- name: ${stepName}`)
    expect(stepIndex).toBeGreaterThan(-1)
    // The assertion is about the files the install steps just placed on PATH,
    // so it must run after both PATH steps and before the hosted smoke.
    const windowsPathIndex = workflow.indexOf('- name: Put the installed ocbox on PATH (Windows)')
    const smokeIndex = workflow.indexOf('- name: Run the staging smoke')
    expect(windowsPathIndex).toBeGreaterThan(-1)
    expect(windowsPathIndex, 'the version assertion must run after the PATH steps').toBeLessThan(
      stepIndex,
    )
    expect(stepIndex, 'the version assertion must run before the staging smoke').toBeLessThan(
      smokeIndex,
    )
  })

  it('compares ocbox --version with package.json on the same bash shell', () => {
    const step = stepLines(workflow, stepName).join('\n')
    expect(step).toMatch(/shell:\s*bash/)
    expect(step).toContain('package.json')
    expect(step).toContain('command -v ocbox')
    expect(step).toContain('--version')
    // oclif prints "<package>/<version> ..."; the version token is what is
    // compared, never the whole line.
    expect(step).toContain('%%[[:space:]]*')
    expect(step).toContain('##*/')
    // A CRLF line from a Windows PowerShell runner must not break the compare.
    expect(step).toContain("%$'\\r'")
  })

  it('carries no secret and runs no hosted command', () => {
    const step = stepLines(workflow, stepName).join('\n')
    // This is the source-installed check: it reads the checkout's package.json
    // and the local command only.
    expect(step).not.toMatch(/secrets\./)
    expect(step).not.toMatch(/\bOCB_STAGING_/)
    // The only ocbox invocation is `--version`; no hosted verb appears.
    // `version_line=$("$ocbox_path" --version)` wraps it in a command
    // substitution, so the argument ends at the closing parenthesis.
    const invocations = [...step.matchAll(/"\$ocbox_path"\s+([^\s)]+)/g)].map((match) => match[1])
    expect(invocations).toEqual(['--version'])
    for (const verb of ['sizes', 'start', 'exec', 'destroy', 'init', 'auth']) {
      expect(step).not.toMatch(new RegExp(`ocbox_path"?\\s+${verb}\\b`))
    }
  })

  it('cannot be confused with the post-release public-asset gate', async () => {
    // The separate gate inspects a published GitHub release; this one installs
    // a locally packed tarball through the real install scripts.
    const step = stepLines(workflow, stepName).join('\n')
    expect(step).not.toMatch(/github\.com/)
    expect(step).not.toMatch(/gh\s+release/)
    expect(step).not.toMatch(/curl|wget/)
    expect(step).not.toContain('releases/latest')

    // The publish workflow is the post-release path and stays untouched here:
    // its steps are not referenced by the assertion.
    const publishWorkflow = await readFile(publishWorkflowPath, 'utf8')
    expect(publishWorkflow).not.toContain(stepName)
    expect(step).not.toContain('Publish the GitHub release')
    expect(step).not.toContain('workflow_run')
  })

  it('installs from the local release files, not from a download', () => {
    // The version the assertion compares against is the one `pack:release`
    // stamps into the tarball name; both install steps point at that folder.
    expect(workflow).toContain('pnpm run pack:release')
    expect(workflow).toMatch(
      /OCBOX_RELEASE_BASE:\s*\$\{\{\s*github\.workspace\s*\}\}\/dist\/release/,
    )
    expect(workflow).toMatch(
      /OCBOX_RELEASE_BASE:\s*\$\{\{\s*github\.workspace\s*\}\}\\dist\\release/,
    )
  })

  it.skipIf(skipOnWindows)('accepts a command reporting the package version', async () => {
    const root = await makeTempDir('ocbox-smoke-assert-')
    await writePackageJson(root, '1.2.3')
    const bin = await writeFakeOcbox(root, '1.2.3')

    const result = runStep(root, bin)

    expect(result.status, commandOutput(result)).toBe(0)
    expect(commandOutput(result)).toContain('matching package.json')
  })

  it.skipIf(skipOnWindows)('refuses a command reporting another version', async () => {
    const root = await makeTempDir('ocbox-smoke-assert-')
    await writePackageJson(root, '1.2.3')
    const bin = await writeFakeOcbox(root, '0.9.9')

    const result = runStep(root, bin)

    const output = commandOutput(result)
    expect(result.status, output).not.toBe(0)
    expect(output).toContain('0.9.9')
    expect(output).toContain('1.2.3')
  })

  it.skipIf(skipOnWindows)('refuses when no ocbox is on PATH', async () => {
    const root = await makeTempDir('ocbox-smoke-assert-')
    await writePackageJson(root, '1.2.3')

    const result = runStep(root, null)

    const output = commandOutput(result)
    expect(result.status, output).not.toBe(0)
    expect(output).toContain('No ocbox command is on PATH')
  })

  it.skipIf(skipOnWindows)('refuses a command that cannot print its version', async () => {
    const root = await makeTempDir('ocbox-smoke-assert-')
    await writePackageJson(root, '1.2.3')
    const bin = await writeFakeOcbox(root, null)

    const result = runStep(root, bin)

    const output = commandOutput(result)
    expect(result.status, output).not.toBe(0)
    expect(output).toContain('--version failed')
  })
})
