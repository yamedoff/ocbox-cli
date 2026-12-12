import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveAgentProxyPaths } from '../../src/agent-proxy/config.js'
import AgentConnect, { parseAgentName } from '../../src/commands/agent/connect.js'
import AgentStatus from '../../src/commands/agent/status.js'

const roots: string[] = []
const originalExitCode = process.exitCode
let stdoutSpy: ReturnType<typeof vi.spyOn>
let stderrSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
})

afterEach(async () => {
  stdoutSpy.mockRestore()
  stderrSpy.mockRestore()
  process.exitCode = originalExitCode
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })))
})

async function temporaryState(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ocbox-agent-command-'))
  roots.push(root)
  return root
}

function stdoutText(): string {
  return stdoutSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
}

describe('agent sign-in commands', () => {
  it('accepts only claude and codex and exposes the no-browser flag', () => {
    expect(parseAgentName('claude')).toBe('claude')
    expect(parseAgentName('codex')).toBe('codex')
    expect(() => parseAgentName('claude-code')).toThrow(/claude.*codex/)
    expect(AgentConnect.flags).toHaveProperty('no-browser')
  })

  it('reports claude:not-signed-in and codex:not-signed-in before any install or login', async () => {
    const stateDirectory = await temporaryState()
    await AgentStatus.run(['--json', '--state-dir', stateDirectory], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    const envelope = JSON.parse(stdoutText()) as {
      kind: string
      name: string
      data: {
        claude: string
        codex: string
        proxy: { installed: boolean; running: boolean; endpoint: string | null }
      }
    }
    expect(envelope).toMatchObject({
      kind: 'result',
      name: 'agent.status',
      data: {
        claude: 'not-signed-in',
        codex: 'not-signed-in',
        proxy: { installed: false, running: false, endpoint: null },
      },
    })
  })

  it('reports presence without emitting auth contents, auth filenames, or client keys', async () => {
    const stateDirectory = await temporaryState()
    const paths = resolveAgentProxyPaths(stateDirectory)
    await mkdir(paths.authDirectory, { recursive: true })
    await mkdir(paths.credentialsDirectory, { recursive: true })
    await writeFile(
      join(paths.authDirectory, 'claude-private-account-name.json'),
      '{"access_token":"fixture-auth-token-must-not-leak"}',
    )
    await writeFile(join(paths.credentialsDirectory, 'client-key.json'), fixtureSecretDocument())

    await AgentStatus.run(['--state-dir', stateDirectory], { root: process.cwd() })

    expect(stdoutText()).toContain('claude: signed-in')
    expect(stdoutText()).toContain('codex: not-signed-in')
    expect(stdoutText()).not.toContain('fixture-auth-token-must-not-leak')
    expect(stdoutText()).not.toContain('claude-private-account-name.json')
    expect(stdoutText()).not.toContain('ocbox-local-fixture')
  })
})

function fixtureSecretDocument(): string {
  return '{"clientKey":"ocbox-local-fixture-must-not-leak"}'
}
