import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthMetadataStore } from '../../src/auth/metadata.js'
import {
  createCredentialStore,
  defaultCredentialKey,
  resolveAuthEndpoints,
} from '../../src/auth/runtime.js'
import { DEFAULT_PROJECT_CONFIG } from '../../src/cli/runtime.js'
import Start from '../../src/commands/start.js'
import Status from '../../src/commands/status.js'
import { PowerShellWindowsAclProtector } from '../../src/credentials/windows-acl.js'
import { UtcTimestampSchema } from '../../src/domain/timestamps.js'
import { DEFAULT_API_URL } from '../../src/providers/ocbox/defaults.js'
import { hostedOperationFixture, hostedSessionFixture, jsonResponse } from '../providers/doubles.js'

const originalExitCode = process.exitCode
const originalEnvironment = { ...process.env }
const roots: string[] = []
let root: string
let stdoutSpy: ReturnType<typeof vi.spyOn>
let stderrSpy: ReturnType<typeof vi.spyOn>

function output(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
}

beforeEach(async () => {
  process.exitCode = 0
  root = await mkdtemp(join(tmpdir(), 'ocbox-status-command-'))
  roots.push(root)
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
  process.exitCode = originalExitCode
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const name of Object.keys(process.env)) {
    if (!(name in originalEnvironment)) delete process.env[name]
  }
  Object.assign(process.env, originalEnvironment)
  await Promise.all(
    roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe('status command project identity', () => {
  it('shows the hosted lifetime after start with a size and lifetime', async () => {
    vi.spyOn(PowerShellWindowsAclProtector.prototype, 'protectAndVerify').mockResolvedValue(true)
    const config = join(root, 'opencloudbox.toml')
    const state = join(root, 'state')
    const projectId = 'proj_demo'
    await writeFile(
      config,
      DEFAULT_PROJECT_CONFIG.replace(
        'name = "fake"\nruntimeClass = "container"\nregion = "local"',
        'name = "ocbox"',
      )
        .replace('image = { kind = "template", reference = "fake-node-24" }\n', '')
        .replace(/\[sandbox.resources\]\n[\s\S]*?\n\n/, '')
        .replace('schemaVersion = 1', `schemaVersion = 1\nprojectId = "${projectId}"`),
    )
    const endpoints = resolveAuthEndpoints({ 'api-url': DEFAULT_API_URL }, {})
    const key = defaultCredentialKey()
    const expiresAt = UtcTimestampSchema.parse(new Date(Date.now() + 3_600_000).toISOString())
    await createCredentialStore().set(key, {
      accessToken: 'fixture-access-'.padEnd(48, 'a'),
      refreshToken: 'fixture-refresh-'.padEnd(48, 'r'),
      expiresAt,
      scopes: [...endpoints.scopes],
      tokenType: 'Bearer',
    })
    await new AuthMetadataStore(join(state, 'auth.json')).save({
      schemaVersion: 1,
      issuer: endpoints.issuer,
      clientId: endpoints.clientId,
      scopes: [...endpoints.scopes],
      expiresAt,
      identity: key,
      subject: 'fixture-subject',
      updatedAt: UtcTimestampSchema.parse(new Date().toISOString()),
    })
    const timestamp = '2026-09-12T10:00:00.000Z'
    let createBody: unknown
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const path = new URL(String(input)).pathname
        if (path === '/v1/sizes') {
          return jsonResponse({ data: [{ id: 'cpu-1c2g', maxLifetimeSeconds: 7200 }] })
        }
        if (path === `/v1/projects/${projectId}`) {
          return jsonResponse({
            id: projectId,
            name: 'demo',
            createdAt: timestamp,
            updatedAt: timestamp,
          })
        }
        if (path === `/v1/projects/${projectId}/sessions` && init?.method === 'POST') {
          createBody = JSON.parse(String(init.body))
          return jsonResponse(hostedOperationFixture({ projectId }), 202)
        }
        if (path.startsWith('/v1/operations/')) {
          return jsonResponse(hostedOperationFixture({ projectId }))
        }
        if (path === '/v1/sessions/sess_hosted_1') {
          return jsonResponse(
            hostedSessionFixture({
              projectId,
              requestedSpec: { sizeId: 'cpu-1c2g', lifetimeSeconds: 3600 },
              effectiveSpec: { cpu: 1, memory: 2048, lifetimeSeconds: 3600 },
            }),
          )
        }
        return jsonResponse({ error: { code: 'UNEXPECTED_REQUEST' } }, 500)
      }),
    )
    const runtime = ['--config', config, '--state-dir', state, '--api-url', DEFAULT_API_URL]

    await Start.run([...runtime, '--new', '--size', 'cpu-1c2g', '--lifetime', '3600'], {
      root: process.cwd(),
    })

    expect(process.exitCode ?? 0).toBe(0)
    expect(createBody).toEqual({
      requestedSpec: { sizeId: 'cpu-1c2g', lifetimeSeconds: 3600 },
    })
    stdoutSpy.mockClear()
    await Status.run([...runtime, '--json'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    const envelope = JSON.parse(output(stdoutSpy))
    expect(envelope.data.sandbox.specification.requested.lifecycle).toMatchObject({
      autoDestroyAfterMilliseconds: null,
      maximumRuntimeMilliseconds: 3_600_000,
    })
    expect(envelope.data.sandbox.specification.effective.lifecycle).toMatchObject({
      autoDestroyAfterMilliseconds: null,
      maximumRuntimeMilliseconds: 3_600_000,
    })
  })

  it('prints the hosted project ID from opencloudbox.toml, not the internal UUID', async () => {
    const config = join(root, 'opencloudbox.toml')
    const state = join(root, 'state')
    await writeFile(
      config,
      DEFAULT_PROJECT_CONFIG.replace(
        'schemaVersion = 1',
        'schemaVersion = 1\nprojectId = "prj_demo"',
      ),
    )
    const runtime = ['--config', config, '--state-dir', state]

    await Start.run(runtime, { root: process.cwd() })
    expect(process.exitCode ?? 0).toBe(0)

    stdoutSpy.mockClear()
    await Status.run(runtime, { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toContain('project=prj_demo')
    expect(output(stdoutSpy)).not.toMatch(/project=[0-9a-f]{8}-[0-9a-f]{4}-/)
  })
})
