import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthMetadataSchema, AuthMetadataStore } from '../../src/auth/metadata.js'
import {
  createCredentialStore,
  defaultCredentialKey,
  resolveAuthEndpoints,
} from '../../src/auth/runtime.js'
import { DEFAULT_PROJECT_CONFIG } from '../../src/cli/runtime.js'
import ProjectList from '../../src/commands/project/list.js'
import { UtcTimestampSchema } from '../../src/domain/timestamps.js'
import { DEFAULT_API_URL } from '../../src/providers/ocbox/defaults.js'

const originalExitCode = process.exitCode
const originalEnvironment = { ...process.env }
const roots: string[] = []
let root: string
let state: string
let config: string
let stdoutSpy: ReturnType<typeof vi.spyOn>
let stderrSpy: ReturnType<typeof vi.spyOn>

/** A deployment the CLI defaulted to before the neutral public name. */
const PREVIOUS_DEFAULT = 'https://previous-default.test'

function output(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
}

async function signInAgainst(issuer: string): Promise<void> {
  const endpoints = resolveAuthEndpoints({ 'api-url': issuer }, {})
  const key = defaultCredentialKey()
  const expiresAt = UtcTimestampSchema.parse(new Date(Date.now() + 3_600_000).toISOString())
  await createCredentialStore().set(key, {
    accessToken: 'fixture-access-'.padEnd(48, 'a'),
    refreshToken: 'fixture-refresh-'.padEnd(48, 'r'),
    expiresAt,
    scopes: [...endpoints.scopes],
    tokenType: 'Bearer',
  })
  await new AuthMetadataStore(join(state, 'auth.json')).save(
    AuthMetadataSchema.parse({
      schemaVersion: 1,
      issuer: endpoints.issuer,
      clientId: endpoints.clientId,
      scopes: [...endpoints.scopes],
      expiresAt,
      identity: key,
      updatedAt: UtcTimestampSchema.parse(new Date().toISOString()),
    }),
  )
}

beforeEach(async () => {
  process.exitCode = 0
  root = await mkdtemp(join(tmpdir(), 'ocbox-upgrade-default-api-'))
  roots.push(root)
  process.env['HOME'] = join(root, 'home')
  process.env['XDG_CONFIG_HOME'] = join(root, 'config')
  process.env['XDG_STATE_HOME'] = join(root, 'state-home')
  process.env['APPDATA'] = join(root, 'appdata')
  process.env['LOCALAPPDATA'] = join(root, 'localappdata')
  process.env['USERPROFILE'] = join(root, 'userprofile')
  delete process.env['OCBOX_API_URL']
  state = join(root, 'state')
  config = join(root, 'opencloudbox.toml')
  await writeFile(
    config,
    DEFAULT_PROJECT_CONFIG.replace('name = "fake"', 'name = "ocbox"').replace(
      'schemaVersion = 1',
      'schemaVersion = 1\nprojectId = "prj_upgrade"',
    ),
  )
  await signInAgainst(PREVIOUS_DEFAULT)
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
})

afterEach(async () => {
  stdoutSpy.mockRestore()
  stderrSpy.mockRestore()
  vi.unstubAllGlobals()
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

/**
 * Upgrading a CLI that signed in against a previous default API must not
 * rebind the stored credential to the new default. The user gets a typed
 * binding error that names both remedies, and no request leaves the process.
 */
describe('upgrade from a previous default API', () => {
  it('refuses a credential minted for the previous default and says how to fix it', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)

    // No --api-url: the upgraded CLI now defaults to the neutral public name.
    await ProjectList.run(['--config', config, '--state-dir', state], {
      root: process.cwd(),
    })

    expect(process.exitCode).toBe(1)
    expect(output(stdoutSpy)).toBe('')
    const stderr = output(stderrSpy)
    expect(stderr).toContain(
      'The configured API address is not the address this login was issued for',
    )
    expect(stderr).toContain('pass the matching --api-url')
    expect(stderr).toContain('run `ocbox auth login` again')
    // Address-agnostic: neither the new default nor the old one is echoed.
    expect(stderr).not.toContain(DEFAULT_API_URL)
    expect(stderr).not.toContain('previous-default.test')
    // Fail closed before any network call; the stored credential is untouched.
    expect(fetch).not.toHaveBeenCalled()
    await expect(createCredentialStore().get(defaultCredentialKey())).resolves.toMatchObject({
      accessToken: 'fixture-access-'.padEnd(48, 'a'),
    })
  })

  it('still uses the previous credential when the user names the previous API explicitly', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ data: [], nextCursor: null }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-request-id': 'request-1' },
        }),
    )
    vi.stubGlobal('fetch', fetch)

    await ProjectList.run(
      ['--config', config, '--state-dir', state, '--api-url', PREVIOUS_DEFAULT],
      { root: process.cwd() },
    )

    expect(process.exitCode ?? 0).toBe(0)
    expect(fetch).toHaveBeenCalledTimes(1)
    const url = new URL(String((fetch.mock.calls[0] as unknown[])[0]))
    expect(url.origin).toBe(PREVIOUS_DEFAULT)
  })

  it('accepts the new default through OCBOX_API_URL like any other explicit override', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ data: [], nextCursor: null }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-request-id': 'request-1' },
        }),
    )
    vi.stubGlobal('fetch', fetch)
    await signInAgainst(DEFAULT_API_URL)

    await ProjectList.run(['--config', config, '--state-dir', state], {
      root: process.cwd(),
    })

    expect(process.exitCode ?? 0).toBe(0)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(new URL(String((fetch.mock.calls[0] as unknown[])[0])).origin).toBe(DEFAULT_API_URL)
  })
})
