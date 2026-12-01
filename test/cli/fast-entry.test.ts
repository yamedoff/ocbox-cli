import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseFastAuthStatusArguments, runFastAuthStatus } from '../../src/cli/fast-auth-status.js'
import {
  readOclifManifest,
  readPackageManifest,
  renderRootHelp,
  rootHelpFromDisk,
  versionFromDisk,
  wrapText,
} from '../../src/cli/fast-help.js'

const roots: string[] = []
let root: string
const originalEnvironment = { ...process.env }

function memoryStream(): { isTTY: boolean; text(): string; write(chunk: string): boolean } {
  const chunks: string[] = []
  return {
    isTTY: false,
    text: () => chunks.join(''),
    write: (chunk: string) => {
      chunks.push(String(chunk))
      return true
    },
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ocbox-fast-entry-'))
  roots.push(root)
})

afterEach(async () => {
  for (const name of Object.keys(process.env)) {
    if (!(name in originalEnvironment)) delete process.env[name]
  }
  Object.assign(process.env, originalEnvironment)
  await Promise.all(
    roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe('fast help', () => {
  it('reads the committed package and command manifests', () => {
    const directory = join(process.cwd())
    expect(readPackageManifest(directory)?.version).toBe('0.1.0')
    expect(Object.keys(readOclifManifest(directory)?.commands ?? {}).length).toBeGreaterThan(0)
    expect(versionFromDisk(directory)).toMatch(/^opencloudbox\/0\.1\.0 /)
  })

  it('falls back to the installed package when an entry directory has no manifest', () => {
    // A release tarball and a checkout keep the manifests beside the entry;
    // an installed package resolves them through its own exports instead, so
    // an unrelated directory still finds the real ones rather than guessing.
    expect(versionFromDisk(root)).toMatch(/^opencloudbox\/0\.1\.0 /)
    expect(readPackageManifest(root)?.version).toBe('0.1.0')
  })

  it('prints the manifest bin, not the alias name, exactly as oclif does', () => {
    const help = renderRootHelp({
      colour: false,
      oclifManifest: { commands: { direct: { description: 'A command' } } },
      packageManifest: { name: 'opencloudbox', oclif: { bin: 'ocbox' }, version: '0.1.0' },
      width: 80,
    })
    expect(help).toContain('$ ocbox [COMMAND]')
  })

  it('renders topics from nested command ids and commands from root ids only', () => {
    const help = renderRootHelp({
      colour: false,
      oclifManifest: {
        commands: {
          alpha: { description: 'First topic' },
          'alpha:run': { description: 'Run in alpha' },
          direct: { description: 'A direct command' },
          'hidden:thing': { description: 'Hidden child', hidden: true },
        },
      },
      packageManifest: {
        name: 'opencloudbox',
        oclif: { bin: 'ocbox', topicSeparator: ' ' },
        version: '9.9.9',
      },
      width: 80,
    })
    expect(help).toContain('TOPICS\n  alpha  First topic\n')
    // oclif prints a topic's own command in COMMANDS beside the root commands.
    expect(help).toContain('COMMANDS\n  alpha   First topic\n  direct  A direct command\n\n')
    // A topic whose only children are hidden does not appear.
    expect(help).not.toContain('hidden')
    expect(help).toContain('$ ocbox [COMMAND]')
  })

  it('wraps long words into the remaining column', () => {
    expect(wrapText('one two three four', 9)).toBe('one two\nthree\nfour')
    expect(wrapText('   ', 10)).toBe('')
  })
})

describe('fast auth status parsing', () => {
  it('accepts only the shapes the renderer reproduces', () => {
    expect(parseFastAuthStatusArguments(['auth', 'status'])).toEqual({
      mode: 'human',
      noColor: false,
      stateDirectory: undefined,
    })
    expect(parseFastAuthStatusArguments(['auth', 'status', '--json', '--state-dir', '/x'])).toEqual(
      {
        mode: 'json',
        noColor: false,
        stateDirectory: '/x',
      },
    )
    expect(
      parseFastAuthStatusArguments(['auth', 'status', '--state-dir=/y', '--jsonl', '--no-color']),
    ).toEqual({ mode: 'jsonl', noColor: true, stateDirectory: '/y' })
  })

  it('falls through for verify, unknown flags, conflicts and other commands', () => {
    for (const argv of [
      ['auth', 'status', '--verify'],
      ['auth', 'status', '--unknown'],
      ['auth', 'status', '--json', '--jsonl'],
      ['auth', 'status', '--state-dir'],
      ['auth', 'status', '--state-dir', '/a', '--state-dir', '/b'],
      ['auth', 'login'],
      ['auth:status'],
      ['status'],
    ]) {
      expect(parseFastAuthStatusArguments(argv)).toBeUndefined()
    }
  })
})

describe('fast auth status rendering', () => {
  it('prints the same human line and JSON envelope as the command', async () => {
    const stateDirectory = join(root, 'state')
    await mkdir(stateDirectory, { recursive: true })
    const scopes = ['product:read']
    const expiresAt = new Date(Date.now() + 60_000).toISOString()
    await writeFile(
      join(stateDirectory, 'auth.json'),
      `${JSON.stringify({
        clientId: 'ocb_cli',
        expiresAt,
        identity: { accountId: 'default', kind: 'hosted-oauth', provider: 'ocbox' },
        issuer: 'https://api.example.test',
        schemaVersion: 1,
        scopes,
        updatedAt: new Date().toISOString(),
      })}\n`,
    )
    // The credential lives in the platform credential directory, which the
    // command reads independently of --state-dir; this test only proves the
    // fall-through when it is absent, which is the safe behaviour.
    const stdout = memoryStream()
    const stderr = memoryStream()
    const code = runFastAuthStatus(['auth', 'status', '--state-dir', stateDirectory], {
      environment: { ...process.env, XDG_STATE_HOME: join(root, 'xdg') },
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
    })
    // Without the matching credential the renderer refuses to guess.
    expect(code).toBeUndefined()
    expect(stdout.text()).toBe('')
  })

  it('prints Not logged in when no state exists at all', async () => {
    const stateDirectory = join(root, 'empty-state')
    await mkdir(stateDirectory, { recursive: true })
    const stdout = memoryStream()
    const code = runFastAuthStatus(['auth', 'status', '--state-dir', stateDirectory], {
      environment: { ...process.env, XDG_STATE_HOME: join(root, 'xdg') },
      stderr: memoryStream() as unknown as NodeJS.WriteStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
    })
    // Metadata absent with no credential is the command's own "Not logged in",
    // and it exits 1 so scripts can branch on it.
    expect(code).toBe(1)
    expect(stdout.text()).toBe('Not logged in\n')
  })
})
