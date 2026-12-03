import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SCOPES } from '../../src/auth/config.js'
import AuthLogin from '../../src/commands/auth/login.js'

/**
 * `ocbox auth login` still succeeds when the account cannot be confirmed: the
 * one `/v1/me` read with the new token fails (here a 401), so the metadata
 * commits without a subject and the next hosted command must read the identity
 * itself, which needs the network. The command must say that once on stderr in
 * the human mode, and must not fail the login.
 */
const originalEnvironment = { ...process.env }
const roots: string[] = []
const servers: Array<() => Promise<void>> = []
let root: string
let stdoutSpy: ReturnType<typeof vi.spyOn>
let stderrSpy: ReturnType<typeof vi.spyOn>

const CODE = 'authorization-code-value-'.padEnd(40, 'x')
const ACCESS_TOKEN = 'access-token-value-'.padEnd(48, 'a')
const REFRESH_TOKEN = 'refresh-token-value-'.padEnd(48, 'r')
const NOTICE =
  'The login worked, but the account could not be confirmed, so the next command needs the network.'

function output(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => String(call[0])).join('')
}

/** True when the protected-file credential store holds a login. */
function hasCredentialFile(): boolean {
  // The store sits under the platform state directory: XDG_STATE_HOME/ocbox on
  // Linux, Application Support/OpenCloudBox on macOS, and
  // LOCALAPPDATA/OpenCloudBox/Credentials on Windows. Every one of those roots
  // is prepared in `beforeEach`.
  const candidates = [
    join(root, 'state-home', 'ocbox', 'credentials'),
    join(root, 'home', 'Library', 'Application Support', 'OpenCloudBox', 'credentials'),
    join(root, 'localappdata', 'OpenCloudBox', 'Credentials'),
  ]
  return candidates.some(
    (directory) =>
      existsSync(directory) && readdirSync(directory).some((name) => name.endsWith('.json')),
  )
}

/** Answers the callback of an authorization URL printed to stdout. */
function completeFrom(url: string): void {
  const parsed = new URL(url)
  const redirectUri = parsed.searchParams.get('redirect_uri') ?? ''
  const state = parsed.searchParams.get('state') ?? ''
  const callback = new URL(redirectUri)
  void fetch(
    `${callback.origin}${callback.pathname}?code=${CODE}&state=${encodeURIComponent(state)}`,
  ).catch(() => undefined)
}

/** A loopback API: the token exchange succeeds, `/v1/me` answers `identity`. */
async function serveApi(identity: number): Promise<string> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (request.method === 'GET' && url.pathname === '/v1/me') {
        response.writeHead(identity, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ code: 'AUTH_REFUSED', reasonCode: 'auth_token_invalid' }))
        return
      }
      if (request.method === 'POST' && url.pathname === '/v1/auth/oauth2/token') {
        const body = new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
        if (body.get('grant_type') === 'authorization_code') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({
              access_token: ACCESS_TOKEN,
              expires_in: 900,
              refresh_token: REFRESH_TOKEN,
              scope: DEFAULT_SCOPES.join(' '),
              token_type: 'Bearer',
            }),
          )
          return
        }
      }
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end('{}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  servers.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      ),
  )
  return origin
}

/** Runs the command with its stdout captured, completing the printed URL. */
async function runLogin(origin: string, extra: readonly string[] = []): Promise<void> {
  stdoutSpy.mockImplementation((chunk: unknown) => {
    // The manual-open flow prints the authorization URL; answering it here is
    // the browser the command is waiting for.
    const match = /(https?:\/\/127\.0\.0\.1:\d+\/[^\s]*)/.exec(String(chunk))
    if (match !== null) completeFrom(match[1] as string)
    return true
  })
  // `Command.run` passes argv straight to the command, which is already the
  // `auth login` command, so only its flags are given.
  await AuthLogin.run(
    ['--no-browser', '--api-url', origin, '--state-dir', join(root, 'state'), ...extra],
    { root: process.cwd() },
  )
}

beforeEach(async () => {
  process.exitCode = 0
  root = await mkdtemp(join(tmpdir(), 'ocbox-auth-login-notice-'))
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
  process.exitCode = 0
  for (const name of Object.keys(process.env)) {
    if (!(name in originalEnvironment)) delete process.env[name]
  }
  Object.assign(process.env, originalEnvironment)
  await Promise.all(servers.splice(0).map((close) => close()))
  await Promise.all(
    roots.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
  )
})

describe('auth login notice for an unconfirmed account', () => {
  it('prints one stderr notice and exits 0 when /v1/me refuses the new token', async () => {
    const origin = await serveApi(401)
    await runLogin(origin)
    expect(process.exitCode).toBe(0)
    expect(output(stdoutSpy)).toContain('Logged in')
    const stderr = output(stderrSpy)
    expect(stderr).toContain(NOTICE)
    // One line, exactly once: the login worked, and the notice is guidance.
    expect(stderr.split('\n').filter((line) => line === NOTICE)).toHaveLength(1)
    const metadata = JSON.parse(await readFile(join(root, 'state', 'auth.json'), 'utf8')) as {
      subject?: string
    }
    expect(metadata.subject).toBeUndefined()
    // The login itself committed: the credential exists and `auth status`
    // would report a signed-in session, with the next command resolving the
    // account from `/v1/me`.
    expect(hasCredentialFile()).toBe(true)
  })

  it('keeps stderr clean for structured output, which needs no human notice', async () => {
    const origin = await serveApi(401)
    await runLogin(origin, ['--json'])
    expect(process.exitCode).toBe(0)
    expect(output(stdoutSpy)).toContain('"loggedIn": true')
    expect(output(stderrSpy)).not.toContain(NOTICE)
  })
})
