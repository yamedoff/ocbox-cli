import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PROJECT_CONFIG } from '../../src/cli/runtime.js'
import { parseProjectConfig, toSandboxSpec } from '../../src/config/index.js'
import { SandboxIdSchema, SessionIdSchema } from '../../src/domain/ids.js'
import Exec from '../../src/commands/exec.js'
import Start from '../../src/commands/start.js'
import { LifecycleStore, projectIdForPath } from '../../src/lifecycle/index.js'

/**
 * `ocbox exec --session <hosted id>` must run in the Session that reference
 * resolves to. The command strips the hosted selection from the token stream it
 * hands its execution grammar and resolves the reference itself; a regression
 * where the grammar's own `sessionId` is compared with the resolved Session
 * refuses every mapped `ses_`/`bnd_` reference with "The requested Session does
 * not match the selected Session".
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

const HOSTED_SESSION_ID = 'ses_0123456789abcdef0123456789abcd'
const HOSTED_BOX_ID = 'bnd_0123456789abcdef0123456789abcd'

beforeEach(async () => {
  process.exitCode = 0
  root = await mkdtemp(join(tmpdir(), 'ocbox-exec-hosted-session-'))
  roots.push(root)
  process.env['HOME'] = join(root, 'home')
  process.env['XDG_CONFIG_HOME'] = join(root, 'config')
  process.env['XDG_STATE_HOME'] = join(root, 'state-home')
  process.env['APPDATA'] = join(root, 'appdata')
  process.env['LOCALAPPDATA'] = join(root, 'localappdata')
  process.env['USERPROFILE'] = join(root, 'userprofile')
  state = join(root, 'state')
  config = join(root, 'opencloudbox.toml')
  await writeFile(config, DEFAULT_PROJECT_CONFIG)
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
})

afterEach(async () => {
  stdoutSpy.mockRestore()
  stderrSpy.mockRestore()
  process.exitCode = originalExitCode
  for (const name of Object.keys(process.env)) {
    if (!(name in originalEnvironment)) delete process.env[name]
  }
  Object.assign(process.env, originalEnvironment)
  await Promise.all(
    roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

/**
 * Starts one fake-provider box and records a hosted mapping for it under
 * `scope`, the way a hosted `start` records the server's ids. Returns the local
 * Session and Sandbox IDs the mapping points at.
 */
async function seedBoxWithHostedMapping(
  hostedSessionId: string,
  hostedSandboxId: string,
): Promise<{ readonly sessionId: string; readonly sandboxId: string }> {
  const runtime = ['--config', config, '--state-dir', state]
  await Start.run(runtime, { root: process.cwd() })
  expect(process.exitCode ?? 0).toBe(0)

  const projectId = projectIdForPath(resolve(process.cwd()))
  const store = new LifecycleStore(state, projectId)
  const seeded = await store.load()
  const session = Object.values(seeded.sessions)[0]
  const sandbox = Object.values(seeded.sandboxes)[0]
  if (session === undefined || sandbox === undefined) throw new Error('start seeded no box')
  const now = new Date().toISOString()
  const sandboxId = SandboxIdSchema.parse(sandbox.id)
  await store.update((current) => ({
    ...current,
    hostedMappings: {
      scope: {
        [sandboxId]: {
          createdAt: now,
          deleted: false,
          hostedSessionId,
          hostedSandboxId,
          localId: sandboxId,
          localProjectId: projectId,
          localSessionId: SessionIdSchema.parse(session.id),
          spec: toSandboxSpec(parseProjectConfig(DEFAULT_PROJECT_CONFIG)),
          stale: false,
          updatedAt: now,
        },
      },
    },
  }))
  return { sessionId: session.id, sandboxId: sandbox.id }
}

const printMarker = (marker: string): readonly string[] => [
  process.execPath,
  '-e',
  `process.stdout.write(${JSON.stringify(marker)})`,
]

/** The command output the JSONL stream carries, base64-decoded per stdout event. */
function decodedStdout(text: string): string {
  const chunks: string[] = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue
    let document: unknown
    try {
      document = JSON.parse(line)
    } catch {
      continue
    }
    if (
      document !== null &&
      typeof document === 'object' &&
      (document as { kind?: unknown }).kind === 'event' &&
      (document as { event?: unknown }).event === 'stdout' &&
      typeof (document as { data?: unknown }).data === 'string'
    ) {
      chunks.push(Buffer.from((document as { data: string }).data, 'base64').toString('utf8'))
    }
  }
  return chunks.join('')
}

describe('ocbox exec --session with a hosted reference', () => {
  it('runs in the Session a mapped ses_ id resolves to', async () => {
    await seedBoxWithHostedMapping(HOSTED_SESSION_ID, HOSTED_BOX_ID)

    stdoutSpy.mockClear()
    await Exec.run(
      [
        '--config',
        config,
        '--state-dir',
        state,
        '--session',
        HOSTED_SESSION_ID,
        '--jsonl',
        '--',
        ...printMarker('hosted-ref-ok'),
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode ?? 0).toBe(0)
    expect(decodedStdout(output(stdoutSpy))).toBe('hosted-ref-ok')
    expect(output(stdoutSpy)).not.toContain('does not match the selected Session')
  })

  it('runs in the Session a mapped bnd_ box id resolves to', async () => {
    await seedBoxWithHostedMapping(HOSTED_SESSION_ID, HOSTED_BOX_ID)

    stdoutSpy.mockClear()
    await Exec.run(
      [
        '--config',
        config,
        '--state-dir',
        state,
        '--session',
        HOSTED_BOX_ID,
        '--jsonl',
        '--',
        ...printMarker('box-ref-ok'),
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode ?? 0).toBe(0)
    expect(decodedStdout(output(stdoutSpy))).toBe('box-ref-ok')
  })

  it('reports an unknown hosted reference as a pre-start failure, not a run', async () => {
    await seedBoxWithHostedMapping(HOSTED_SESSION_ID, HOSTED_BOX_ID)

    stdoutSpy.mockClear()
    await Exec.run(
      [
        '--config',
        config,
        '--state-dir',
        state,
        '--session',
        'ses_ffffffffffffffffffffffffffffffff',
        '--json',
        '--',
        ...printMarker('must-not-run'),
      ],
      { root: process.cwd() },
    )

    // A reference that resolves to nothing is a user-correctable argument
    // error, so the runner's documented exit mapping is 1, not the generic
    // infrastructure code 125; the remote command never runs either way.
    expect(process.exitCode ?? 0).toBe(1)
    expect(decodedStdout(output(stdoutSpy))).not.toContain('must-not-run')
    expect(output(stdoutSpy)).toContain('"outcome":"infrastructure_error"')
  })

  it('keeps a local --session selection working and checked', async () => {
    const seeded = await seedBoxWithHostedMapping(HOSTED_SESSION_ID, HOSTED_BOX_ID)

    stdoutSpy.mockClear()
    await Exec.run(
      [
        '--config',
        config,
        '--state-dir',
        state,
        '--session',
        seeded.sessionId,
        '--jsonl',
        '--',
        ...printMarker('local-ref-ok'),
      ],
      { root: process.cwd() },
    )

    expect(process.exitCode ?? 0).toBe(0)
    expect(decodedStdout(output(stdoutSpy))).toBe('local-ref-ok')
  })
})
