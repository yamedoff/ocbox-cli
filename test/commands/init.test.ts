import { constants } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthMetadataStore } from '../../src/auth/metadata.js'
import {
  createCredentialStore,
  defaultCredentialKey,
  resolveAuthEndpoints,
} from '../../src/auth/runtime.js'
import Init from '../../src/commands/init.js'
import { DEFAULT_PROJECT_CONFIG } from '../../src/cli/runtime.js'
import { UtcTimestampSchema } from '../../src/domain/timestamps.js'
import { DEFAULT_API_URL } from '../../src/providers/ocbox/defaults.js'

const filesystem = vi.hoisted(() => ({
  denyConfigAccess: false,
  missingConfigPath: undefined as string | undefined,
  accessModes: [] as number[],
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    access: async (path: Parameters<typeof actual.access>[0], mode?: number) => {
      filesystem.accessModes.push(mode ?? 0)
      if (String(path) === filesystem.missingConfigPath) {
        throw Object.assign(new Error('ENOENT: missing configuration'), { code: 'ENOENT' })
      }
      if (filesystem.denyConfigAccess) {
        throw Object.assign(new Error("EACCES: permission denied, open '/refused/config'"), {
          code: 'EACCES',
        })
      }
      return actual.access(path, mode)
    },
  }
})

const NOT_LOGGED_IN_MESSAGE =
  'Not logged in. Run `ocbox auth login`, or pass --provider fake to use the local test harness (nothing runs remotely).'
const FAKE_PROVIDER_NOTICE = 'Using the local fake provider; nothing runs remotely.'
const HOSTED_DEFAULT_NOTICE =
  'Using the hosted OpenCloudBox provider (https://api.opencloudbox.dev).'

const originalExitCode = process.exitCode
const originalEnvironment = { ...process.env }
const roots: string[] = []
let stdoutSpy: ReturnType<typeof vi.spyOn>
let stderrSpy: ReturnType<typeof vi.spyOn>

function output(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ocbox-init-command-'))
  roots.push(root)
  // No login metadata or credential can leak in from the developer's home.
  process.env['HOME'] = join(root, 'home')
  process.env['XDG_CONFIG_HOME'] = join(root, 'config')
  process.env['XDG_STATE_HOME'] = join(root, 'state-home')
  process.env['APPDATA'] = join(root, 'appdata')
  process.env['LOCALAPPDATA'] = join(root, 'localappdata')
  process.env['USERPROFILE'] = join(root, 'userprofile')
  return root
}

async function logIn(root: string, apiUrl = DEFAULT_API_URL): Promise<string> {
  const state = join(root, 'state')
  const endpoints = resolveAuthEndpoints({ 'api-url': apiUrl }, {})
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
  return state
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-request-id': 'request-1' },
  })
}

beforeEach(() => {
  filesystem.denyConfigAccess = false
  filesystem.missingConfigPath = undefined
  filesystem.accessModes.length = 0
  process.exitCode = 0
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
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('init command', () => {
  it('verifies config writability before any hosted project call', async () => {
    const root = await temporaryRoot()
    const config = join(root, 'opencloudbox.toml')
    const state = await logIn(root)
    const fetchMock = vi.fn(async () => jsonResponse({ data: [], nextCursor: null }))
    vi.stubGlobal('fetch', fetchMock)
    filesystem.denyConfigAccess = true
    filesystem.missingConfigPath = config

    await Init.run(['--config', config, '--state-dir', state, '--api-url', DEFAULT_API_URL], {
      root: process.cwd(),
    })

    expect(process.exitCode).toBe(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(filesystem.accessModes).toEqual([constants.W_OK, constants.W_OK | constants.X_OK])
    expect(output(stdoutSpy)).toBe('')
    expect(output(stderrSpy)).toBe(
      'Cannot write opencloudbox.toml: permission denied (EACCES); make the file or its parent directory writable and rerun ocbox init.\n',
    )
    expect(output(stderrSpy)).not.toContain("open [LOCAL_PATH]'")
    await expect(readFile(config, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('fails closed without a login when --provider is omitted', async () => {
    const root = await temporaryRoot()
    const config = join(root, 'opencloudbox.toml')

    await Init.run(['--config', config, '--state-dir', join(root, 'state')], {
      root: process.cwd(),
    })

    expect(process.exitCode).toBe(1)
    expect(output(stderrSpy)).toBe(`${NOT_LOGGED_IN_MESSAGE}\n`)
    await expect(readFile(config, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('accepts an explicit fake provider and prints the notice once', async () => {
    const root = await temporaryRoot()
    const config = join(root, 'opencloudbox.toml')

    await Init.run(['--provider', 'fake', '--config', config, '--state-dir', join(root, 'state')], {
      root: process.cwd(),
    })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toBe('Project configuration created\n')
    expect(output(stderrSpy)).toBe(`${FAKE_PROVIDER_NOTICE}\n`)
    expect(await readFile(config, 'utf8')).toContain('name = "fake"')
  })

  it('names the created hosted project and the config it wrote', async () => {
    const root = await temporaryRoot()
    const config = join(root, 'opencloudbox.toml')
    const state = await logIn(root)
    const timestamp = new Date().toISOString()
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input))
        calls.push(`${init?.method ?? 'GET'} ${url.pathname}`)
        if (url.pathname === '/v1/projects' && init?.method === 'POST') {
          return jsonResponse(
            { id: 'prj_cold_demo', name: 'cold-demo', createdAt: timestamp, updatedAt: timestamp },
            201,
          )
        }
        return jsonResponse({ data: [], nextCursor: null })
      }),
    )

    await Init.run(['--config', config, '--state-dir', state, '--api-url', DEFAULT_API_URL], {
      root: process.cwd(),
    })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toBe(
      'Created project prj_cold_demo ("cold-demo") and wrote opencloudbox.toml\n',
    )
    expect(output(stderrSpy)).toBe(`${HOSTED_DEFAULT_NOTICE}\n`)
    expect(output(stderrSpy)).not.toContain(FAKE_PROVIDER_NOTICE)
    expect(calls).toEqual(['GET /v1/projects', 'POST /v1/projects'])
    expect(await readFile(config, 'utf8')).toContain('projectId = "prj_cold_demo"')
  })

  it('names the existing hosted project it reused for a new config', async () => {
    const root = await temporaryRoot()
    const config = join(root, 'opencloudbox.toml')
    const state = await logIn(root)
    const timestamp = new Date().toISOString()
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input))
        calls.push(`${init?.method ?? 'GET'} ${url.pathname}`)
        if (url.pathname === '/v1/projects/prj_reused') {
          return jsonResponse({
            id: 'prj_reused',
            name: basename(process.cwd()),
            createdAt: timestamp,
            updatedAt: timestamp,
          })
        }
        return jsonResponse({
          data: [
            {
              id: 'prj_reused',
              name: basename(process.cwd()),
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          ],
          nextCursor: null,
        })
      }),
    )

    await Init.run(['--config', config, '--state-dir', state, '--api-url', DEFAULT_API_URL], {
      root: process.cwd(),
    })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toBe(
      `Using existing project prj_reused ("${basename(process.cwd())}"), matched by name; run ocbox project create to make a new one\n`,
    )
    expect(calls).toEqual(['GET /v1/projects'])
  })

  it('checks an existing config project against the signed-in account', async () => {
    const root = await temporaryRoot()
    const config = join(root, 'opencloudbox.toml')
    const state = await logIn(root)
    const timestamp = new Date().toISOString()
    await writeFile(
      config,
      DEFAULT_PROJECT_CONFIG.replace('name = "fake"', 'name = "ocbox"').replace(
        'schemaVersion = 1',
        'schemaVersion = 1\nprojectId = "prj_existing"',
      ),
    )
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input))
        calls.push(`${init?.method ?? 'GET'} ${url.pathname}`)
        return jsonResponse({
          id: 'prj_existing',
          name: 'existing',
          createdAt: timestamp,
          updatedAt: timestamp,
        })
      }),
    )

    await Init.run(['--config', config, '--state-dir', state, '--api-url', DEFAULT_API_URL], {
      root: process.cwd(),
    })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toBe('Validated opencloudbox.toml\n')
    expect(output(stderrSpy)).toBe(`${HOSTED_DEFAULT_NOTICE}\n`)
    expect(output(stderrSpy)).not.toContain(FAKE_PROVIDER_NOTICE)
    expect(calls).toEqual(['GET /v1/projects/prj_existing'])
  })

  it('names the overridden hosted API when --api-url overrides the default', async () => {
    const root = await temporaryRoot()
    const config = join(root, 'opencloudbox.toml')
    const apiUrl = 'https://api.example.test'
    const state = await logIn(root, apiUrl)
    const timestamp = new Date().toISOString()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input))
        if (url.pathname === '/v1/projects' && init?.method === 'POST') {
          return jsonResponse(
            {
              id: 'prj_override',
              name: 'override-demo',
              createdAt: timestamp,
              updatedAt: timestamp,
            },
            201,
          )
        }
        return jsonResponse({ data: [], nextCursor: null })
      }),
    )

    await Init.run(['--config', config, '--state-dir', state, '--api-url', apiUrl], {
      root: process.cwd(),
    })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toBe(
      'Created project prj_override ("override-demo") and wrote opencloudbox.toml\n',
    )
    expect(output(stderrSpy)).toBe(
      'Using the hosted OpenCloudBox provider (https://api.example.test).\n',
    )
    expect(output(stderrSpy)).not.toContain(FAKE_PROVIDER_NOTICE)
  })

  it('names the overridden hosted API when OCBOX_API_URL overrides the default', async () => {
    const root = await temporaryRoot()
    const config = join(root, 'opencloudbox.toml')
    const apiUrl = 'https://env.example.test'
    const state = await logIn(root, apiUrl)
    const timestamp = new Date().toISOString()
    await writeFile(
      config,
      DEFAULT_PROJECT_CONFIG.replace('name = "fake"', 'name = "ocbox"').replace(
        'schemaVersion = 1',
        'schemaVersion = 1\nprojectId = "prj_env"',
      ),
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          id: 'prj_env',
          name: 'env-demo',
          createdAt: timestamp,
          updatedAt: timestamp,
        }),
      ),
    )
    process.env['OCBOX_API_URL'] = apiUrl

    await Init.run(['--config', config, '--state-dir', state], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(output(stdoutSpy)).toBe('Validated opencloudbox.toml\n')
    expect(output(stderrSpy)).toBe(
      'Using the hosted OpenCloudBox provider (https://env.example.test).\n',
    )
    expect(output(stderrSpy)).not.toContain(FAKE_PROVIDER_NOTICE)
  })

  it('keeps structured output clean for the hosted provider in --json mode', async () => {
    const root = await temporaryRoot()
    const config = join(root, 'opencloudbox.toml')
    const state = await logIn(root)
    const timestamp = new Date().toISOString()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input))
        if (url.pathname === '/v1/projects' && init?.method === 'POST') {
          return jsonResponse(
            { id: 'prj_json', name: 'json-demo', createdAt: timestamp, updatedAt: timestamp },
            201,
          )
        }
        return jsonResponse({ data: [], nextCursor: null })
      }),
    )

    await Init.run(
      ['--config', config, '--state-dir', state, '--api-url', DEFAULT_API_URL, '--json'],
      {
        root: process.cwd(),
      },
    )

    expect(process.exitCode ?? 0).toBe(0)
    const stdout = output(stdoutSpy)
    expect(JSON.parse(stdout)).toMatchObject({
      kind: 'result',
      name: 'project.initialized',
      data: { provider: 'ocbox', projectId: 'prj_json' },
    })
    expect(stdout).not.toContain('Using the hosted OpenCloudBox provider')
    expect(output(stderrSpy)).toBe('')
  })

  it('keeps structured output clean for the fake provider in --json mode', async () => {
    const root = await temporaryRoot()
    const config = join(root, 'opencloudbox.toml')

    await Init.run(
      ['--provider', 'fake', '--config', config, '--state-dir', join(root, 'state'), '--json'],
      { root: process.cwd() },
    )

    expect(process.exitCode ?? 0).toBe(0)
    const stdout = output(stdoutSpy)
    expect(JSON.parse(stdout)).toMatchObject({
      kind: 'result',
      name: 'project.initialized',
      data: { provider: 'fake' },
    })
    expect(stdout).not.toContain('Using the local fake provider')
    expect(output(stderrSpy)).toBe('')
  })

  it('says clearly when the saved project is not visible to the signed-in account', async () => {
    const root = await temporaryRoot()
    const config = join(root, 'opencloudbox.toml')
    const state = await logIn(root)
    await writeFile(
      config,
      DEFAULT_PROJECT_CONFIG.replace('name = "fake"', 'name = "ocbox"').replace(
        'schemaVersion = 1',
        'schemaVersion = 1\nprojectId = "prj_other_account"',
      ),
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404)),
    )

    await Init.run(['--config', config, '--state-dir', state, '--api-url', DEFAULT_API_URL], {
      root: process.cwd(),
    })

    expect(process.exitCode).toBe(1)
    expect(output(stdoutSpy)).toBe('')
    expect(output(stderrSpy)).toContain(
      'The configured hosted project is not visible to the signed-in account',
    )
    expect(output(stderrSpy)).toContain('projectId in opencloudbox.toml')
    expect(output(stderrSpy)).not.toContain('Validated opencloudbox.toml')
    expect(output(stderrSpy)).not.toContain('Using the hosted OpenCloudBox provider')
    expect(output(stderrSpy)).not.toContain(FAKE_PROVIDER_NOTICE)
  })
})
