import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newRequestId } from '../../src/auth/errors.js'
import { CliOAuthClient } from '../../src/auth/oauth-client.js'
import { DEFAULT_PROJECT_CONFIG } from '../../src/cli/runtime.js'
import AuthLogout from '../../src/commands/auth/logout.js'
import Providers from '../../src/commands/providers.js'
import Sizes from '../../src/commands/sizes.js'
import { ProjectIdSchema, SessionIdSchema } from '../../src/domain/ids.js'
import { OcboxError } from '../../src/errors/index.js'
import type { CasFastTransport, CasTransport } from '../../src/sync/cas-contract.js'
import { runCasPush } from '../../src/sync/cas-push.js'
import type { SyncContext } from '../../src/sync/service.js'
import {
  API_META_MAX_AGE_MILLISECONDS,
  API_META_TIMEOUT_MILLISECONDS,
  apiUrlFromArgv,
  assertCliVersionSupported,
  checkCliVersionGate,
  checkCliVersionGateCached,
  gateNotice,
  installedVersion,
  isCliOutdatedError,
  noteInstalledVersion,
  outdatedVersionMessage,
  parseApiMeta,
  resetVersionGate,
  VERSION_GATE_CACHE_MILLISECONDS,
} from '../../src/version/gate.js'
import { isInformationalInvocation, runStartupVersionGate } from '../../src/version/startup.js'
import {
  compareVersions,
  isVersionOlder,
  normalizeVersion,
  parseVersion,
} from '../../src/version/version.js'

const originalExitCode = process.exitCode
const originalEnvironment = { ...process.env }
const roots: string[] = []
let stdoutSpy: ReturnType<typeof vi.spyOn>
let stderrSpy: ReturnType<typeof vi.spyOn>

function output(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-request-id': 'request-1', ...headers },
  })
}

/** The served route's answer, exactly as `routes/auth.ts` writes it. */
function metaResponse(
  minCliVersion: string,
  headers: Record<string, string> = { 'cache-control': 'public, max-age=300' },
): Response {
  return jsonResponse({ minCliVersion }, 200, headers)
}

beforeEach(async () => {
  process.exitCode = 0
  resetVersionGate()
  const root = await mkdtemp(join(tmpdir(), 'ocbox-gate-'))
  roots.push(root)
  // Keep credential/logout tests away from the developer's real store and from
  // any other test file that shares this worker's environment.
  process.env['HOME'] = join(root, 'home')
  process.env['XDG_CONFIG_HOME'] = join(root, 'config')
  process.env['XDG_STATE_HOME'] = join(root, 'state-home')
  process.env['APPDATA'] = join(root, 'appdata')
  process.env['LOCALAPPDATA'] = join(root, 'localappdata')
  process.env['USERPROFILE'] = join(root, 'userprofile')
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
})

afterEach(async () => {
  stdoutSpy.mockRestore()
  stderrSpy.mockRestore()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  resetVersionGate()
  process.exitCode = originalExitCode
  for (const name of Object.keys(process.env)) {
    if (!(name in originalEnvironment)) delete process.env[name]
  }
  Object.assign(process.env, originalEnvironment)
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('version comparison', () => {
  it('compares only the numeric release core', () => {
    expect(parseVersion('v1.2.3')).toEqual({ major: 1, minor: 2, patch: 3 })
    expect(compareVersions('0.1.0', '0.2.0')).toBeLessThan(0)
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0)
    expect(compareVersions('1.0.1', '1.0.0')).toBeGreaterThan(0)
    expect(isVersionOlder('0.9.9', '1.0.0')).toBe(true)
    expect(parseVersion('not-a-version')).toBeUndefined()
  })

  it('strips only the lowercase v, exactly like the install scripts', () => {
    expect(normalizeVersion('v1.2.3')).toBe('1.2.3')
    expect(normalizeVersion('V1.2.3')).toBe('V1.2.3')
  })
})

describe('public meta contract', () => {
  it('reads the served answer: newer, older and equal minimums', async () => {
    const older = await checkCliVersionGate({
      apiUrl: 'https://api.example.test',
      currentVersion: '0.2.0',
      fetch: vi.fn(async () => metaResponse('0.1.0')),
    })
    expect(older).toMatchObject({ status: 'current', minimumVersion: '0.1.0' })

    resetVersionGate()
    const newer = await checkCliVersionGate({
      apiUrl: 'https://api.example.test',
      currentVersion: '0.1.0',
      fetch: vi.fn(async () => metaResponse('0.2.0')),
    })
    expect(newer).toMatchObject({ status: 'outdated', minimumVersion: '0.2.0' })
    expect(newer.message).toBe(
      'ocbox 0.1.0 is older than the minimum supported version 0.2.0; run: ocbox update',
    )

    resetVersionGate()
    const equal = await checkCliVersionGate({
      apiUrl: 'https://api.example.test',
      currentVersion: '0.2.0',
      fetch: vi.fn(async () => metaResponse('0.2.0')),
    })
    expect(equal).toMatchObject({ status: 'current', minimumVersion: '0.2.0' })
  })

  it('sends no credential: the route is public', async () => {
    const calls: RequestInit[] = []
    const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      calls.push(init ?? {})
      return metaResponse('0.2.0')
    })
    await checkCliVersionGate({
      apiUrl: 'https://api.example.test',
      currentVersion: '0.1.0',
      fetch,
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    const headers = new Headers(calls[0]?.headers)
    expect(headers.has('authorization')).toBe(false)
    expect(headers.get('accept')).toBe('application/json')
  })

  it('parses ApiMeta tolerantly and rejects a malformed body', () => {
    expect(parseApiMeta({ minCliVersion: '1.2.3' })).toBe('1.2.3')
    // Trimmed, but not rewritten: the comparison tolerates the `v` prefix.
    expect(parseApiMeta({ minCliVersion: ' v1.2.3 ', extra: 'ignored' })).toBe('v1.2.3')
    expect(parseApiMeta({ minCliVersion: 'not-a-version' })).toBeUndefined()
    expect(parseApiMeta({ minCliVersion: 42 })).toBeUndefined()
    expect(parseApiMeta({})).toBeUndefined()
    expect(parseApiMeta(null)).toBeUndefined()
    expect(parseApiMeta([])).toBeUndefined()
    expect(parseApiMeta('1.2.3')).toBeUndefined()
  })

  it('leaves the gate open on 401, 404 and a malformed body, without a verdict', async () => {
    for (const status of [401, 404]) {
      resetVersionGate()
      const result = await checkCliVersionGate({
        apiUrl: 'https://api.example.test',
        currentVersion: '0.1.0',
        fetch: vi.fn(async () => jsonResponse({ code: 'NOT_FOUND' }, status)),
      })
      expect(result.status).toBe('unknown')
      expect(result.refusedStatus).toBe(status)
      expect(() => assertCliVersionSupported()).not.toThrow()
    }
    for (const body of [{ minCliVersion: 'not-a-version' }, {}, [], null, 'text']) {
      resetVersionGate()
      const result = await checkCliVersionGate({
        apiUrl: 'https://api.example.test',
        currentVersion: '0.1.0',
        fetch: vi.fn(async () => jsonResponse(body)),
      })
      expect(result.status).toBe('unknown')
      expect(() => assertCliVersionSupported()).not.toThrow()
    }
    resetVersionGate()
    const notJson = await checkCliVersionGate({
      apiUrl: 'https://api.example.test',
      currentVersion: '0.1.0',
      fetch: vi.fn(
        async () =>
          new Response('<html>proxy</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
      ),
    })
    expect(notJson.status).toBe('unknown')
  })

  it('stays open when the meta request times out', async () => {
    const fetch = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          )
        }),
    )
    const result = await checkCliVersionGate({
      apiUrl: 'https://api.example.test',
      currentVersion: '0.1.0',
      fetch,
      timeoutMilliseconds: 5,
    })
    expect(result.status).toBe('unknown')
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

describe('API minimum version gate cache', () => {
  it('reuses a served answer for its Cache-Control lifetime, then asks again', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ocbox-gate-cache-'))
    roots.push(root)
    const cacheFile = join(root, 'cache', 'version-gate.json')
    let clock = 1_000_000
    const fetch = vi.fn(async () => metaResponse('0.2.0'))
    const options = {
      apiUrl: 'https://api.example.test',
      cacheFile,
      currentVersion: '0.1.0',
      fetch,
      now: () => clock,
    }

    expect((await checkCliVersionGateCached(options)).status).toBe('outdated')
    expect(fetch).toHaveBeenCalledTimes(1)
    resetVersionGate()
    clock += API_META_MAX_AGE_MILLISECONDS - 1
    // The cached answer still arms the API refusal without a request.
    expect((await checkCliVersionGateCached(options)).status).toBe('outdated')
    expect(() => assertCliVersionSupported()).toThrow(/run: ocbox update/)
    expect(fetch).toHaveBeenCalledTimes(1)

    clock += 1
    await checkCliVersionGateCached(options)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('defaults to the contract five minutes when the answer names no cache lifetime', async () => {
    expect(VERSION_GATE_CACHE_MILLISECONDS).toBe(5 * 60 * 1000)
    const root = await mkdtemp(join(tmpdir(), 'ocbox-gate-cache-'))
    roots.push(root)
    let clock = 2_000_000
    const fetch = vi.fn(async () => metaResponse('0.2.0', {}))
    const options = {
      apiUrl: 'https://api.example.test',
      cacheFile: join(root, 'version-gate.json'),
      currentVersion: '0.1.0',
      fetch,
      now: () => clock,
    }
    await checkCliVersionGateCached(options)
    clock += API_META_MAX_AGE_MILLISECONDS - 1
    await checkCliVersionGateCached(options)
    expect(fetch).toHaveBeenCalledTimes(1)
    clock += 1
    await checkCliVersionGateCached(options)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('honours a shorter Cache-Control lifetime and never exceeds the contract five minutes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ocbox-gate-cache-'))
    roots.push(root)
    for (const [header, lifetime] of [
      ['public, max-age=60', 60_000],
      ['public, max-age=86400', API_META_MAX_AGE_MILLISECONDS],
      ['no-store', 0],
    ] as const) {
      resetVersionGate()
      const clock = { value: 3_000_000 }
      const fetch = vi.fn(async () => metaResponse('0.2.0', { 'cache-control': header }))
      const options = {
        apiUrl: 'https://api.example.test',
        cacheFile: join(root, `${lifetime}.json`),
        currentVersion: '0.1.0',
        fetch,
        now: () => clock.value,
      }
      await checkCliVersionGateCached(options)
      if (lifetime > 0) {
        clock.value += lifetime - 1
        await checkCliVersionGateCached(options)
        expect(fetch).toHaveBeenCalledTimes(1)
        clock.value += 1
      }
      // `no-store` asks again at once; an expired entry asks again too.
      await checkCliVersionGateCached(options)
      expect(fetch).toHaveBeenCalledTimes(2)
    }
  })

  it('does not create the cache file for a no-store answer', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ocbox-gate-cache-'))
    roots.push(root)
    const cacheDirectory = join(root, 'cache')
    const cacheFile = join(cacheDirectory, 'version-gate.json')
    const fetch = vi.fn(async () => metaResponse('0.2.0', { 'cache-control': 'no-store' }))

    const result = await checkCliVersionGateCached({
      apiUrl: 'https://api.example.test',
      cacheFile,
      currentVersion: '0.1.0',
      fetch,
    })

    expect(result.status).toBe('outdated')
    // Neither the file nor its directory is created: a lifetime of zero means
    // there is nothing to remember, so a later command asks again.
    await expect(stat(cacheDirectory)).rejects.toThrow()
    await checkCliVersionGateCached({
      apiUrl: 'https://api.example.test',
      cacheFile,
      currentVersion: '0.1.0',
      fetch,
    })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('never caches a 401, 403, 404, 5xx, dropped connection or corrupt cache file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ocbox-gate-cache-'))
    roots.push(root)
    const cacheFile = join(root, 'version-gate.json')
    await writeFile(cacheFile, '{not json')
    const options = { apiUrl: 'https://api.example.test', cacheFile, currentVersion: '0.1.0' }
    for (const status of [401, 403, 404, 408, 429, 500, 503]) {
      const fetch = vi.fn(async () => jsonResponse({}, status))
      expect((await checkCliVersionGateCached({ ...options, fetch })).status).toBe('unknown')
      expect((await checkCliVersionGateCached({ ...options, fetch })).status).toBe('unknown')
      expect(fetch).toHaveBeenCalledTimes(2)
    }
    const dropped = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    await checkCliVersionGateCached({ ...options, fetch: dropped })
    await checkCliVersionGateCached({ ...options, fetch: dropped })
    expect(dropped).toHaveBeenCalledTimes(2)
  })

  it('asks again on the next command after a 401, then uses the answer once it is served', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ocbox-gate-cache-'))
    roots.push(root)
    let clock = 9_000_000
    const options = {
      apiUrl: 'https://api.example.test',
      cacheFile: join(root, 'version-gate.json'),
      currentVersion: '0.1.0',
      now: () => clock,
    }
    const refusing = vi.fn(async () => jsonResponse({}, 401))
    expect((await checkCliVersionGateCached({ ...options, fetch: refusing })).status).toBe(
      'unknown',
    )
    // No verdict was remembered: the next command asks again, and gets the answer.
    const serving = vi.fn(async () => metaResponse('0.2.0'))
    expect((await checkCliVersionGateCached({ ...options, fetch: serving })).status).toBe(
      'outdated',
    )
    expect(refusing).toHaveBeenCalledTimes(1)
    expect(serving).toHaveBeenCalledTimes(1)
    // The success is now cached for its own lifetime.
    clock += API_META_MAX_AGE_MILLISECONDS - 1
    expect((await checkCliVersionGateCached({ ...options, fetch: serving })).status).toBe(
      'outdated',
    )
    expect(serving).toHaveBeenCalledTimes(1)
  })

  it('re-asks at once for another API or another CLI version', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ocbox-gate-cache-'))
    roots.push(root)
    const cacheFile = join(root, 'version-gate.json')
    const fetch = vi.fn(async () => metaResponse('0.2.0'))
    const options = {
      apiUrl: 'https://api.example.test',
      cacheFile,
      currentVersion: '0.1.0',
      fetch,
      now: () => 1_000_000,
    }
    await checkCliVersionGateCached(options)
    await checkCliVersionGateCached({ ...options, currentVersion: '0.2.0' })
    expect(fetch).toHaveBeenCalledTimes(2)
    await checkCliVersionGateCached({ ...options, apiUrl: 'https://other.example.test' })
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('reports an outdated CLI with the exact update command', async () => {
    const result = await checkCliVersionGate({
      apiUrl: 'https://api.example.test',
      currentVersion: '0.1.0',
      fetch: vi.fn(async () => jsonResponse({ minCliVersion: '0.2.0' })),
    })

    expect(result.status).toBe('outdated')
    expect(result.minimumVersion).toBe('0.2.0')
    expect(result.message).toBe(
      'ocbox 0.1.0 is older than the minimum supported version 0.2.0; run: ocbox update',
    )
    expect(result.message).toBe(outdatedVersionMessage('0.1.0', '0.2.0'))
  })

  it('accepts a current CLI and a missing meta answer', async () => {
    const current = await checkCliVersionGate({
      apiUrl: 'https://api.example.test',
      currentVersion: '0.2.0',
      fetch: vi.fn(async () => jsonResponse({ minCliVersion: '0.2.0' })),
    })
    expect(current.status).toBe('current')

    resetVersionGate()
    const missing = await checkCliVersionGate({
      apiUrl: 'https://api.example.test',
      currentVersion: '0.1.0',
      fetch: vi.fn(async () => jsonResponse({ error: 'not found' }, 404)),
    })
    expect(missing.status).toBe('unknown')
  })

  it('gates a self-hosted loopback API instead of exempting it', async () => {
    const fetch = vi.fn(async () => jsonResponse({ minCliVersion: '9.0.0' }))
    const result = await checkCliVersionGate({
      apiUrl: 'http://127.0.0.1:4567',
      currentVersion: '0.1.0',
      fetch,
    })

    expect(result.status).toBe('outdated')
    expect(result.minimumVersion).toBe('9.0.0')
    expect(result.message).toContain('run: ocbox update')
    expect(fetch).toHaveBeenCalledTimes(1)

    resetVersionGate()
    stderrSpy.mockClear()
    vi.stubGlobal('fetch', fetch)
    process.env['OCBOX_API_URL'] = 'http://127.0.0.1:4567'
    await runStartupVersionGate(['status'])
    expect(output(stderrSpy)).toContain('run: ocbox update')
  })

  it('refuses an API request after the gate is outdated but lets a local command finish', async () => {
    await checkCliVersionGate({
      apiUrl: 'https://api.example.test',
      currentVersion: '0.1.0',
      fetch: vi.fn(async () => jsonResponse({ minCliVersion: '0.2.0' })),
    })

    const root = await mkdtemp(join(tmpdir(), 'ocbox-gate-'))
    roots.push(root)
    const config = join(root, 'opencloudbox.toml')
    await writeFile(config, DEFAULT_PROJECT_CONFIG.replace('name = "fake"', 'name = "ocbox"'))
    const runtimeFlags = ['--config', config, '--state-dir', join(root, 'state')]

    await Sizes.run([...runtimeFlags, '--api-url', 'https://api.example.test'], {
      root: process.cwd(),
    })
    expect(process.exitCode).toBe(1)
    expect(output(stderrSpy)).toContain('Update ocbox before using the hosted API')
    expect(output(stderrSpy)).toContain('run: ocbox update')

    process.exitCode = 0
    stderrSpy.mockClear()
    await AuthLogout.run(runtimeFlags, { root: process.cwd() })
    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stderrSpy)).toBe('')
    expect(() => assertCliVersionSupported()).toThrow(/run: ocbox update/)
  })

  it('refuses the token exchange for an outdated CLI before it sends the request', async () => {
    await checkCliVersionGate({
      apiUrl: 'https://api.example.test',
      currentVersion: '0.1.0',
      fetch: vi.fn(async () => jsonResponse({ minCliVersion: '0.2.0' })),
    })
    const fetch = vi.fn()
    const client = new CliOAuthClient({
      apiBase: 'https://api.example.test',
      tokenEndpoint: 'https://api.example.test/v1/auth/oauth2/token',
      revocationEndpoint: 'https://api.example.test/v1/auth/oauth2/revoke',
      clientId: 'ocb_cli',
      fetch,
      timeoutMilliseconds: 1_000,
    })

    await expect(
      client.exchangeAuthorizationCode({
        code: 'code',
        redirectUri: 'http://127.0.0.1/callback',
        codeVerifier: 'v'.repeat(43),
      }),
    ).rejects.toThrow(/run: ocbox update/)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('prints the notice once at startup and skips informational invocations', async () => {
    const fetch = vi.fn(async () => jsonResponse({ minCliVersion: '0.2.0' }))
    vi.stubGlobal('fetch', fetch)
    process.env['OCBOX_API_URL'] = 'https://api.example.test'

    await runStartupVersionGate(['status'])
    expect(output(stderrSpy)).toBe(
      'ocbox 0.1.0 is older than the minimum supported version 0.2.0; run: ocbox update\n',
    )

    stderrSpy.mockClear()
    await runStartupVersionGate(['--help'])
    expect(output(stderrSpy)).toBe('')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('prints the startup notice once and a distinct error for the refused command', async () => {
    const fetch = vi.fn(async () => jsonResponse({ minCliVersion: '0.2.0' }))
    vi.stubGlobal('fetch', fetch)
    process.env['OCBOX_API_URL'] = 'https://api.example.test'

    await runStartupVersionGate(['sizes'])
    const root = await mkdtemp(join(tmpdir(), 'ocbox-gate-'))
    roots.push(root)
    const config = join(root, 'opencloudbox.toml')
    await writeFile(config, DEFAULT_PROJECT_CONFIG.replace('name = "fake"', 'name = "ocbox"'))
    await Sizes.run(
      [
        '--config',
        config,
        '--state-dir',
        join(root, 'state'),
        '--api-url',
        'https://api.example.test',
      ],
      { root: process.cwd() },
    )

    const text = output(stderrSpy)
    const notice = outdatedVersionMessage('0.1.0', '0.2.0')
    expect(text.split(notice)).toHaveLength(2)
    expect(text).toContain('Update ocbox before using the hosted API')
    expect(process.exitCode).toBe(1)
  })

  it('lets an offline harness opt out of the startup gate', async () => {
    const fetch = vi.fn(async () => jsonResponse({ minCliVersion: '0.2.0' }))
    vi.stubGlobal('fetch', fetch)
    process.env['OCBOX_API_URL'] = 'https://api.example.test'
    process.env['OCBOX_DISABLE_VERSION_GATE'] = '1'

    await runStartupVersionGate(['status'])

    expect(fetch).not.toHaveBeenCalled()
    expect(output(stderrSpy)).toBe('')
  })

  it('bounds the meta request so a hanging API cannot stall a local command', () => {
    expect(API_META_TIMEOUT_MILLISECONDS).toBeLessThanOrEqual(750)
  })

  it('ignores help and version flags after the -- separator', () => {
    expect(isInformationalInvocation(['exec', '--', 'some-command', '--version'])).toBe(false)
    expect(isInformationalInvocation(['exec', '--', 'some-command', '--help'])).toBe(false)
    expect(isInformationalInvocation(['exec', '--help'])).toBe(true)
  })

  it('propagates a gate refusal instead of treating it as a missing server capability', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ocbox-gate-sync-'))
    roots.push(root)
    const localRoot = join(root, 'local')
    await mkdir(localRoot)
    await writeFile(join(localRoot, 'file.txt'), 'hello')
    const gateError = new OcboxError({
      code: 'CAPABILITY_UNSUPPORTED',
      message: 'Update ocbox before using the hosted API; run: ocbox update',
      details: { reasonCode: 'cli_outdated' },
      requestId: newRequestId(),
    })
    expect(isCliOutdatedError(gateError)).toBe(true)
    const call = vi.fn(async () => {
      throw new Error('the v2 path must not run')
    })
    const check = vi.fn(async () => {
      throw gateError
    })
    const fastApply = vi.fn()
    const transport: CasTransport & Partial<CasFastTransport> = {
      sessionId: 'session',
      scope: 'scope',
      call,
      check,
      fastApply,
    }
    const context: SyncContext = {
      providerName: 'fake',
      projectId: ProjectIdSchema.parse('11111111-1111-4111-8111-111111111111'),
      sessionId: SessionIdSchema.parse('22222222-2222-4222-8222-222222222222'),
      stateDirectory: join(root, 'state'),
      localRoot,
      remoteRoot: join(root, 'remote'),
      casTransport: transport,
    }

    await expect(
      runCasPush(context, {
        cliRules: [],
        delete: false,
        yes: false,
        interactive: false,
        confirm: async () => false,
        pause: async () => {},
      }),
    ).rejects.toBe(gateError)
    expect(call).not.toHaveBeenCalled()
    expect(fastApply).not.toHaveBeenCalled()
  })

  it('reads --api-url from the raw command line before oclif parses it', () => {
    expect(apiUrlFromArgv(['status', '--api-url', 'https://api.example.test'], {})).toBe(
      'https://api.example.test',
    )
    expect(apiUrlFromArgv(['status', '--api-url=https://api.example.test'], {})).toBe(
      'https://api.example.test',
    )
    expect(apiUrlFromArgv(['status'], { OCBOX_API_URL: 'https://env.example.test' })).toBe(
      'https://env.example.test',
    )
  })

  it('leaves a local command working when the meta request cannot reach the API', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ocbox-gate-offline-'))
    roots.push(root)
    const config = join(root, 'opencloudbox.toml')
    await writeFile(config, DEFAULT_PROJECT_CONFIG)
    const runtimeFlags = ['--config', config, '--state-dir', join(root, 'state')]

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed')
      }),
    )
    process.env['OCBOX_API_URL'] = 'https://api.example.test'

    // The startup gate never rejects; the answer only ever arms a printed notice.
    await runStartupVersionGate(['providers'])
    expect(output(stderrSpy)).toBe('')
    await Providers.run(runtimeFlags, { root: process.cwd() })
    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stderrSpy)).not.toContain('run: ocbox update')
    expect(output(stdoutSpy)).toContain('fake available=true')
  })

  it('never blocks a local command on a meta answer that looks outdated mid-flight', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ocbox-gate-late-'))
    roots.push(root)
    const config = join(root, 'opencloudbox.toml')
    await writeFile(config, DEFAULT_PROJECT_CONFIG)
    const runtimeFlags = ['--config', config, '--state-dir', join(root, 'state')]

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ minCliVersion: '9.0.0' })),
    )
    process.env['OCBOX_API_URL'] = 'https://api.example.test'

    // A fake-provider workspace never sends an API request, so even an outdated
    // verdict only prints its one line and the command's own outcome stands.
    await runStartupVersionGate(['providers'])
    stderrSpy.mockClear()
    await Providers.run(runtimeFlags, { root: process.cwd() })
    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stderrSpy)).toBe('')
    expect(output(stdoutSpy)).toContain('fake available=true')
  })
})

/**
 * After `ocbox update` replaced the package, the startup gate's answer (and
 * its sentence) describe a version that no longer exists. The notice is
 * rebuilt from the installed one, and an answer the new copy already clears
 * prints nothing at all.
 */
describe('the gate notice after a successful update', () => {
  it('names the installed version, not the one the process started with', async () => {
    // The startup check ran against the old copy: 0.1.0 is below the minimum.
    const answer = await checkCliVersionGate({
      apiUrl: 'https://api.example.test',
      currentVersion: '0.1.0',
      fetch: vi.fn(async () => jsonResponse({ minCliVersion: '0.4.0' })),
    })
    expect(gateNotice(answer, '0.1.0')).toBe(
      'ocbox 0.1.0 is older than the minimum supported version 0.4.0; run: ocbox update',
    )

    // `ocbox update` installs 0.5.0 and records it. The notice built from the
    // same answer now names the new version (and, past the minimum, is gone).
    noteInstalledVersion('0.5.0')
    expect(installedVersion()).toBe('0.5.0')
    expect(gateNotice(answer)).toBeUndefined()
    expect(gateNotice({ ...answer, status: 'outdated' }, '0.3.0')).toBe(
      'ocbox 0.3.0 is older than the minimum supported version 0.4.0; run: ocbox update',
    )
  })

  it('keeps the notice when the installed version still needs the update', () => {
    noteInstalledVersion('0.3.0')
    expect(gateNotice({ status: 'outdated', minimumVersion: '0.4.0' })).toBe(
      'ocbox 0.3.0 is older than the minimum supported version 0.4.0; run: ocbox update',
    )
  })

  it('suppresses a stale answer once a command replaced the package', async () => {
    // The startup check answers "outdated 0.1.0" and the printer would have
    // printed it; the command then installs 0.5.0 before the notice is due.
    const check = checkCliVersionGate({
      apiUrl: 'https://api.example.test',
      currentVersion: '0.1.0',
      fetch: vi.fn(async () => jsonResponse({ minCliVersion: '0.4.0' })),
    })
    noteInstalledVersion('0.5.0')
    const answer = await check
    // The answer landing after the replacement carries status "outdated", but
    // its sentence is rebuilt from the installed version, so nothing stale can
    // print: the new copy clears the minimum.
    expect(answer.status).toBe('outdated')
    expect(gateNotice(answer)).toBeUndefined()
  })

  it('clears the API refusal for the new version', async () => {
    await checkCliVersionGate({
      apiUrl: 'https://api.example.test',
      currentVersion: '0.1.0',
      fetch: vi.fn(async () => jsonResponse({ minCliVersion: '0.4.0' })),
    })
    expect(() => assertCliVersionSupported()).toThrow(/run: ocbox update/)
    noteInstalledVersion('0.5.0')
    expect(() => assertCliVersionSupported()).not.toThrow()
  })
})
