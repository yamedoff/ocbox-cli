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
import ExecutionEvents from '../../src/commands/execution/events.js'
import { PowerShellWindowsAclProtector } from '../../src/credentials/windows-acl.js'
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

function output(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-request-id': 'request-1' },
  })
}

/** The wire body keeps `sequence: 0`, which a JSON object literal would read as absent. */
function eventPage(
  data: readonly unknown[],
  nextCursor: string | null,
): { body: unknown; nextCursor: string | null } {
  return { body: { data, nextCursor }, nextCursor }
}

async function logIn(): Promise<void> {
  const endpoints = resolveAuthEndpoints({ 'api-url': DEFAULT_API_URL }, {})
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

const runArguments = () => ['--config', config, '--state-dir', state, '--api-url', DEFAULT_API_URL]

beforeEach(async () => {
  vi.spyOn(PowerShellWindowsAclProtector.prototype, 'protectAndVerify').mockResolvedValue(true)
  process.exitCode = 0
  root = await mkdtemp(join(tmpdir(), 'ocbox-execution-events-'))
  roots.push(root)
  process.env['HOME'] = join(root, 'home')
  process.env['XDG_CONFIG_HOME'] = join(root, 'config')
  process.env['XDG_STATE_HOME'] = join(root, 'state-home')
  process.env['APPDATA'] = join(root, 'appdata')
  process.env['LOCALAPPDATA'] = join(root, 'localappdata')
  process.env['USERPROFILE'] = join(root, 'userprofile')
  state = join(root, 'state')
  config = join(root, 'opencloudbox.toml')
  await writeFile(config, DEFAULT_PROJECT_CONFIG.replace('name = "fake"', 'name = "ocbox"'))
  await logIn()
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
})

afterEach(async () => {
  stdoutSpy?.mockRestore()
  stderrSpy?.mockRestore()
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

const at = '2026-12-03T10:00:00.000Z'

function event(sequence: number, overrides: Record<string, unknown> = {}) {
  return {
    at,
    kind: 'stdout',
    message: `line ${sequence}`,
    sequence,
    stream: 'stdout',
    ...overrides,
  }
}

describe('execution events command', () => {
  it('reads the event page and prints one line per event', async () => {
    const calls: { path: string; query: Record<string, string> }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = new URL(String(input))
        calls.push({ path: url.pathname, query: Object.fromEntries(url.searchParams) })
        return jsonResponse(
          eventPage(
            [
              event(0, { kind: 'started', stream: null, message: '' }),
              event(1),
              event(2, { kind: 'completed', stream: null, message: '' }),
            ],
            null,
          ).body,
        )
      }),
    )

    await ExecutionEvents.run([...runArguments(), 'exe_1'], { root: process.cwd() })

    expect(process.exitCode ?? 0).toBe(0)
    expect(calls).toEqual([{ path: '/v1/executions/exe_1/events', query: { limit: '100' } }])
    // Same cursor rule as the MCP tool: afterSequence defaults to 0 and only
    // events with a higher sequence are read, so event 0 is not in this page.
    expect(output(stdoutSpy)).toBe(
      [`1  ${at}  stdout stdout  line 1`, `2  ${at}  completed  `].join('\n') + '\n',
    )
  })

  it('filters by --after-sequence and names the next cursor while a page remains', async () => {
    const calls: { path: string; query: Record<string, string> }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = new URL(String(input))
        calls.push({ path: url.pathname, query: Object.fromEntries(url.searchParams) })
        // Two server pages: the first holds events 0..2, the second 3..5.
        return jsonResponse(
          url.searchParams.get('cursor') === null
            ? eventPage([event(0), event(1), event(2)], 'page-2').body
            : eventPage([event(3), event(4), event(5)], null).body,
        )
      }),
    )

    await ExecutionEvents.run(
      [...runArguments(), 'exe_1', '--after-sequence', '1', '--limit', '3'],
      { root: process.cwd() },
    )

    expect(process.exitCode ?? 0).toBe(0)
    expect(calls).toEqual([
      { path: '/v1/executions/exe_1/events', query: { limit: '3' } },
      { path: '/v1/executions/exe_1/events', query: { cursor: 'page-2', limit: '3' } },
    ])
    expect(output(stdoutSpy)).toBe(
      [
        `2  ${at}  stdout stdout  line 2`,
        `3  ${at}  stdout stdout  line 3`,
        `4  ${at}  stdout stdout  line 4`,
        'More: ocbox execution events exe_1 --after-sequence 4 --limit 3',
      ].join('\n') + '\n',
    )
  })

  it('prints the full page as JSON with the sequence cursor', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          eventPage([event(0), event(1, { kind: 'completed', stream: null, message: '' })], null)
            .body,
        ),
      ),
    )

    await ExecutionEvents.run([...runArguments(), 'exe_1', '--json'], { root: process.cwd() })

    const printed = JSON.parse(output(stdoutSpy))
    expect(printed.name).toBe('execution.events')
    expect(printed.data.events.map((entry: { sequence: number }) => entry.sequence)).toEqual([1])
    expect(printed.data.nextAfterSequence).toBe(1)
    expect(printed.data.more).toBe(false)
  })

  it('reports the API refusal and exits 1 for an unknown execution', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          {
            error: {
              code: 'NOT_FOUND',
              message: 'The execution was not found',
              reasonCode: 'api_execution_not_found',
            },
            requestId: 'request-1',
          },
          404,
        ),
      ),
    )

    await ExecutionEvents.run([...runArguments(), 'exe_missing'], { root: process.cwd() })

    expect(process.exitCode).toBe(1)
    expect(output(stderrSpy)).toContain('Reason api_execution_not_found.')
  })
})
