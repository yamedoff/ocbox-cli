import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Init from '../../src/commands/init.js'
import ListSessions from '../../src/commands/ls.js'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, readFile: vi.fn(actual.readFile) }
})

const { mkdtemp, rm, writeFile } = fs
const originalEnvironment = { ...process.env }
const originalExitCode = process.exitCode
const roots: string[] = []

/** One real, fully valid fake-provider workspace, with no network dependency. */
const VALID_CONFIG = `schemaVersion = 1

[provider]
name = "fake"
runtimeClass = "container"
region = "local"

[sandbox]
operatingSystem = "linux"
architecture = "x86_64"
environmentName = "development"
image = { kind = "template", reference = "fake-node-24" }

[sandbox.resources]
cpuMillicores = 1000
memoryBytes = 2147483648
diskBytes = 10737418240

[network]
egress = "open"
allowedHosts = []
directInbound = "blocked"
previews = "authenticated_only"

[lifecycle]

[source]
kind = "none"

[env]
`

const EXPECTED_MESSAGE = 'Workspace configuration was not found; run ocbox init'

interface Envelope {
  kind: string
  data: {
    code?: unknown
    message?: unknown
    requestId?: unknown
    retryable?: unknown
    details?: { nextStep?: unknown }
  }
}

function output(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
}

/** Points every platform default at a fresh root so no real state is read. */
async function isolatedRoot(
  prefix: string,
): Promise<{ root: string; config: string; state: string }> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  process.env['HOME'] = join(root, 'home')
  process.env['XDG_CONFIG_HOME'] = join(root, 'config')
  process.env['XDG_STATE_HOME'] = join(root, 'state-home')
  process.env['APPDATA'] = join(root, 'appdata')
  process.env['LOCALAPPDATA'] = join(root, 'localappdata')
  process.env['USERPROFILE'] = join(root, 'userprofile')
  process.exitCode = 0
  return { root, config: join(root, 'opencloudbox.toml'), state: join(root, 'state') }
}

/** The first read succeeds; every later read of the same file is ENOENT. */
function removeAfterFirstRead(config: string): () => number {
  const read = vi.mocked(fs.readFile)
  const actualReadFile = read.getMockImplementation()
  if (actualReadFile === undefined) throw new Error('fixture reader was not retained')
  let configReads = 0
  read.mockImplementation(async (path, options) => {
    if (String(path) !== config) return actualReadFile(path, options)
    configReads += 1
    if (configReads === 1) return VALID_CONFIG
    throw Object.assign(new Error('fixture file disappeared'), { code: 'ENOENT' })
  })
  return () => configReads
}

function expectTypedNotFound(envelope: Envelope, root: string, written: string): void {
  expect(envelope.kind).toBe('error')
  expect(envelope.data.code).toBe('CONFIG_INVALID')
  expect(envelope.data.retryable).toBe(false)
  expect(String(envelope.data.requestId)).toMatch(/^[0-9a-f-]{36}$/u)
  expect(envelope.data.message).toBe(EXPECTED_MESSAGE)
  expect(String(envelope.data.details?.nextStep)).toContain('ocbox init')
  expect(written).not.toContain('ENOENT')
  expect(written).not.toContain(root)
}

describe('a workspace file disappearing between the two configuration reads', () => {
  it('returns a typed CONFIG_INVALID error from the requested-spec reread', async () => {
    const { root, config, state } = await isolatedRoot('ocbox-config-removal-')
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)

    try {
      const configReads = removeAfterFirstRead(config)

      await ListSessions.run(['--config', config, '--state-dir', state, '--json'], {
        root: process.cwd(),
      })

      expect(process.exitCode).toBe(1)
      expect(configReads()).toBe(2)
      expect(output(stdout)).toBe('')
      expectTypedNotFound(JSON.parse(output(stderr)) as Envelope, root, output(stderr))
    } finally {
      stdout.mockRestore()
      stderr.mockRestore()
    }
  })

  it('returns the same typed error from the init comparison read', async () => {
    const { root, config, state } = await isolatedRoot('ocbox-init-config-removal-')
    await writeFile(config, VALID_CONFIG)
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)

    try {
      const configReads = removeAfterFirstRead(config)

      await Init.run(['--config', config, '--state-dir', state, '--provider', 'fake', '--json'], {
        root: process.cwd(),
      })

      expect(process.exitCode).toBe(1)
      expect(configReads()).toBe(2)
      expect(output(stdout)).toBe('')
      expectTypedNotFound(JSON.parse(output(stderr)) as Envelope, root, output(stderr))
    } finally {
      stdout.mockRestore()
      stderr.mockRestore()
    }
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  process.exitCode = originalExitCode
  for (const name of Object.keys(process.env)) {
    if (!(name in originalEnvironment)) delete process.env[name]
  }
  Object.assign(process.env, originalEnvironment)
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
