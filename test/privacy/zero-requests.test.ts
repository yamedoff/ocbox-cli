import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthMetadataStore } from '../../src/auth/metadata.js'
import {
  createCredentialStore,
  defaultCredentialKey,
  resolveAuthEndpoints,
} from '../../src/auth/runtime.js'
import { runFastAuthStatus } from '../../src/cli/fast-auth-status.js'
import { DEFAULT_PROJECT_CONFIG } from '../../src/cli/runtime.js'
import Sizes from '../../src/commands/sizes.js'
import { UtcTimestampSchema } from '../../src/domain/timestamps.js'
import { resetVersionGate } from '../../src/version/gate.js'
import { runStartupVersionGate } from '../../src/version/startup.js'

/**
 * The privacy switch has to be provable by counting requests, not by reading
 * code: these tests run a real command and the real startup gate against one
 * loopback stub server and assert exactly what reached it.
 */

const originalExitCode = process.exitCode
const originalEnvironment = { ...process.env }
const roots: string[] = []
const servers: Server[] = []
let root: string
let state: string
let config: string

function output(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
}

function jsonResponse(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, {
    'content-type': 'application/json',
    'x-request-id': 'request-1',
  })
  response.end(JSON.stringify(body))
}

const GIB = 1024 ** 3

/** One loopback stub API that records every request it receives. */
async function stubApi(): Promise<{ origin: string; requests: () => readonly string[] }> {
  const requests: string[] = []
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://stub').pathname
    requests.push(path)
    if (path === '/v1/meta') return jsonResponse(response, { minCliVersion: '0.0.1' })
    if (path === '/v1/sizes')
      return jsonResponse(response, {
        data: [
          {
            cpuMillicores: 1000,
            diskBytes: 10 * GIB,
            gpuCount: 0,
            gpuType: null,
            id: 'cpu-small',
            maxLifetimeSeconds: 3600,
            memoryBytes: GIB,
            price: { microUsdPerHour: 0 },
          },
        ],
      })
    return jsonResponse(response, { error: { code: 'NOT_FOUND', message: 'not found' } }, 404)
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('stub has no port')
  return { origin: `http://127.0.0.1:${address.port}`, requests: () => requests }
}

async function logIn(issuer: string): Promise<void> {
  const endpoints = resolveAuthEndpoints({ 'api-url': issuer }, {})
  const key = defaultCredentialKey()
  const credential = {
    accessToken: 'fixture-access-'.padEnd(48, 'a'),
    refreshToken: 'fixture-refresh-'.padEnd(48, 'r'),
    expiresAt: UtcTimestampSchema.parse(new Date(Date.now() + 3_600_000).toISOString()),
    scopes: [...endpoints.scopes],
    tokenType: 'Bearer' as const,
  }
  await createCredentialStore().set(key, credential)
  await new AuthMetadataStore(join(state, 'auth.json')).save({
    schemaVersion: 1,
    issuer: endpoints.issuer,
    clientId: endpoints.clientId,
    scopes: credential.scopes,
    expiresAt: credential.expiresAt,
    identity: key,
    updatedAt: UtcTimestampSchema.parse(new Date().toISOString()),
  })
}

beforeEach(async () => {
  process.exitCode = 0
  resetVersionGate()
  root = await mkdtemp(join(tmpdir(), 'ocbox-privacy-zero-'))
  roots.push(root)
  process.env['HOME'] = join(root, 'home')
  process.env['XDG_CONFIG_HOME'] = join(root, 'config')
  process.env['XDG_STATE_HOME'] = join(root, 'state-home')
  process.env['XDG_CACHE_HOME'] = join(root, 'cache')
  process.env['APPDATA'] = join(root, 'appdata')
  process.env['LOCALAPPDATA'] = join(root, 'localappdata')
  process.env['USERPROFILE'] = join(root, 'userprofile')
  delete process.env['DO_NOT_TRACK']
  delete process.env['OCBOX_TELEMETRY']
  delete process.env['OCBOX_DISABLE_VERSION_GATE']
  delete process.env['OCBOX_WARM']
  state = join(root, 'state')
  config = join(root, 'opencloudbox.toml')
  await writeFile(config, DEFAULT_PROJECT_CONFIG.replace('name = "fake"', 'name = "ocbox"'))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  process.exitCode = originalExitCode
  for (const name of Object.keys(process.env)) {
    if (!(name in originalEnvironment)) delete process.env[name]
  }
  Object.assign(process.env, originalEnvironment)
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
  await Promise.all(
    roots.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
  )
})

describe('requests on the wire under the privacy switch', () => {
  it('a normal command asks the API exactly what it needs', async () => {
    const api = await stubApi()
    await logIn(api.origin)
    vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)

    await Sizes.run(['--config', config, '--state-dir', state, '--api-url', api.origin], {
      root: process.cwd(),
    })
    await runStartupVersionGate(['sizes', '--api-url', api.origin])

    // One gate request, one sizes request — the two the command itself needs.
    expect(api.requests()).toEqual(['/v1/sizes', '/v1/meta'])
  })

  it('a local command with the switch on sends nothing at all', async () => {
    const api = await stubApi()
    vi.stubEnv('DO_NOT_TRACK', '1')
    vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)

    // A bare invocation is not a service request; the background gate has no
    // reason to run, and the switch removes it.
    await runStartupVersionGate(['--api-url', api.origin])

    expect(api.requests()).toEqual([])
  })

  it('still serves an explicit service command when the switch is on', async () => {
    const api = await stubApi()
    await logIn(api.origin)
    vi.stubEnv('OCBOX_TELEMETRY', '0')
    vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)

    await Sizes.run(['--config', config, '--state-dir', state, '--api-url', api.origin], {
      root: process.cwd(),
    })

    // The user asked for this data; the switch does not silence the command.
    expect(api.requests()).toEqual(['/v1/sizes'])
    expect(process.exitCode ?? 0).toBe(0)
  })

  it('renders `auth status` from local files with no request at all', async () => {
    const api = await stubApi()
    await logIn(api.origin)
    vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    const exitCode = await runFastAuthStatus(['auth', 'status', '--state-dir', state])

    expect(exitCode).toBe(0)
    expect(api.requests()).toEqual([])
    expect(output(vi.mocked(process.stdout.write))).toContain('Logged in')
  })
})
