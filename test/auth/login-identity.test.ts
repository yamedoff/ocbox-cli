import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SCOPES } from '../../src/auth/config.js'
import { startLoopbackListener } from '../../src/auth/loopback.js'
import type { FetchPort } from '../../src/auth/ports.js'
import { createAuthSessionService, resolveAuthEndpoints } from '../../src/auth/runtime.js'
import { OcboxError } from '../../src/errors/index.js'
import { MemoryCredentialStore } from './doubles.js'

/**
 * `ocbox auth login` reads `/v1/me` once with the fresh token to record the
 * account subject. That read must never keep the login alive past the hosted
 * deadline, must stop at Ctrl+C, and must never fail a login: a hung server, a
 * cancel, or a subject the metadata guards refuse all leave the login
 * committed and the metadata subjectless, exactly as before the read existed.
 */

const CODE = 'authorization-code-value-'.padEnd(40, 'x')
const ACCESS_TOKEN = 'access-token-value-'.padEnd(48, 'a')
const REFRESH_TOKEN = 'refresh-token-value-'.padEnd(48, 'r')
const ISSUER = 'https://api.example.test'

function tokenAnswer(): Response {
  return new Response(
    JSON.stringify({
      access_token: ACCESS_TOKEN,
      expires_in: 900,
      refresh_token: REFRESH_TOKEN,
      scope: DEFAULT_SCOPES.join(' '),
      token_type: 'Bearer',
    }),
    { headers: { 'content-type': 'application/json' }, status: 200 },
  )
}

function meAnswer(subject: string): Response {
  return new Response(
    JSON.stringify({
      actor: {
        clientId: 'ocb_cli',
        email: 'person@example.test',
        role: 'user',
        scopes: [...DEFAULT_SCOPES],
        userId: subject,
        via: 'bearer',
      },
    }),
    { headers: { 'content-type': 'application/json' }, status: 200 },
  )
}

/** A fetch that never answers until the request's own signal aborts it. */
function hungUntilAborted(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new DOMException('The operation was aborted', 'AbortError'))
      return
    }
    signal?.addEventListener(
      'abort',
      () => reject(new DOMException('The operation was aborted', 'AbortError')),
      { once: true },
    )
  })
}

function sendCallback(redirectUri: string, code: string, state: string): Promise<void> {
  const url = new URL(redirectUri)
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: url.hostname,
        method: 'GET',
        path: `/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
        port: Number(url.port),
      },
      (response) => {
        response.resume()
        response.on('end', () => resolve())
      },
    )
    request.on('error', reject)
    request.end()
  })
}

function completingLogin(): {
  onAuthorizationUrl: (url: string) => void
} {
  return {
    onAuthorizationUrl: (url: string) => {
      const parsed = new URL(url)
      const redirectUri = parsed.searchParams.get('redirect_uri') ?? ''
      const state = parsed.searchParams.get('state') ?? ''
      setTimeout(() => void sendCallback(redirectUri, CODE, state), 5)
    },
  }
}

/** Rejects instead of letting a hung login consume the whole test budget. */
async function within<Value>(
  promise: Promise<Value>,
  milliseconds: number,
  label: string,
): Promise<Value> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(label)), milliseconds)
      timer.unref?.()
    }),
  ])
}

interface LoginHarness {
  readonly service: ReturnType<typeof createAuthSessionService>
  readonly credentials: MemoryCredentialStore
  readonly stateDirectory: string
  readonly identityRequests: Array<{ headers: Headers; signal: AbortSignal | null }>
}

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function harness(
  identity: (signal: AbortSignal | null) => Promise<Response>,
  options: { httpTimeoutMilliseconds?: number } = {},
): Promise<LoginHarness> {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'ocbox-login-identity-'))
  directories.push(stateDirectory)
  const credentials = new MemoryCredentialStore()
  const identityRequests: LoginHarness['identityRequests'] = []
  const fetchPort: FetchPort = (input, init) => {
    const url = String(input)
    if (url.endsWith('/v1/auth/oauth2/token')) return Promise.resolve(tokenAnswer())
    if (url.endsWith('/v1/me')) {
      identityRequests.push({
        headers: new Headers(init?.headers),
        signal: init?.signal ?? null,
      })
      return identity(init?.signal ?? null)
    }
    return Promise.reject(new Error(`unexpected request to ${url}`))
  }
  const service = createAuthSessionService({
    browser: { open: () => Promise.resolve(false) },
    credentialStore: credentials,
    endpoints: resolveAuthEndpoints({ 'api-url': ISSUER }, {}),
    fetch: fetchPort,
    flags: { 'api-url': ISSUER, 'state-dir': stateDirectory },
    listenerFactory: startLoopbackListener,
    ...options,
  })
  return { credentials, identityRequests, service, stateDirectory }
}

async function storedMetadata(stateDirectory: string): Promise<{ subject?: string }> {
  return JSON.parse(await readFile(join(stateDirectory, 'auth.json'), 'utf8')) as {
    subject?: string
  }
}

describe('the login identity read', () => {
  it('ends within the deadline when /v1/me never answers, and logs in without a subject', async () => {
    const h = await harness((signal) => hungUntilAborted(signal), {
      httpTimeoutMilliseconds: 150,
    })
    const started = Date.now()
    const result = await within(
      h.service.login({ ...completingLogin(), openBrowser: false }),
      5_000,
      'login hung on the identity read past its deadline',
    )
    const elapsed = Date.now() - started
    expect(result.loggedIn).toBe(true)
    // Far below the production 30 s transport deadline: the read has its own.
    expect(elapsed).toBeLessThan(3_000)
    expect(h.identityRequests).toHaveLength(1)
    // The read carried a deadline signal, so a hung socket cannot outlive it.
    expect(h.identityRequests[0]?.signal).not.toBeNull()
    // The login still committed exactly as before, just without a subject.
    expect(h.credentials.sets).toHaveLength(1)
    expect(h.credentials.sets[0]?.accessToken).toBe(ACCESS_TOKEN)
    expect((await storedMetadata(h.stateDirectory)).subject).toBeUndefined()
    // The view says so, so `ocbox auth login` can print its one-line notice
    // that the next command will need the network.
    expect(result.accountUnconfirmed).toBe(true)
  })

  it('cancels the login when Ctrl+C arrives during the identity read', async () => {
    const controller = new AbortController()
    const credentials = new MemoryCredentialStore()
    const stateDirectory = await mkdtemp(join(tmpdir(), 'ocbox-login-cancel-'))
    directories.push(stateDirectory)
    const fetchPort: FetchPort = (input, init) => {
      const url = String(input)
      if (url.endsWith('/v1/auth/oauth2/token')) return Promise.resolve(tokenAnswer())
      if (url.endsWith('/v1/me')) {
        // The login's own signal reaches the read; abort once it is in flight.
        setTimeout(() => controller.abort(), 20)
        return hungUntilAborted(init?.signal)
      }
      return Promise.reject(new Error(`unexpected request to ${url}`))
    }
    const service = createAuthSessionService({
      browser: { open: () => Promise.resolve(false) },
      credentialStore: credentials,
      endpoints: resolveAuthEndpoints({ 'api-url': ISSUER }, {}),
      fetch: fetchPort,
      flags: { 'api-url': ISSUER, 'state-dir': stateDirectory },
      listenerFactory: startLoopbackListener,
    })
    const outcome = await within(
      service.login({ ...completingLogin(), openBrowser: false, signal: controller.signal }).then(
        () => 'logged-in',
        (error: unknown) => error,
      ),
      5_000,
      'login hung after Ctrl+C during the identity read',
    )
    expect(outcome).toBeInstanceOf(OcboxError)
    expect((outcome as OcboxError).code).toBe('OPERATION_CANCELLED')
    // Nothing was committed after the cancellation.
    expect(credentials.sets).toHaveLength(0)
    await expect(stat(join(stateDirectory, 'auth.json'))).rejects.toThrow()
  })

  it('commits the login without a subject the metadata guards would refuse', async () => {
    // A server user id shaped like a local path is refused by the metadata
    // safety guard. It must never fail the login; the login commits without it
    // and the account resolver reads /v1/me later, as it did before caching.
    for (const subject of ['/root/admin', 'C:/root/admin']) {
      const h = await harness(() => Promise.resolve(meAnswer(subject)))
      const result = await within(
        h.service.login({ ...completingLogin(), openBrowser: false }),
        5_000,
        `login hung for subject ${subject}`,
      )
      expect(result.loggedIn, subject).toBe(true)
      expect(result.accountUnconfirmed, subject).toBe(true)
      expect(h.credentials.sets, subject).toHaveLength(1)
      expect((await storedMetadata(h.stateDirectory)).subject, subject).toBeUndefined()
    }
  })

  it('keeps a subject that merely contains a slash', async () => {
    // The guards refuse local paths, not every slash: an opaque server id like
    // `user/42` is persisted so the next command needs no network call.
    const h = await harness(() => Promise.resolve(meAnswer('user/42')))
    const result = await within(
      h.service.login({ ...completingLogin(), openBrowser: false }),
      5_000,
      'login hung for a relative-path subject',
    )
    expect(result.loggedIn).toBe(true)
    expect(result.accountUnconfirmed).toBe(false)
    expect((await storedMetadata(h.stateDirectory)).subject).toBe('user/42')
  })
})
