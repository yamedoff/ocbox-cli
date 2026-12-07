import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Exec from '../../src/commands/exec.js'
import Init from '../../src/commands/init.js'
import ListSessions from '../../src/commands/ls.js'

/**
 * A workspace `opencloudbox.toml` that fails validation is a first-user
 * failure: `init` validates an existing file, and every lifecycle command
 * loads it. It must cross the same typed-error boundary as every other
 * failure, on both channels, with a next step and no host path.
 *
 * The simulated boundary is the real config parser (`parseProjectConfig`)
 * reading a real temporary file; no network, credential or provider call is
 * involved, and none is expected: each command must fail before one.
 */
const originalExitCode = process.exitCode
const originalEnvironment = { ...process.env }
const roots: string[] = []
let root: string
let state: string
let config: string
let stdoutSpy: ReturnType<typeof vi.spyOn>
let stderrSpy: ReturnType<typeof vi.spyOn>

function output(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
}

/** Every section the schema requires, with no optional values. */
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

/** One unknown section: exactly one diagnostic, naming a suggested field. */
const UNKNOWN_FIELD_CONFIG = `${VALID_CONFIG}\n[sandbvox]\nx = 1\n`

/**
 * A provider region that fails the schema pattern. Zod echoes the pattern
 * (`/^[a-z0-9][a-z0-9-]{0,62}$/`) in its message, and that leading slash
 * reads as a rooted POSIX path to the output classifier, so the typed-error
 * schema refuses it verbatim. The boundary must still answer with the field.
 */
const UNSAFE_DIAGNOSTIC_CONFIG = VALID_CONFIG.replace('region = "local"', 'region = "BAD"')

const SYNTAX_CONFIG = 'schemaVersion = "unterminated'

function runArguments(...extra: string[]): string[] {
  return ['--config', config, '--state-dir', state, ...extra]
}

function errorEnvelope(): {
  kind: string
  data: {
    code?: unknown
    message?: unknown
    requestId?: unknown
    retryable?: unknown
    details?: unknown
  }
} {
  return JSON.parse(output(stderrSpy)) as ReturnType<typeof errorEnvelope>
}

beforeEach(async () => {
  process.exitCode = 0
  root = await mkdtemp(join(tmpdir(), 'ocbox-config-boundary-'))
  roots.push(root)
  process.env['HOME'] = join(root, 'home')
  process.env['XDG_CONFIG_HOME'] = join(root, 'config')
  process.env['XDG_STATE_HOME'] = join(root, 'state-home')
  process.env['APPDATA'] = join(root, 'appdata')
  process.env['LOCALAPPDATA'] = join(root, 'localappdata')
  process.env['USERPROFILE'] = join(root, 'userprofile')
  state = join(root, 'state')
  config = join(root, 'opencloudbox.toml')
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
})

afterEach(async () => {
  stdoutSpy.mockRestore()
  stderrSpy.mockRestore()
  vi.restoreAllMocks()
  process.exitCode = originalExitCode
  for (const name of Object.keys(process.env)) {
    if (!(name in originalEnvironment)) delete process.env[name]
  }
  Object.assign(process.env, originalEnvironment)
  await Promise.all(
    roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

const REMEDY =
  'Fix the reported fields in opencloudbox.toml, then rerun the command; `ocbox init` writes a starter file if you need one.'

describe('an invalid workspace configuration stays a typed error', () => {
  it('answers ls --json with CONFIG_INVALID, a request ID and the next step', async () => {
    await writeFile(config, UNKNOWN_FIELD_CONFIG)

    await ListSessions.run(runArguments('--json'), { root: process.cwd() })

    expect(process.exitCode).toBe(1)
    expect(output(stdoutSpy)).toBe('')
    const envelope = errorEnvelope()
    expect(envelope.kind).toBe('error')
    expect(envelope.data.code).toBe('CONFIG_INVALID')
    expect(envelope.data.retryable).toBe(false)
    expect(String(envelope.data.requestId)).toMatch(/^[0-9a-f-]{36}$/u)
    expect(String(envelope.data.message)).toContain('sandbvox')
    expect(String(envelope.data.message)).toContain('opencloudbox.toml')
    expect(String(envelope.data.message)).toContain(REMEDY)
    expect((envelope.data.details as { nextStep?: unknown }).nextStep).toBe(REMEDY)
  })

  it('answers ls --jsonl with the same typed envelope on one line', async () => {
    await writeFile(config, UNKNOWN_FIELD_CONFIG)

    await ListSessions.run(runArguments('--jsonl'), { root: process.cwd() })

    expect(process.exitCode).toBe(1)
    const envelope = errorEnvelope()
    expect(envelope.kind).toBe('error')
    expect(envelope.data.code).toBe('CONFIG_INVALID')
  })

  it('prints the field and the remedy once on the human channel', async () => {
    await writeFile(config, UNKNOWN_FIELD_CONFIG)

    await ListSessions.run(runArguments(), { root: process.cwd() })

    expect(process.exitCode).toBe(1)
    const printed = output(stderrSpy)
    expect(printed).toContain('sandbvox')
    expect(printed).toContain(REMEDY)
    expect(printed.split(REMEDY).length - 1).toBe(1)
    expect(printed).not.toContain('ConfigValidationError')
  })

  it('answers ocbox init on an existing invalid file with the same typed error', async () => {
    await writeFile(config, UNKNOWN_FIELD_CONFIG)

    await Init.run(runArguments('--json'), { root: process.cwd() })

    expect(process.exitCode).toBe(1)
    expect(output(stdoutSpy)).toBe('')
    const envelope = errorEnvelope()
    expect(envelope.data.code).toBe('CONFIG_INVALID')
    expect(String(envelope.data.message)).toContain('sandbvox')
  })

  it('names a syntax failure without echoing the file text', async () => {
    await writeFile(config, SYNTAX_CONFIG)

    await ListSessions.run(runArguments('--json'), { root: process.cwd() })

    expect(process.exitCode).toBe(1)
    const envelope = errorEnvelope()
    expect(envelope.data.code).toBe('CONFIG_INVALID')
    expect(String(envelope.data.message)).toContain('Invalid TOML syntax')
    expect(String(envelope.data.message)).not.toContain('unterminated')
  })

  it('never prints the host path the config was loaded from', async () => {
    await writeFile(config, UNKNOWN_FIELD_CONFIG)

    await ListSessions.run(runArguments('--json'), { root: process.cwd() })

    expect(output(stdoutSpy) + output(stderrSpy)).not.toContain(root)
  })

  it('never crashes on a diagnostic the typed-error schema would refuse', async () => {
    await writeFile(config, UNSAFE_DIAGNOSTIC_CONFIG)

    await ListSessions.run(runArguments('--json'), { root: process.cwd() })

    // The boundary replaces the pattern echo with the field name rather than
    // letting the OcboxError constructor throw on it, and the human wording
    // never shows the classifier's marker in place of the real detail.
    expect(process.exitCode).toBe(1)
    const envelope = errorEnvelope()
    expect(envelope.data.code).toBe('CONFIG_INVALID')
    expect(String(envelope.data.message)).toContain('provider.region')
    expect(String(envelope.data.message)).not.toContain('must match pattern /^')
    expect(String(envelope.data.message)).not.toContain('[LOCAL_PATH]')
  })
})

describe('ocbox exec surfaces the same configuration failure', () => {
  it('human mode names the field and the remedy instead of a blank failure', async () => {
    await writeFile(config, UNKNOWN_FIELD_CONFIG)

    await Exec.run(runArguments('--', 'true'), { root: process.cwd() })

    expect(process.exitCode).toBe(125)
    const printed = output(stderrSpy)
    expect(printed).toContain('sandbvox')
    expect(printed).toContain(REMEDY)
    expect(printed).not.toBe('Execution infrastructure failed\n')
  })

  it('missing configuration prints its recovery next step', async () => {
    await Exec.run(runArguments('--', 'true'), { root: process.cwd() })

    expect(process.exitCode).toBe(125)
    expect(output(stderrSpy)).toBe(
      'Workspace configuration was not found; run ocbox init\n' +
        'Next: Restore the workspace configuration with ocbox init, then rerun the command.\n',
    )
  })

  it('--json carries the typed detail in the infrastructure envelope', async () => {
    await writeFile(config, UNKNOWN_FIELD_CONFIG)

    await Exec.run(runArguments('--json', '--', 'true'), { root: process.cwd() })

    expect(process.exitCode).toBe(125)
    const envelope = JSON.parse(output(stdoutSpy)) as {
      outcome: string
      error?: { code?: unknown; message?: unknown }
    }
    expect(envelope.outcome).toBe('infrastructure_error')
    expect(envelope.error?.code).toBe('CONFIG_INVALID')
    expect(String(envelope.error?.message)).toContain('sandbvox')
  })
})
