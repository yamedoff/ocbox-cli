import { chmod, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  renderAgentProxyConfig,
  resolveAgentProxyPaths,
  writeAgentProxyConfig,
} from '../../src/agent-proxy/config.js'
import { AgentProxyClientKeyStore } from '../../src/agent-proxy/keys.js'

const roots: string[] = []
const fixtureKey = `ocbox-local-${'a'.repeat(43)}`

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })))
})

async function temporaryState(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ocbox-agent-config-'))
  roots.push(root)
  return root
}

describe('CLIProxy config', () => {
  it('renders loopback-only, no-retry, no-cloak, single-key settings', () => {
    const paths = resolveAgentProxyPaths(join(tmpdir(), 'ocbox-config-render'))
    const text = renderAgentProxyConfig({
      authDirectory: paths.authDirectory,
      clientKey: fixtureKey,
      port: 43117,
    })

    expect(text).toContain('host: "127.0.0.1"')
    expect(text).toContain('port: 43117')
    expect(text).toContain('request-retry: 0')
    expect(text).toContain('disable-claude-cloak-mode: true')
    expect(text).toContain('disable-codex-cloaking: true')
    expect(text).toContain(`    - ${JSON.stringify(fixtureKey)}`)
    expect(text.match(/^ {4}- "ocbox-local-/gm)).toHaveLength(1)
    expect(text).toContain('allow-remote: false')
    expect(text).toContain('logging-to-file: false')
    expect(text).toContain('request-log: false')
  })

  it.skipIf(process.platform === 'win32')(
    'writes key-bearing config and auth directories with owner-only modes',
    async () => {
      const stateDirectory = await temporaryState()
      const paths = resolveAgentProxyPaths(stateDirectory)
      await writeAgentProxyConfig(paths, { clientKey: fixtureKey, port: 43117 })

      expect((await stat(paths.configFile)).mode & 0o777).toBe(0o600)
      expect((await stat(paths.rootDirectory)).mode & 0o777).toBe(0o700)
      expect((await stat(paths.authDirectory)).mode & 0o777).toBe(0o700)
      expect(await readFile(paths.configFile, 'utf8')).toBe(
        renderAgentProxyConfig({
          authDirectory: paths.authDirectory,
          clientKey: fixtureKey,
          port: 43117,
        }),
      )
    },
  )

  it('requires Windows ACL verification before installing key-bearing config', async () => {
    const stateDirectory = await temporaryState()
    const paths = resolveAgentProxyPaths(stateDirectory)
    const windowsAcl = { protectAndVerify: vi.fn(async () => true) }
    await writeAgentProxyConfig(
      paths,
      { clientKey: fixtureKey, port: 43117 },
      { platform: 'win32', windowsAcl },
    )
    expect(windowsAcl.protectAndVerify).toHaveBeenCalledWith(paths.configFile, 'file')
    expect(windowsAcl.protectAndVerify).toHaveBeenCalledWith(paths.rootDirectory, 'directory')
    expect(windowsAcl.protectAndVerify).toHaveBeenCalledWith(paths.authDirectory, 'directory')
  })
})

describe('ocbox client-key storage', () => {
  it('creates one stable key across concurrent callers', async () => {
    const stateDirectory = await temporaryState()
    const paths = resolveAgentProxyPaths(stateDirectory)
    const createKey = vi.fn(() => fixtureKey)
    const stores = Array.from(
      { length: 8 },
      () => new AgentProxyClientKeyStore(paths, { createKey }),
    )

    const values = await Promise.all(stores.map((store) => store.getOrCreate()))
    expect(values).toEqual(Array.from({ length: 8 }, () => fixtureKey))
    expect(createKey).toHaveBeenCalledOnce()
    expect(await stores[0]?.read()).toBe(fixtureKey)
  })

  it.skipIf(process.platform === 'win32')(
    'protects the stored key file and rechecks its parent on reads',
    async () => {
      const stateDirectory = await temporaryState()
      const paths = resolveAgentProxyPaths(stateDirectory)
      const store = new AgentProxyClientKeyStore(paths, { createKey: () => fixtureKey })
      await store.getOrCreate()
      expect((await stat(join(paths.credentialsDirectory, 'client-key.json'))).mode & 0o777).toBe(
        0o600,
      )
      expect((await stat(paths.credentialsDirectory)).mode & 0o777).toBe(0o700)
      await chmod(paths.credentialsDirectory, 0o755)
      expect(await store.read()).toBe(fixtureKey)
      expect((await stat(paths.credentialsDirectory)).mode & 0o777).toBe(0o700)
    },
  )

  it('fails closed when Windows ACL verification fails, without exposing a key', async () => {
    const stateDirectory = await temporaryState()
    const paths = resolveAgentProxyPaths(stateDirectory)
    const windowsAcl = { protectAndVerify: vi.fn(async () => false) }
    const store = new AgentProxyClientKeyStore(paths, {
      platform: 'win32',
      windowsAcl,
      createKey: () => fixtureKey,
    })

    await expect(store.getOrCreate()).rejects.toThrow(/permissions could not be protected/i)
    expect(windowsAcl.protectAndVerify).toHaveBeenCalled()
  })
})
