import { parse } from 'smol-toml'
import { describe, expect, it } from 'vitest'
import {
  codexDummyAuth,
  installRemoteAgent,
  perHostDummyKey,
  remoteAgentSessionName,
  removeRemoteAgents,
} from '../../src/agent-remote/box-setup.js'
import type { RemoteFiles } from '../../src/agent-remote/ssh.js'

class MemoryFiles implements RemoteFiles {
  readonly files = new Map<string, Buffer>()
  readonly modes = new Map<string, number>()

  async read(path: string): Promise<Buffer | null> {
    const contents = this.files.get(path)
    return contents === undefined ? null : Buffer.from(contents)
  }

  async write(path: string, contents: Uint8Array, mode: 0o600 | 0o700 = 0o600): Promise<void> {
    this.files.set(path, Buffer.from(contents))
    this.modes.set(path, mode)
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path)
    this.modes.delete(path)
  }
}

const bridge = Buffer.from('bridge-fixture')
const clientKey = `ocbox-local-${'a'.repeat(43)}`
const originalClaude = `${JSON.stringify(
  {
    model: 'user-model',
    env: { USER_VALUE: 'keep', ANTHROPIC_BASE_URL: 'https://original.invalid' },
  },
  null,
  2,
)}\n`
const originalCodex = `model_provider = "user-provider"\n\n[model_providers.ocbox]\ncustom = "keep"\nname = "user-name"\n\n[other]\nvalue = 42\n`
const originalAuth = '{"OPENAI_API_KEY":"host-placeholder","OTHER":"keep"}\n'

async function installedPair(): Promise<MemoryFiles> {
  const files = new MemoryFiles()
  files.files.set('.claude/settings.json', Buffer.from(originalClaude))
  files.files.set('.codex/config.toml', Buffer.from(originalCodex))
  files.files.set('.codex/auth.json', Buffer.from(originalAuth))
  for (const agent of ['claude', 'codex'] as const) {
    await installRemoteAgent({
      files,
      agent,
      destination: 'user@example.test',
      clientKey,
      bridge,
    })
  }
  return files
}

describe('remote box settings ownership', () => {
  it('uses distinct per-host dummy keys and writes only the requested settings contracts', async () => {
    expect(perHostDummyKey(clientKey, 'one.test')).not.toBe(perHostDummyKey(clientKey, 'two.test'))
    expect(remoteAgentSessionName('claude', 'one.test')).not.toBe(
      remoteAgentSessionName('claude', 'two.test'),
    )
    const files = await installedPair()
    const claude = JSON.parse(files.files.get('.claude/settings.json')?.toString() ?? '{}') as {
      model: string
      env: Record<string, string>
    }
    expect(claude.model).toBe('user-model')
    expect(claude.env).toMatchObject({
      USER_VALUE: 'keep',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317',
    })
    expect(claude.env['ANTHROPIC_AUTH_TOKEN']).toBe(perHostDummyKey(clientKey, 'user@example.test'))
    expect(claude.env['ANTHROPIC_AUTH_TOKEN']).not.toBe(clientKey)
    const auth = JSON.parse(files.files.get('.codex/auth.json')?.toString() ?? '{}') as unknown
    expect(auth).toStrictEqual({
      OPENAI_API_KEY: perHostDummyKey(clientKey, 'user@example.test'),
    })
    expect(files.files.get('.codex/config.toml')?.toString()).toContain(
      'base_url = "http://127.0.0.1:8317/v1"',
    )
    expect(files.files.get('.codex/config.toml')?.toString()).toContain('wire_api = "responses"')
    expect(files.files.get('.codex/config.toml')?.toString()).toContain(
      'requires_openai_auth = true',
    )
    expect(files.files.get('.ocbox/bin/ocbox-bridge.js')).toEqual(bridge)
    expect(files.modes.get('.ocbox/bin/ocbox-bridge.js')).toBe(0o700)
    expect(files.files.get('.claude/credentials.json')).toBeUndefined()
    expect(files.files.get('.claude.json')).toBeUndefined()
  })

  it('restores unchanged dummy auth to the original and retains baselines across reinstalls', async () => {
    const files = await installedPair()
    for (const agent of ['claude', 'codex'] as const) {
      await installRemoteAgent({
        files,
        agent,
        destination: 'user@example.test',
        clientKey,
        bridge,
      })
    }
    await expect(removeRemoteAgents(files, ['claude', 'codex'])).resolves.toEqual([
      'claude',
      'codex',
    ])
    expect(files.files.get('.claude/settings.json')?.toString()).toBe(originalClaude)
    expect(files.files.get('.codex/config.toml')?.toString()).toBe(originalCodex)
    expect(files.files.get('.codex/auth.json')?.toString()).toBe(originalAuth)
    expect(files.files.has('.ocbox/agent-remote/manifest.json')).toBe(false)
    expect(files.files.has('.ocbox/bin/ocbox-bridge.js')).toBe(false)
  })

  it('preserves an unrelated Claude field across reinstall and unchanged removal', async () => {
    const files = new MemoryFiles()
    const path = '.claude/settings.json'
    files.files.set(path, Buffer.from(originalClaude))
    const reinstall = (): Promise<void> =>
      installRemoteAgent({
        files,
        agent: 'claude',
        destination: 'user@example.test',
        clientKey,
        bridge,
      })
    await reinstall()
    const edited = JSON.parse(files.files.get(path)?.toString() ?? '{}') as Record<string, unknown>
    edited['custom'] = true
    files.files.set(path, Buffer.from(`${JSON.stringify(edited, null, 2)}\n`))
    await reinstall()
    await removeRemoteAgents(files, ['claude'])

    const restored = JSON.parse(files.files.get(path)?.toString() ?? '{}') as Record<
      string,
      unknown
    >
    expect(restored).toMatchObject({
      custom: true,
      model: 'user-model',
      env: { USER_VALUE: 'keep', ANTHROPIC_BASE_URL: 'https://original.invalid' },
    })
    expect(restored['env']).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN')
  })

  it('preserves an unrelated Codex field across reinstall and unchanged removal', async () => {
    const files = new MemoryFiles()
    const path = '.codex/config.toml'
    files.files.set(path, Buffer.from(originalCodex))
    const reinstall = (): Promise<void> =>
      installRemoteAgent({
        files,
        agent: 'codex',
        destination: 'user@example.test',
        clientKey,
        bridge,
      })
    await reinstall()
    files.files.set(path, Buffer.from(`custom = true\n${files.files.get(path)?.toString() ?? ''}`))
    await reinstall()
    await removeRemoteAgents(files, ['codex'])

    const restored = parse(files.files.get(path)?.toString() ?? '') as Record<string, unknown>
    expect(restored).toMatchObject({
      custom: true,
      model_provider: 'user-provider',
      model_providers: { ocbox: { custom: 'keep', name: 'user-name' } },
      other: { value: 42 },
    })
    expect(restored).not.toHaveProperty('model_providers.ocbox.base_url')
    expect(restored).not.toHaveProperty('model_providers.ocbox.wire_api')
    expect(restored).not.toHaveProperty('model_providers.ocbox.requires_openai_auth')
  })

  it('preserves unrelated edits made while installed', async () => {
    const files = await installedPair()
    const claudePath = '.claude/settings.json'
    const currentClaude = JSON.parse(files.files.get(claudePath)?.toString() ?? '{}') as Record<
      string,
      unknown
    >
    currentClaude['after_install'] = { nested: true }
    files.files.set(claudePath, Buffer.from(`${JSON.stringify(currentClaude)}\n`))
    const codexPath = '.codex/config.toml'
    files.files.set(
      codexPath,
      Buffer.from(`after_install = "yes"\n${files.files.get(codexPath)?.toString() ?? ''}`),
    )

    await removeRemoteAgents(files, ['claude', 'codex'])

    const restoredClaude = JSON.parse(files.files.get(claudePath)?.toString() ?? '{}') as Record<
      string,
      unknown
    >
    expect(restoredClaude).toMatchObject({
      model: 'user-model',
      after_install: { nested: true },
      env: { USER_VALUE: 'keep', ANTHROPIC_BASE_URL: 'https://original.invalid' },
    })
    expect(restoredClaude['env']).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN')
    const restoredCodex = files.files.get(codexPath)?.toString() ?? ''
    expect(restoredCodex).toContain('after_install = "yes"')
    expect(restoredCodex).toContain('model_provider = "user-provider"')
    expect(restoredCodex).toContain('custom = "keep"')
    expect(restoredCodex).toContain('name = "user-name"')
    expect(restoredCodex).toContain('[other]')
    expect(restoredCodex).not.toContain('base_url = "http://127.0.0.1:8317/v1"')
    expect(restoredCodex).not.toContain('requires_openai_auth')
  })

  for (const invalid of ['current settings', 'baseline backup', 'ownership manifest'] as const) {
    it(`reinstall rejects invalid ${invalid} before any write`, async () => {
      const files = await installedPair()
      if (invalid === 'current settings') {
        files.files.set('.claude/settings.json', Buffer.from('invalid-json'))
      } else if (invalid === 'baseline backup') {
        files.files.set(
          '.ocbox/agent-remote/backups/claude-settings.json',
          Buffer.from('invalid-json'),
        )
      } else {
        const path = '.ocbox/agent-remote/manifest.json'
        const manifest = JSON.parse(files.files.get(path)?.toString() ?? '{}') as {
          agents: { claude: { settingsInstalled: string } }
        }
        manifest.agents.claude.settingsInstalled = 'invalid-json'
        files.files.set(path, Buffer.from(JSON.stringify(manifest)))
      }
      const before = new Map(files.files)
      await expect(
        installRemoteAgent({
          files,
          agent: 'claude',
          destination: 'user@example.test',
          clientKey,
          bridge,
        }),
      ).rejects.toThrow()
      expect(files.files).toEqual(before)
    })
  }

  for (const agent of ['claude', 'codex'] as const) {
    const settingsPath = agent === 'claude' ? '.claude/settings.json' : '.codex/config.toml'
    const backupPath =
      agent === 'claude'
        ? '.ocbox/agent-remote/backups/claude-settings.json'
        : '.ocbox/agent-remote/backups/codex-config.toml'
    const snapshotField = agent === 'claude' ? 'settingsInstalled' : 'configInstalled'
    for (const corruption of ['backup', 'current equals backup', 'installed snapshot'] as const) {
      it(`removal validates ${corruption} before any write for ${agent}`, async () => {
        const files = await installedPair()
        const invalid = Buffer.from('value = [broken')
        if (corruption === 'installed snapshot') {
          const path = '.ocbox/agent-remote/manifest.json'
          const manifest = JSON.parse(files.files.get(path)?.toString() ?? '{}') as {
            agents: Record<string, Record<string, string>>
          }
          const record = manifest.agents[agent]
          if (record === undefined) throw new Error('Missing test manifest record')
          record[snapshotField] = invalid.toString()
          files.files.set(path, Buffer.from(JSON.stringify(manifest)))
        } else {
          files.files.set(backupPath, invalid)
          if (corruption === 'current equals backup') files.files.set(settingsPath, invalid)
        }
        const before = new Map(files.files)
        await expect(removeRemoteAgents(files, ['claude', 'codex'])).rejects.toThrow()
        expect(files.files).toEqual(before)
      })
    }

    it(`removal rejects an invalid backup with absent current before any write for ${agent}`, async () => {
      const files = await installedPair()
      files.files.set(backupPath, Buffer.from('value = [broken'))
      files.files.delete(settingsPath)
      const before = new Map(files.files)
      await expect(removeRemoteAgents(files, ['claude', 'codex'])).rejects.toThrow()
      expect(files.files).toEqual(before)
    })

    it(`removal validates all agents before writing when ${agent} has an invalid backup`, async () => {
      const files = await installedPair()
      files.files.set(backupPath, Buffer.from('value = [broken'))
      const before = new Map(files.files)
      await expect(removeRemoteAgents(files, ['claude', 'codex'])).rejects.toThrow()
      expect(files.files).toEqual(before)
    })
  }

  for (const authState of ['unchanged dummy', 'current equals original'] as const) {
    it(`removal rejects invalid original auth with ${authState} before any write`, async () => {
      const files = await installedPair()
      const invalid = Buffer.from('value = [broken')
      files.files.set('.ocbox/agent-remote/backups/codex-auth.json', invalid)
      if (authState === 'current equals original') files.files.set('.codex/auth.json', invalid)
      const before = new Map(files.files)
      await expect(removeRemoteAgents(files, ['claude', 'codex'])).rejects.toThrow()
      expect(files.files).toEqual(before)
    })
  }

  it('refuses fresh install over invalid Codex auth before creating any state', async () => {
    const files = new MemoryFiles()
    files.files.set('.codex/config.toml', Buffer.from(originalCodex))
    files.files.set('.codex/auth.json', Buffer.from('invalid-json'))
    const before = new Map(files.files)
    await expect(
      installRemoteAgent({
        files,
        agent: 'codex',
        destination: 'user@example.test',
        clientKey,
        bridge,
      }),
    ).rejects.toThrow(/current Codex auth\.json/)
    expect(files.files).toEqual(before)
  })

  it('refuses reinstall with an invalid Codex auth backup before any write', async () => {
    const files = await installedPair()
    files.files.set('.ocbox/agent-remote/backups/codex-auth.json', Buffer.from('invalid-json'))
    const before = new Map(files.files)
    await expect(
      installRemoteAgent({
        files,
        agent: 'codex',
        destination: 'user@example.test',
        clientKey,
        bridge,
      }),
    ).rejects.toThrow(/original Codex auth\.json/)
    expect(files.files).toEqual(before)
  })

  it('refuses to overwrite a separately changed Codex auth file before any restoration', async () => {
    const files = await installedPair()
    const beforeClaude = files.files.get('.claude/settings.json')
    const beforeCodex = files.files.get('.codex/config.toml')
    files.files.set('.codex/auth.json', Buffer.from('{"OPENAI_API_KEY":"new-user-value"}\n'))
    await expect(removeRemoteAgents(files, ['claude', 'codex'])).rejects.toThrow(
      /auth\.json changed/,
    )
    expect(files.files.get('.claude/settings.json')).toEqual(beforeClaude)
    expect(files.files.get('.codex/config.toml')).toEqual(beforeCodex)
  })

  it('refuses reinstall over separately changed Codex auth before writing any file', async () => {
    const files = await installedPair()
    files.files.set('.codex/auth.json', Buffer.from('{"OPENAI_API_KEY":"new-user-value"}\n'))
    const before = new Map(files.files)
    await expect(
      installRemoteAgent({
        files,
        agent: 'codex',
        destination: 'user@example.test',
        clientKey,
        bridge,
      }),
    ).rejects.toThrow(/auth\.json changed/)
    expect(files.files).toEqual(before)
  })

  it('restores unrelated settings while preserving Codex auth deletion', async () => {
    const files = await installedPair()
    files.files.delete('.claude/settings.json')
    files.files.delete('.codex/config.toml')
    files.files.delete('.codex/auth.json')
    await removeRemoteAgents(files, ['claude', 'codex'])
    expect(files.files.get('.claude/settings.json')?.toString()).toBe(originalClaude)
    expect(files.files.get('.codex/config.toml')?.toString()).toBe(originalCodex)
    expect(files.files.has('.codex/auth.json')).toBe(false)
  })

  it('preserves auth deletion when no original auth existed', async () => {
    const files = new MemoryFiles()
    await installRemoteAgent({
      files,
      agent: 'codex',
      destination: 'user@example.test',
      clientKey,
      bridge,
    })
    files.files.delete('.codex/auth.json')
    await removeRemoteAgents(files, ['codex'])
    expect(files.files.has('.codex/auth.json')).toBe(false)
    expect(files.files.has('.codex/config.toml')).toBe(false)
  })

  it('deletes files that did not exist before installation', async () => {
    const files = new MemoryFiles()
    await installRemoteAgent({
      files,
      agent: 'codex',
      destination: 'user@example.test',
      clientKey,
      bridge,
    })
    expect(files.files.get('.codex/auth.json')?.toString()).toBe(
      codexDummyAuth(perHostDummyKey(clientKey, 'user@example.test')),
    )
    await removeRemoteAgents(files, ['codex'])
    expect(files.files.has('.codex/config.toml')).toBe(false)
    expect(files.files.has('.codex/auth.json')).toBe(false)
  })
})
