import { spawn, type SpawnOptions } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveAgentProxyPaths, type AgentProxyPaths } from '../../src/agent-proxy/config.js'
import {
  agentSignInStatus,
  AgentProxyProcess,
  snapshotAgentCredentials,
  vendorAuthorizationUrl,
} from '../../src/agent-proxy/process.js'

const roots: string[] = []
const managed: AgentProxyProcess[] = []
const fixtureKey = `ocbox-local-${'c'.repeat(43)}`

const FIXTURE_SCRIPT = `
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
const config = readFileSync(args[args.indexOf('--config') + 1], 'utf8')
const match = config.match(/^  auth-dir: (".+")$/m)
if (match === null) throw new Error('fixture auth-dir missing')
const authDirectory = JSON.parse(match[1])
if (args.includes('--codex-login')) {
  console.log('Codex authentication failed: fixture-token-must-not-leak')
  process.exit(0)
}
if (args.includes('--claude-login')) {
  mkdirSync(authDirectory, { recursive: true })
  const query = new URLSearchParams({
    client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
    code: 'true',
    code_challenge: '${'b'.repeat(43)}',
    code_challenge_method: 'S256',
    redirect_uri: 'http://localhost:54545/callback',
    response_type: 'code',
    scope: 'user:profile user:inference',
    state: '${'a'.repeat(32)}',
  })
  process.stdout.write('Paste the Claude callback URL (or press Enter to keep waiting): ')
  console.log('https://claude.ai/oauth/authorize?' + query)
  console.log('Authentication saved to /host/path/must-not-leak.json')
  console.error('access_token=fixture-token-must-not-leak')
  writeFileSync(join(authDirectory, 'claude-fixture-account.json'), '{"access_token":"fixture-token"}')
  process.exit(0)
}
setInterval(() => {}, 60_000)
`

afterEach(async () => {
  for (const proxy of managed.splice(0)) {
    await proxy.stop().catch(() => undefined)
  }
  await Promise.all(
    roots.splice(0).map((root) =>
      rm(root, {
        force: true,
        recursive: true,
        // Windows can release a terminated child's working-directory handle
        // just after process.kill(pid, 0) stops finding the process.
        maxRetries: process.platform === 'win32' ? 10 : 0,
        retryDelay: 25,
      }),
    ),
  )
})

async function fixture(): Promise<{
  paths: AgentProxyPaths
  script: string
  spawnProcess: typeof spawn
  daemonStarts: () => number
}> {
  const root = await mkdtemp(join(tmpdir(), 'ocbox-agent-process-'))
  roots.push(root)
  const script = join(root, 'fixture.mjs')
  await writeFile(script, FIXTURE_SCRIPT)
  let starts = 0
  const spawnProcess = ((_command: string, args: readonly string[], options: SpawnOptions) => {
    if (!args.includes('--claude-login') && !args.includes('--codex-login')) starts += 1
    return spawn(process.execPath, [script, ...args], options)
  }) as typeof spawn
  return {
    paths: resolveAgentProxyPaths(join(root, 'state')),
    script,
    spawnProcess,
    daemonStarts: () => starts,
  }
}

function healthyFetch(): typeof fetch {
  return vi.fn(
    async () =>
      new Response(JSON.stringify({ status: 'ok' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  ) as typeof fetch
}

function authorizationUrl(agent: 'claude' | 'codex'): string {
  const claude = agent === 'claude'
  const query = new URLSearchParams({
    client_id: claude ? '9d1c250a-e61b-44d9-88ed-5944d1962f5e' : 'app_EMoamEEZ73f0CkXaXp7hrann',
    code_challenge: 'd'.repeat(43),
    code_challenge_method: 'S256',
    redirect_uri: claude
      ? 'http://localhost:54545/callback'
      : 'http://localhost:1455/auth/callback',
    response_type: 'code',
    scope: 'user:profile user:inference',
    state: 'e'.repeat(32),
  })
  if (claude) query.set('code', 'true')
  return `https://${claude ? 'claude.ai' : 'auth.openai.com'}/oauth/authorize?${query}`
}

describe('vendor URL and login metadata boundaries', () => {
  it.each(['claude', 'codex'] as const)('accepts only the %s authorization request', (agent) => {
    const valid = authorizationUrl(agent)
    expect(vendorAuthorizationUrl(agent, valid)).toBe(valid)
    expect(vendorAuthorizationUrl(agent, `${valid}&access_token=must-not-leak`)).toBeNull()
    expect(vendorAuthorizationUrl(agent, `${valid}&code=duplicate-secret`)).toBeNull()
    expect(vendorAuthorizationUrl(agent, `${valid}&state=duplicate-secret`)).toBeNull()
    expect(vendorAuthorizationUrl(agent, `${valid}&code_challenge=duplicate-secret`)).toBeNull()
    expect(vendorAuthorizationUrl(agent, valid.replace('localhost', '0.0.0.0'))).toBeNull()
    expect(vendorAuthorizationUrl(agent, valid.replace('https://', 'http://'))).toBeNull()
    expect(vendorAuthorizationUrl(agent, valid.replace('https://', 'http://'))).toBeNull()
  })

  it('uses filenames and metadata, never needs to parse auth contents', async () => {
    const { paths } = await fixture()
    await mkdir(paths.authDirectory, { recursive: true })
    expect(await agentSignInStatus(paths, 'claude')).toBe('not-signed-in')
    await writeFile(join(paths.authDirectory, 'claude-fixture.json'), 'not even JSON')
    await writeFile(join(paths.authDirectory, 'codex-fixture.json'), 'also not JSON')
    await writeFile(join(paths.authDirectory, 'claude-ignored.txt'), 'ignored')
    expect(await agentSignInStatus(paths, 'claude')).toBe('signed-in')
    expect((await snapshotAgentCredentials(paths, 'codex')).size).toBe(1)
  })
})

describe('managed process', () => {
  it('starts one instance under concurrent calls and stops only that managed child', async () => {
    const { paths, script, spawnProcess, daemonStarts } = await fixture()
    const proxy = new AgentProxyProcess(paths, {
      executablePath: script,
      spawnProcess,
      fetch: healthyFetch(),
      reservePort: async () => 43_117,
      pollIntervalMs: 5,
    })
    managed.push(proxy)
    const input = {
      binaryPath: script,
      clientKey: fixtureKey,
      releaseVersion: '8.1.23',
    } as const

    const [first, second] = await Promise.all([proxy.start(input), proxy.start(input)])
    expect(first).toEqual(second)
    expect(first).toMatchObject({
      installed: true,
      running: true,
      endpoint: 'http://127.0.0.1:43117',
      releaseVersion: '8.1.23',
    })
    expect(daemonStarts()).toBe(1)
    expect(await proxy.status()).toEqual(first)
    const config = await readFile(paths.configFile, 'utf8')
    expect(config).toContain('host: "127.0.0.1"')
    expect(config).toContain('port: 43117')

    const upgraded = await proxy.start({ ...input, releaseVersion: '8.1.24' })
    expect(upgraded.releaseVersion).toBe('8.1.24')
    expect(daemonStarts()).toBe(2)
    const newKey = `ocbox-local-${'d'.repeat(43)}`
    const rekeyed = await proxy.start({
      binaryPath: input.binaryPath,
      releaseVersion: '8.1.24',
      clientKey: newKey,
    })
    expect(rekeyed.releaseVersion).toBe('8.1.24')
    expect(rekeyed.running).toBe(true)
    expect(daemonStarts()).toBe(3)
    expect(await readFile(paths.configFile, 'utf8')).toContain(newKey)

    expect(await proxy.stop()).toBe(true)
    expect(await proxy.status()).toMatchObject({ running: false, endpoint: null })
  })

  it('retries a transiently unavailable identity probe after health succeeds', async () => {
    const { paths, script, spawnProcess, daemonStarts } = await fixture()
    let identityReads = 0
    const proxy = new AgentProxyProcess(paths, {
      executablePath: script,
      spawnProcess,
      fetch: healthyFetch(),
      reservePort: async () => 43_117,
      pollIntervalMs: 5,
      readProcessIdentity: async (pid) => {
        identityReads += 1
        return identityReads === 2 ? null : `managed-${pid}`
      },
    })
    managed.push(proxy)

    await expect(
      proxy.start({ binaryPath: script, clientKey: fixtureKey, releaseVersion: '8.1.23' }),
    ).resolves.toMatchObject({ running: true })
    expect(identityReads).toBe(3)
    expect(daemonStarts()).toBe(1)
    expect(await proxy.stop()).toBe(true)
  })

  it('never signals a reused PID whose recorded process identity changed', async () => {
    const { paths, script } = await fixture()
    await mkdir(paths.rootDirectory, { recursive: true })
    await writeFile(
      paths.runtimeFile,
      JSON.stringify({
        schemaVersion: 1,
        pid: 42_424,
        port: 43_117,
        releaseVersion: '8.1.23',
        startedAt: new Date().toISOString(),
        binaryPath: script,
        processIdentity: 'original-process-start',
      }),
    )
    const killProcess = vi.fn()
    const proxy = new AgentProxyProcess(paths, {
      isProcessAlive: () => true,
      readProcessIdentity: async () => 'reused-unrelated-process',
      killProcess,
    })

    await expect(proxy.stop()).rejects.toThrow(/recorded identity no longer matches/)
    expect(killProcess).not.toHaveBeenCalled()
  })

  it('forwards only the vendor URL/static prompt and confirms stored login metadata', async () => {
    const { paths, script, spawnProcess } = await fixture()
    const proxy = new AgentProxyProcess(paths, {
      executablePath: script,
      spawnProcess,
      fetch: healthyFetch(),
      reservePort: async () => 43_118,
    })
    managed.push(proxy)
    await proxy.start({ binaryPath: script, clientKey: fixtureKey, releaseVersion: '8.1.23' })
    const urls: string[] = []
    const prompts: string[] = []

    expect(
      await proxy.login({
        agent: 'claude',
        binaryPath: script,
        noBrowser: true,
        onAuthorizationUrl: (url) => urls.push(url),
        onPrompt: (prompt) => prompts.push(prompt),
      }),
    ).toBe('signed-in')
    expect(urls).toHaveLength(1)
    expect(vendorAuthorizationUrl('claude', urls[0] ?? '')).toBe(urls[0])
    expect(urls[0]).toContain('code_challenge=')
    expect(prompts).toEqual(['Paste the Claude callback URL (or press Enter to keep waiting): '])
    expect([...urls, ...prompts].join('\n')).not.toContain('fixture-token')
    expect([...urls, ...prompts].join('\n')).not.toContain('Authentication saved')
    expect(await agentSignInStatus(paths, 'claude')).toBe('signed-in')
  })

  it('does not accept a zero-exit vendor error when no login was stored', async () => {
    const { paths, script, spawnProcess } = await fixture()
    const proxy = new AgentProxyProcess(paths, {
      executablePath: script,
      spawnProcess,
      fetch: healthyFetch(),
      reservePort: async () => 43_119,
    })
    managed.push(proxy)
    await proxy.start({ binaryPath: script, clientKey: fixtureKey, releaseVersion: '8.1.23' })

    await expect(
      proxy.login({ agent: 'codex', binaryPath: script, noBrowser: true }),
    ).rejects.toThrow(/did not store a new Codex sign-in/)
    expect(await agentSignInStatus(paths, 'codex')).toBe('not-signed-in')
  })
})
