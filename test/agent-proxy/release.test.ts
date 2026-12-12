import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveAgentProxyPaths } from '../../src/agent-proxy/config.js'
import {
  AGENT_PROXY_RELEASE,
  AgentProxyChecksumError,
  agentProxyInstallation,
  ensureAgentProxyInstalled,
  pinnedAgentProxyAsset,
} from '../../src/agent-proxy/release.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })))
})

async function temporaryState(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ocbox-agent-release-'))
  roots.push(root)
  return root
}

describe('pinned CLIProxy release', () => {
  it('pins the version and one official archive name/checksum for every supported host', () => {
    const cases = [
      ['darwin', 'arm64', 'CLIProxyAPI_8.1.23_darwin_aarch64.tar.gz'],
      ['darwin', 'x64', 'CLIProxyAPI_8.1.23_darwin_amd64.tar.gz'],
      ['linux', 'arm64', 'CLIProxyAPI_8.1.23_linux_aarch64.tar.gz'],
      ['linux', 'x64', 'CLIProxyAPI_8.1.23_linux_amd64.tar.gz'],
      ['win32', 'arm64', 'CLIProxyAPI_8.1.23_windows_aarch64.zip'],
      ['win32', 'x64', 'CLIProxyAPI_8.1.23_windows_amd64.zip'],
    ] as const
    expect(AGENT_PROXY_RELEASE.version).toBe('8.1.23')
    expect(Object.keys(AGENT_PROXY_RELEASE.assets)).toHaveLength(cases.length)
    for (const [platform, architecture, name] of cases) {
      const asset = pinnedAgentProxyAsset(platform, architecture)
      expect(asset.name).toBe(name)
      expect(asset.sha256).toMatch(/^[a-f0-9]{64}$/)
      expect(asset.url).toBe(
        `https://github.com/router-for-me/CLIProxyAPI/releases/download/v8.1.23/${name}`,
      )
    }
  })

  it('refuses unsupported hosts before any network request', () => {
    expect(() => pinnedAgentProxyAsset('freebsd', 'x64')).toThrow(/does not support/)
    expect(() => pinnedAgentProxyAsset('linux', 'arm')).toThrow(/does not support/)
  })

  it('refuses a downloaded archive whose bytes do not match the pinned checksum', async () => {
    const stateDirectory = await temporaryState()
    const extractor = vi.fn(async () => undefined)
    const fetcher = vi.fn(async () => new Response(new Uint8Array([0, 1, 2, 3]), { status: 200 }))

    await expect(
      ensureAgentProxyInstalled({
        stateDirectory,
        platform: 'linux',
        architecture: 'x64',
        fetch: fetcher as typeof fetch,
        extract: extractor,
      }),
    ).rejects.toBeInstanceOf(AgentProxyChecksumError)
    expect(extractor).not.toHaveBeenCalled()
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('reuses an intact install but refuses an installed binary with one flipped byte', async () => {
    const stateDirectory = await temporaryState()
    const paths = resolveAgentProxyPaths(stateDirectory)
    const installation = agentProxyInstallation(paths, pinnedAgentProxyAsset('linux', 'x64'))
    await mkdir(installation.releaseDirectory, { recursive: true })
    const original = new TextEncoder().encode('not-a-real-provider-binary')
    await writeFile(installation.binaryPath, original)
    const binarySha256 = createHash('sha256').update(original).digest('hex')
    await writeFile(
      join(installation.releaseDirectory, 'integrity.json'),
      `${JSON.stringify({ archiveSha256: installation.asset.sha256, binarySha256 })}\n`,
    )
    const fetcher = vi.fn()

    const first = await ensureAgentProxyInstalled({
      paths,
      platform: 'linux',
      architecture: 'x64',
      fetch: fetcher as typeof fetch,
    })
    expect(first.binaryPath).toBe(installation.binaryPath)
    expect(fetcher).not.toHaveBeenCalled()

    await appendFile(installation.binaryPath, new Uint8Array([1]))
    await expect(
      ensureAgentProxyInstalled({
        paths,
        platform: 'linux',
        architecture: 'x64',
        fetch: fetcher as typeof fetch,
      }),
    ).rejects.toThrow(/checksum mismatch/i)
    // The bad executable remains quarantined rather than becoming runnable.
    expect((await readFile(installation.binaryPath)).byteLength).toBe(original.byteLength + 1)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('documents exactly the supported release matrix', async () => {
    const document = await readFile(new URL('../../docs/agent-proxy.md', import.meta.url), 'utf8')
    for (const key of Object.keys(AGENT_PROXY_RELEASE.assets)) {
      const [platform, architecture] = key.split('/') as [NodeJS.Platform, string]
      expect(document).toContain(pinnedAgentProxyAsset(platform, architecture).name)
    }
    expect(document).toContain('FreeBSD')
    expect(document).toContain('musl')
  })
})
