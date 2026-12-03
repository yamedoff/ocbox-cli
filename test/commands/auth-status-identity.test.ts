import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SCOPES } from '../../src/auth/config.js'
import { newRequestId } from '../../src/auth/errors.js'
import { UnreadableIdentityError } from '../../src/auth/identity.js'
import { AuthMetadataStore } from '../../src/auth/metadata.js'
import { createCredentialStore, defaultCredentialKey } from '../../src/auth/runtime.js'
import AuthStatus, { isIdentityCheckUnavailable } from '../../src/commands/auth/status.js'
import { UtcTimestampSchema } from '../../src/domain/timestamps.js'
import { OcboxError } from '../../src/errors/index.js'

const originalExitCode = process.exitCode
const originalEnvironment = { ...process.env }
const roots: string[] = []
const servers: Array<() => Promise<void>> = []
let root: string
let stdoutSpy: ReturnType<typeof vi.spyOn>
let stderrSpy: ReturnType<typeof vi.spyOn>

function output(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
}

/** The exact `{actor}` body a bearer call answers (`workers/api/src/auth/actor.ts`). */
function bearerActor(expiresAt: string | undefined): unknown {
  return {
    actor: {
      userId: 'user-a',
      email: 'user-a@example.test',
      role: 'user',
      via: 'bearer',
      clientId: 'ocb_cli',
      scopes: [...DEFAULT_SCOPES],
      ...(expiresAt === undefined ? {} : { expiresAt }),
    },
  }
}

interface IdentityServer {
  readonly origin: string
  readonly identityRequests: () => number
}

/** A loopback `/v1/me` that answers `body` with `status`, counting the calls. */
async function serveIdentity(
  body: unknown | (() => unknown),
  status = 200,
  headers: Record<string, string> = { 'content-type': 'application/json' },
): Promise<IdentityServer> {
  let identityRequests = 0
  const server = createServer((request, response) => {
    if (request.url !== '/v1/me') {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found' } }))
      return
    }
    identityRequests += 1
    response.writeHead(status, headers)
    response.end(JSON.stringify(typeof body === 'function' ? body() : body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  servers.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      ),
  )
  return { identityRequests: () => identityRequests, origin }
}

/**
 * Stores a signed-in login whose credential expiry is the locally derived one
 * (or null), so only `--verify` can name the server's expiry.
 */
async function storeLogin(origin: string, expiresAt: string | null): Promise<string> {
  const stamped = expiresAt === null ? null : UtcTimestampSchema.parse(expiresAt)

  const stateDirectory = join(root, 'state')
  const key = defaultCredentialKey()
  await createCredentialStore().set(key, {
    accessToken: 'fixture-access-'.padEnd(48, 'a'),
    expiresAt: stamped,
    scopes: [...DEFAULT_SCOPES],
    tokenType: 'Bearer',
  })
  await new AuthMetadataStore(join(stateDirectory, 'auth.json')).save({
    schemaVersion: 1,
    issuer: origin,
    clientId: 'ocb_cli',
    scopes: [...DEFAULT_SCOPES],
    expiresAt: stamped,
    identity: key,
    updatedAt: UtcTimestampSchema.parse(new Date().toISOString()),
  })
  return stateDirectory
}

beforeEach(async () => {
  process.exitCode = 0
  root = await mkdtemp(join(tmpdir(), 'ocbox-auth-status-identity-'))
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
  vi.restoreAllMocks()
  process.exitCode = originalExitCode
  for (const name of Object.keys(process.env)) {
    if (!(name in originalEnvironment)) delete process.env[name]
  }
  Object.assign(process.env, originalEnvironment)
  await Promise.all(servers.splice(0).map((close) => close()))
  await Promise.all(
    roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe('auth status identity', () => {
  it('prints the server ISO-8601 expiresAt with --verify', async () => {
    const server = await serveIdentity(bearerActor('2026-12-02T15:34:56.000Z'))
    const stateDirectory = await storeLogin(server.origin, null)
    await AuthStatus.run(['--state-dir', stateDirectory, '--api-url', server.origin, '--verify'], {
      root: process.cwd(),
    })
    expect(server.identityRequests()).toBe(1)
    expect(output(stdoutSpy)).toContain('expires=2026-12-02T15:34:56.000Z')
    expect(output(stdoutSpy)).not.toContain('expires=unknown')
    expect(process.exitCode).toBe(0)
  })

  it('prefers the server expiry over a different stored one', async () => {
    const server = await serveIdentity(bearerActor('2026-12-02T15:34:56.000Z'))
    // A future stored expiry keeps `status` from attempting a refresh first;
    // `--verify` then replaces it with the server's answer.
    const stored = UtcTimestampSchema.parse(new Date(Date.now() + 3_600_000).toISOString())
    const stateDirectory = await storeLogin(server.origin, stored)
    await AuthStatus.run(['--state-dir', stateDirectory, '--api-url', server.origin, '--verify'], {
      root: process.cwd(),
    })
    expect(output(stdoutSpy)).toContain('expires=2026-12-02T15:34:56.000Z')
    expect(output(stdoutSpy)).not.toContain(`expires=${stored}`)
  })

  it('reports an unparsable server expiry instead of silently keeping the stored one', async () => {
    const server = await serveIdentity(bearerActor('not-a-timestamp'))
    const stateDirectory = await storeLogin(server.origin, null)
    await AuthStatus.run(['--state-dir', stateDirectory, '--api-url', server.origin, '--verify'], {
      root: process.cwd(),
    })
    expect(output(stderrSpy)).toContain('ISO-8601')
    expect(output(stdoutSpy)).not.toContain('Logged in')
    expect(process.exitCode).toBe(1)
  })

  it('reports a 401 as not logged in and clears the refused credential', async () => {
    // The Worker answers refusals flat (`refusalJson`). The authenticated
    // transport treats a 401 on the presented token as proof the login is
    // dead: it clears the stored credential and raises `LoginRequiredError`,
    // so `--verify` never prints the contradicted stored facts.
    const server = await serveIdentity(
      {
        code: 'AUTH_REFUSED',
        message: 'server wording that must not be shown',
        nextStep: 'server next step that must not be shown',
        reasonCode: 'auth_token_invalid',
        requestId: 'req_123456abcdef',
        retryable: false,
      },
      401,
      { 'content-type': 'application/json', 'www-authenticate': 'Bearer' },
    )
    const stateDirectory = await storeLogin(server.origin, null)
    await AuthStatus.run(['--state-dir', stateDirectory, '--api-url', server.origin, '--verify'], {
      root: process.cwd(),
    })
    const error = output(stderrSpy)
    expect(error).toContain('Authentication is required')
    expect(error).toContain('ocbox auth login')
    expect(error).not.toContain('server wording')
    expect(output(stdoutSpy)).not.toContain('Logged in')
    expect(process.exitCode).toBe(1)
    expect(await createCredentialStore().get(defaultCredentialKey())).toBeNull()
  })

  it('is local by default: no identity request and the stored facts are printed', async () => {
    const server = await serveIdentity(bearerActor('2026-12-02T15:34:56.000Z'))
    const stateDirectory = await storeLogin(server.origin, null)
    await AuthStatus.run(['--state-dir', stateDirectory], { root: process.cwd() })
    expect(server.identityRequests()).toBe(0)
    expect(output(stdoutSpy)).toContain('expires=unknown')
    expect(process.exitCode).toBe(0)
  })

  it('keeps the stored facts only when the check never reached an answer', async () => {
    const requestId = newRequestId()
    // Offline, timed out or cancelled: the transport raises these before any
    // HTTP status exists, so they prove nothing about the token.
    expect(
      isIdentityCheckUnavailable(
        new OcboxError({ code: 'PROVIDER_UNAVAILABLE', message: 'unreachable', requestId }),
      ),
    ).toBe(true)
    expect(
      isIdentityCheckUnavailable(
        new OcboxError({ code: 'PROVIDER_TIMEOUT', message: 'timed out', requestId }),
      ),
    ).toBe(true)
    expect(
      isIdentityCheckUnavailable(
        new OcboxError({ code: 'OPERATION_CANCELLED', message: 'cancelled', requestId }),
      ),
    ).toBe(true)
    // An answered refusal and an unreadable body are facts about the session.
    expect(
      isIdentityCheckUnavailable(
        new OcboxError({ code: 'AUTH_REQUIRED', message: 'refused', requestId }),
      ),
    ).toBe(false)
    expect(isIdentityCheckUnavailable(new UnreadableIdentityError())).toBe(false)
    expect(isIdentityCheckUnavailable(new Error('something else'))).toBe(false)
  })
})
