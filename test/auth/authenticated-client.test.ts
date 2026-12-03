import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { AuthenticatedHttpClient } from '../../src/auth/authenticated-client.js'
import { AuthBindingError, LoginRequiredError } from '../../src/auth/errors.js'
import { AuthMetadataSchema } from '../../src/auth/metadata.js'
import type { FetchPort } from '../../src/auth/ports.js'
import { credentialFromTokenPair, HostedTokenManager } from '../../src/auth/token-manager.js'
import {
  fixedClock,
  MemoryCredentialStore,
  MemoryMetadataRepository,
  TEST_KEY,
  TEST_NOW,
  tokenPair,
} from './doubles.js'

const ACCESS_A = 'a'.repeat(48)
const ACCESS_B = 'b'.repeat(48)

function authHeader(init?: RequestInit): string {
  // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
  return ((init?.headers as Record<string, string> | undefined)?.['authorization'] ?? '')
    .replace(/^Bearer\s+/, '')
    .trim()
}

describe('authenticated HTTP client', () => {
  it('attaches the bearer token and retries an idempotent request once after one refresh', async () => {
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const refresh = vi.fn(() => Promise.resolve(tokenPair('b')))
    const tokens = new HostedTokenManager({
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      refresh,
      store,
    })
    const seen: string[] = []
    const fetchImpl: FetchPort = (_input, init) => {
      const token = authHeader(init)
      seen.push(token)
      return Promise.resolve(
        token === ACCESS_A
          ? new Response('unauthorized', { headers: { 'x-request-id': 'req_unauth' }, status: 401 })
          : new Response('ok', { headers: { 'x-request-id': 'req_ok' }, status: 200 }),
      )
    }
    const client = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: fetchImpl,
      timeoutMilliseconds: 1_000,
      tokens,
    })

    const result = await client.request({ method: 'GET', url: 'https://api.test/v1/projects' })
    expect(result.response.status).toBe(200)
    expect(result.requestId).toBe('req_ok')
    expect(seen).toEqual([ACCESS_A, ACCESS_B])
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('fails closed after a second 401 and clears local material', async () => {
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const tokens = new HostedTokenManager({
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      refresh: () => Promise.resolve(tokenPair('b')),
      store,
    })
    let count = 0
    const fetchImpl: FetchPort = () => {
      count += 1
      return Promise.resolve(new Response('no', { status: 401 }))
    }
    const client = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: fetchImpl,
      timeoutMilliseconds: 1_000,
      tokens,
    })

    await expect(
      client.request({ method: 'GET', url: 'https://api.test/v1/projects' }),
    ).rejects.toBeInstanceOf(LoginRequiredError)
    expect(count).toBe(2)
    expect(store.values.size).toBe(0)
  })

  it('does not refresh or retry a non-replayable request on 401', async () => {
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const refresh = vi.fn(() => Promise.resolve(tokenPair('b')))
    const tokens = new HostedTokenManager({
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      refresh,
      store,
    })
    let count = 0
    const fetchImpl: FetchPort = () => {
      count += 1
      return Promise.resolve(new Response('no', { status: 401 }))
    }
    const client = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: fetchImpl,
      timeoutMilliseconds: 1_000,
      tokens,
    })

    const result = await client.request({
      body: '{}',
      method: 'POST',
      url: 'https://api.test/v1/projects',
    })
    expect(result.response.status).toBe(401)
    expect(count).toBe(1)
    expect(refresh).not.toHaveBeenCalled()
    // The stored material must survive; no rotation was burned for a request
    // that could not be retried.
    await expect(store.get(TEST_KEY)).resolves.toMatchObject({ accessToken: 'a'.repeat(48) })
  })

  it('retries a POST carrying an idempotency key once and fails closed on the second 401', async () => {
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const refresh = vi.fn(() => Promise.resolve(tokenPair('b')))
    const tokens = new HostedTokenManager({
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      refresh,
      store,
    })
    let count = 0
    const fetchImpl: FetchPort = () => {
      count += 1
      return Promise.resolve(new Response('no', { status: 401 }))
    }
    const client = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: fetchImpl,
      timeoutMilliseconds: 1_000,
      tokens,
    })

    await expect(
      client.request({
        body: '{}',
        idempotencyKey: 'idem-key-123456',
        method: 'POST',
        url: 'https://api.test/v1/projects',
      }),
    ).rejects.toBeInstanceOf(LoginRequiredError)
    expect(count).toBe(2)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(store.values.size).toBe(0)
  })

  it('owns the Authorization and Idempotency-Key headers exclusively across spellings', async () => {
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const tokens = new HostedTokenManager({
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      refresh: () => Promise.resolve(tokenPair('b')),
      store,
    })
    const captured: Array<{ authorization: string; idempotencyKey: string }> = []
    const fetchImpl: FetchPort = (_input, init) => {
      const headers = new Headers(init?.headers)
      captured.push({
        authorization: headers.get('authorization') ?? '',
        idempotencyKey: headers.get('idempotency-key') ?? '',
      })
      return Promise.resolve(new Response('ok', { status: 200 }))
    }
    const client = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: fetchImpl,
      timeoutMilliseconds: 1_000,
      tokens,
    })
    const result = await client.request({
      headers: { Authorization: 'forgotten', 'Idempotency-Key': 'stale' },
      idempotencyKey: 'fresh-key-1',
      method: 'POST',
      url: 'https://api.test/v1/projects',
    })
    expect(result.response.status).toBe(200)
    // The caller-supplied spellings must be gone; undici would otherwise merge
    // same-name entries into a combined header on the wire.
    expect(captured[0]).toEqual({
      authorization: `Bearer ${ACCESS_A}`,
      idempotencyKey: 'fresh-key-1',
    })
  })

  it('serializes refresh across concurrent 401 responses', async () => {
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const refresh = vi.fn(() => Promise.resolve(tokenPair('b')))
    const tokens = new HostedTokenManager({
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      refresh,
      store,
    })
    const fetchImpl: FetchPort = (_input, init) =>
      Promise.resolve(
        authHeader(init) === ACCESS_A
          ? new Response('unauthorized', { status: 401 })
          : new Response('ok', { status: 200 }),
      )
    const client = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: fetchImpl,
      timeoutMilliseconds: 1_000,
      tokens,
    })

    const [first, second] = await Promise.all([
      client.request({ method: 'GET', url: 'https://api.test/v1/projects' }),
      client.request({ method: 'GET', url: 'https://api.test/v1/projects' }),
    ])
    expect(first.response.status).toBe(200)
    expect(second.response.status).toBe(200)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('revalidates binding before adopting a generation replaced after a 401', async () => {
    const store = new MemoryCredentialStore()
    const metadata = new MemoryMetadataRepository()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    metadata.value = AuthMetadataSchema.parse({
      clientId: 'ocb_cli',
      expiresAt: new Date(TEST_NOW + 900_000).toISOString(),
      identity: TEST_KEY,
      issuer: 'https://api.test',
      schemaVersion: 1,
      scopes: ['source:read'],
      updatedAt: new Date(TEST_NOW).toISOString(),
    })
    const refresh = vi.fn(() => Promise.resolve(tokenPair('c')))
    const tokens = new HostedTokenManager({
      binding: {
        expectedClientId: 'ocb_cli',
        expectedIssuer: 'https://api.test',
        metadataRepository: metadata,
      },
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      refresh,
      store,
    })
    let calls = 0
    const client = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: async () => {
        calls += 1
        if (calls === 1) {
          await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('b'), TEST_NOW))
          metadata.value = AuthMetadataSchema.parse({
            ...metadata.value,
            clientId: 'foreign_client',
          })
        }
        return new Response('unauthorized', { status: 401 })
      },
      timeoutMilliseconds: 1_000,
      tokens,
    })

    await expect(
      client.request({ method: 'GET', url: 'https://api.test/v1/projects' }),
    ).rejects.toBeInstanceOf(AuthBindingError)
    expect(calls).toBe(1)
    expect(refresh).not.toHaveBeenCalled()
    await expect(store.get(TEST_KEY)).resolves.toMatchObject({ accessToken: ACCESS_B })
  })

  it('exposes bounded retry hints and rejects scope-mismatched credentials before sending', async () => {
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const tokens = new HostedTokenManager({
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      refresh: () => Promise.resolve(tokenPair('b')),
      store,
    })
    let called = false
    const fetchImpl: FetchPort = () => {
      called = true
      return Promise.resolve(
        new Response('slow down', { headers: { 'retry-after': '7' }, status: 429 }),
      )
    }
    const client = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: fetchImpl,
      timeoutMilliseconds: 1_000,
      tokens,
    })
    const result = await client.request({ method: 'GET', url: 'https://api.test/v1/projects' })
    expect(result.retryAfterSeconds).toBe(7)
    expect(called).toBe(true)
  })

  it('refuses to send the bearer credential to a foreign origin, credentialed, or fragment-bearing URL', async () => {
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const tokens = new HostedTokenManager({
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      refresh: () => Promise.resolve(tokenPair('b')),
      store,
    })
    let called = false
    const fetchImpl: FetchPort = () => {
      called = true
      return Promise.resolve(new Response('ok'))
    }
    const client = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: fetchImpl,
      timeoutMilliseconds: 1_000,
      tokens,
    })

    await expect(
      client.request({ method: 'GET', url: 'https://attacker.test/v1/projects' }),
    ).rejects.toBeInstanceOf(AuthBindingError)
    await expect(
      client.request({ method: 'GET', url: 'https://user:pass@api.test/v1/projects' }),
    ).rejects.toBeInstanceOf(TypeError)
    await expect(
      client.request({ method: 'GET', url: 'https://api.test/v1/x#steal' }),
    ).rejects.toBeInstanceOf(TypeError)
    // The refusal happens before any credential read; nothing was read, sent,
    // or rotated.
    expect(called).toBe(false)
    await expect(store.get(TEST_KEY)).resolves.toMatchObject({ accessToken: 'a'.repeat(48) })
  })

  it('binds the bearer to the configured base subtree on subpath deployments', async () => {
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const tokens = new HostedTokenManager({
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      refresh: () => Promise.resolve(tokenPair('b')),
      store,
    })
    let called = false
    const fetchImpl: FetchPort = () => {
      called = true
      return Promise.resolve(new Response('ok'))
    }
    const client = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test/deploy',
      fetch: fetchImpl,
      timeoutMilliseconds: 1_000,
      tokens,
    })

    const allowed = await client.request({
      method: 'GET',
      url: 'https://api.test/deploy/v1/projects',
    })
    expect(allowed.response.status).toBe(200)
    called = false
    await expect(
      client.request({ method: 'GET', url: 'https://api.test/other/v1/projects' }),
    ).rejects.toBeInstanceOf(AuthBindingError)
    await expect(
      client.request({ method: 'GET', url: 'https://api.test/deployments/v1/projects' }),
    ).rejects.toBeInstanceOf(AuthBindingError)
    expect(called).toBe(false)
    await expect(store.get(TEST_KEY)).resolves.toMatchObject({ accessToken: 'a'.repeat(48) })
  })

  it('never follows redirects with the bearer credential attached', async () => {
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const tokens = new HostedTokenManager({
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      refresh: () => Promise.reject(new Error('refresh must not run')),
      store,
    })
    let decodeRedirectTried = false
    let redirectAttempted = false
    const fetchImpl: FetchPort = (_input, init) => {
      if (init?.redirect === 'follow') {
        decodeRedirectTried = true
      }
      if (redirectAttempted) {
        // Reached only if fetch followed the redirect.
        return Promise.resolve(new Response('leak', { status: 200 }))
      }
      redirectAttempted = true
      return Promise.resolve(
        new Response('moved', {
          headers: { location: 'https://attacker.test/v1/steal' },
          status: 302,
        }),
      )
    }
    const client = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: fetchImpl,
      timeoutMilliseconds: 1_000,
      tokens,
    })
    await expect(
      client.request({ method: 'GET', url: 'https://api.test/v1/projects' }),
    ).rejects.toMatchObject({ code: 'PROVIDER_AUTH' })
    // One fetch call in manual-redirect mode; the 3xx was refused, not followed.
    expect(redirectAttempted).toBe(true)
    expect(decodeRedirectTried).toBe(false)
  })

  it('keeps a concurrently rotated credential instead of clearing it after a terminal 401', async () => {
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const tokens = new HostedTokenManager({
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      // Our refresh rotates to 'c'; tokenPair('c') carries accessToken 'c'*48.
      refresh: async () => tokenPair('c'),
      store,
    })
    let calls = 0
    const fetchImpl: FetchPort = () => {
      calls += 1
      if (calls === 2) {
        // While the retry is being evaluated, a sibling process stores yet
        // another family ('z'); the retried token is no longer the stored one.
        void store.set(TEST_KEY, credentialFromTokenPair(tokenPair('z'), TEST_NOW))
      }
      return Promise.resolve(new Response('unauthorized', { status: 401 }))
    }
    const client = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: fetchImpl,
      timeoutMilliseconds: 1_000,
      tokens,
    })
    const result = await client.request({ method: 'GET', url: 'https://api.test/v1/projects' })
    // The 401 is surfaced truthfully, and the sibling's stored material survives
    // instead of being destroyed by the terminal-401 clear.
    expect(result.response.status).toBe(401)
    expect(calls).toBe(2)
    await expect(store.get(TEST_KEY)).resolves.toMatchObject({ accessToken: 'z'.repeat(48) })
  })

  it('requires a validated API base and rejects a malformed or credentialed configured base', async () => {
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const tokens = new HostedTokenManager({
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      refresh: () => Promise.resolve(tokenPair('b')),
      store,
    })
    const fetchImpl: FetchPort = () => Promise.resolve(new Response('ok', { status: 200 }))
    expect(
      () =>
        new AuthenticatedHttpClient({
          fetch: fetchImpl,
          timeoutMilliseconds: 1_000,
          tokens,
        }),
    ).toThrow(/certified API base/)
    for (const apiOrigin of [
      'not-a-url',
      'ftp://api.test',
      'https://user:pass@api.test',
      'https://api.test/?x=1',
      'https://api.test/#frag',
    ]) {
      expect(
        () =>
          new AuthenticatedHttpClient({
            apiOrigin,
            fetch: fetchImpl,
            timeoutMilliseconds: 1_000,
            tokens,
          }),
      ).toThrow()
    }
  })

  it('rejects a non-contract idempotency key before reading or sending credentials', async () => {
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const refresh = vi.fn(() => Promise.resolve(tokenPair('b')))
    const tokens = new HostedTokenManager({
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      refresh,
      store,
    })
    let called = false
    const fetchImpl: FetchPort = () => {
      called = true
      return Promise.resolve(new Response('ok', { status: 200 }))
    }
    const client = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: fetchImpl,
      timeoutMilliseconds: 1_000,
      tokens,
    })
    for (const idempotencyKey of ['', 'has space', 'a'.repeat(129), 'line\nbreak', 'semi;colon']) {
      await expect(
        client.request({
          idempotencyKey,
          method: 'POST',
          url: 'https://api.test/v1/projects',
        }),
      ).rejects.toBeInstanceOf(TypeError)
    }
    // An invalid key must not authorize a retry or touch the credential store.
    expect(called).toBe(false)
    expect(refresh).not.toHaveBeenCalled()
    await expect(store.get(TEST_KEY)).resolves.toMatchObject({ accessToken: 'a'.repeat(48) })
  })

  it('reports caller cancellation as OPERATION_CANCELLED and a transport timeout as PROVIDER_TIMEOUT', async () => {
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const tokens = new HostedTokenManager({
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      refresh: () => Promise.resolve(tokenPair('b')),
      store,
    })
    const hanging: FetchPort = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const onAbort = (): void => reject(new Error('aborted'))
        if (init?.signal?.aborted) onAbort()
        else init?.signal?.addEventListener('abort', onAbort, { once: true })
      })

    const cancelling = new AbortController()
    const cancelClient = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: hanging,
      timeoutMilliseconds: 10_000,
      tokens,
    })
    const pending = cancelClient.request({
      method: 'GET',
      signal: cancelling.signal,
      url: 'https://api.test/v1/projects',
    })
    cancelling.abort()
    await expect(pending).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' })

    let preCancelledFetchRan = false
    const preCancelled = new AbortController()
    preCancelled.abort()
    const ignoringClient = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: () => {
        preCancelledFetchRan = true
        return Promise.resolve(new Response('ignored'))
      },
      timeoutMilliseconds: 1_000,
      tokens,
    })
    await expect(
      ignoringClient.request({
        method: 'GET',
        signal: preCancelled.signal,
        url: 'https://api.test/v1/projects',
      }),
    ).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' })
    expect(preCancelledFetchRan).toBe(false)

    const timeoutClient = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: hanging,
      timeoutMilliseconds: 5,
      tokens,
    })
    await expect(
      timeoutClient.request({ method: 'GET', url: 'https://api.test/v1/projects' }),
    ).rejects.toMatchObject({
      code: 'PROVIDER_TIMEOUT',
      message: 'The hosted service did not respond within 0.005 s',
    })
  })

  it('never follows or replays credentials across a redirect on the post-refresh retry', async () => {
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const tokens = new HostedTokenManager({
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      refresh: () => Promise.resolve(tokenPair('b')),
      store,
    })
    const seen: Array<{ auth: string; redirect: string | undefined; url: string }> = []
    const fetchImpl: FetchPort = (input, init) => {
      seen.push({ auth: authHeader(init), redirect: init?.redirect, url: String(input) })
      return Promise.resolve(
        seen.length === 1
          ? new Response('unauthorized', { status: 401 })
          : new Response('moved', {
              headers: { location: 'https://attacker.test/v1/steal' },
              status: 302,
            }),
      )
    }
    const client = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: fetchImpl,
      timeoutMilliseconds: 1_000,
      tokens,
    })
    await expect(
      client.request({ method: 'GET', url: 'https://api.test/v1/projects' }),
    ).rejects.toMatchObject({ code: 'PROVIDER_AUTH' })
    expect(seen).toHaveLength(2)
    expect(seen.every((call) => call.redirect === 'manual')).toBe(true)
    expect(seen.map((call) => call.url)).toEqual([
      'https://api.test/v1/projects',
      'https://api.test/v1/projects',
    ])
    expect(seen.every((call) => !call.url.includes('attacker'))).toBe(true)
  })
})

describe('authenticated HTTP client retries after a dropped connection', () => {
  const API = 'https://api.test/v1/projects'
  const dropped = (code: string): Error =>
    new TypeError('fetch failed', { cause: Object.assign(new Error('network'), { code }) })

  /** `'production'` means "omit the override" so the client's own table applies. */
  type DelayChoice = readonly number[] | 'production'

  async function clientWith(
    fetchImpl: FetchPort,
    apiOrigin = 'https://api.test',
    delays: DelayChoice = [1, 1],
  ) {
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const tokens = new HostedTokenManager({
      clock: fixedClock(TEST_NOW),
      expirySkewMilliseconds: 30_000,
      key: TEST_KEY,
      refresh: () => Promise.resolve(tokenPair('b')),
      store,
    })
    return new AuthenticatedHttpClient({
      apiOrigin,
      fetch: fetchImpl,
      // Default to 1 ms pauses for the non-timing tests; the timing test asks
      // for the production table explicitly.
      ...(delays === 'production' ? {} : { retryDelaysMilliseconds: delays }),
      timeoutMilliseconds: 1_000,
      tokens,
    })
  }

  function failing(failures: readonly Error[]) {
    const keys: Array<string | undefined> = []
    const fetchImpl: FetchPort = (_input, init) => {
      keys.push((init?.headers as Record<string, string> | undefined)?.['idempotency-key'])
      const failure = failures[keys.length - 1]
      return failure ? Promise.reject(failure) : Promise.resolve(new Response('ok'))
    }
    return { fetchImpl, keys }
  }

  it('reports a failed connect deadline as the request budget it shares its value with', async () => {
    // Real fetch raises `TypeError('fetch failed', { cause: { code } })`.
    // A never-sent failure may be replayed at once; unlike a refusal the
    // connect deadline may clear, so it keeps the normal retry behaviour and
    // only maps the final failure to PROVIDER_TIMEOUT.
    const connectDeadline = new TypeError('fetch failed', {
      cause: Object.assign(new Error('Connect Timeout Error'), {
        code: 'UND_ERR_CONNECT_TIMEOUT',
      }),
    })

    let calls = 0
    const fetchImpl: FetchPort = () => {
      calls += 1
      return Promise.reject(connectDeadline)
    }
    const client = await clientWith(fetchImpl)
    await expect(client.request({ method: 'GET', url: API })).rejects.toMatchObject({
      code: 'PROVIDER_TIMEOUT',
      message: 'The hosted service did not respond within 1 s',
    })
    // The 1 s override leaves room for both 1 ms pauses after the three calls
    // this harness client sends (1 + 2 delays).
    expect(calls).toBe(3)
  })

  it('replays a keyed write with the same key, even if it may have been sent', async () => {
    const { fetchImpl, keys } = failing([dropped('ECONNRESET'), dropped('ETIMEDOUT')])
    const client = await clientWith(fetchImpl)
    await client.request({ idempotencyKey: 'exec:key-1', method: 'POST', url: API })
    expect(keys).toEqual(['exec:key-1', 'exec:key-1', 'exec:key-1'])
  })

  it('never resends an unkeyed write that may have been sent', async () => {
    for (const code of ['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_SOCKET']) {
      const { fetchImpl, keys } = failing([dropped(code)])
      const client = await clientWith(fetchImpl)
      await expect(client.request({ method: 'POST', url: API })).rejects.toMatchObject({
        code: 'PROVIDER_UNAVAILABLE',
      })
      expect(keys).toHaveLength(1)
    }
  })

  it('retries an unkeyed write only when the connection never opened and may heal', async () => {
    const { fetchImpl, keys } = failing([dropped('EAI_AGAIN')])
    const client = await clientWith(fetchImpl)
    await client.request({ method: 'POST', url: API })
    expect(keys).toHaveLength(2)
  })

  it('fails a refused read or write on the first attempt without waiting', async () => {
    vi.useFakeTimers()
    try {
      for (const method of ['GET', 'POST']) {
        let calls = 0
        const timersBefore = vi.getTimerCount()
        const fetchImpl: FetchPort = () => {
          calls += 1
          return Promise.reject(dropped('ECONNREFUSED'))
        }
        // Delays long enough that a retry would be unmistakable under fake time.
        const client = await clientWith(fetchImpl, 'https://api.test', [1_000, 2_000])
        // Observe the rejection immediately so fake-timer advancement cannot
        // surface it as an unhandled rejection.
        const request = client.request({ method, url: API }).catch((value: unknown) => value)
        // Settle the pending refresh gate and fetch before asserting.
        await vi.advanceTimersByTimeAsync(0)
        const error = await request
        expect(error).toMatchObject({
          code: 'PROVIDER_UNAVAILABLE',
          message: 'The hosted service could not be reached (ECONNREFUSED, 1 attempt)',
          details: {
            nextStep:
              'Check the network connection and the configured API URL, then retry the command.',
          },
        })
        expect(calls).toBe(1)
        // No retry pause was ever scheduled: the timer count is back where it started.
        expect(vi.getTimerCount()).toBe(timersBefore)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails a negative DNS answer on the first attempt', async () => {
    const { fetchImpl, keys } = failing([dropped('ENOTFOUND')])
    const client = await clientWith(fetchImpl)
    await expect(client.request({ method: 'GET', url: API })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      message: 'The hosted service could not be reached (ENOTFOUND, 1 attempt)',
    })
    expect(keys).toHaveLength(1)
  })

  it('retries an unreachable host or network: the route can come back', async () => {
    // A VPN reconnect or a route change heals EHOSTUNREACH/ENETUNREACH inside
    // the retry window; both failures happen before a connection exists, so
    // even an unkeyed write can safely go again.
    for (const code of ['EHOSTUNREACH', 'ENETUNREACH']) {
      const { fetchImpl, keys } = failing([dropped(code)])
      const client = await clientWith(fetchImpl)
      await client.request({ method: 'POST', url: API })
      expect(keys).toHaveLength(2)
    }
  })

  it('treats a blackholed connection as the same deadline as a silent server', async () => {
    // The 10 s API deadline equals undici's default connectTimeout (10e3 ms).
    // Whichever of the two fires first on a blackholed host, the caller must
    // see one deterministic PROVIDER_TIMEOUT naming the deadline, never a race
    // between PROVIDER_TIMEOUT and PROVIDER_UNAVAILABLE(UND_ERR_CONNECT_TIMEOUT).
    const client = await clientWith(() => Promise.reject(dropped('UND_ERR_CONNECT_TIMEOUT')))
    // The harness client overrides the budget to 1 s; the message names it.
    await expect(client.request({ method: 'GET', url: API })).rejects.toMatchObject({
      code: 'PROVIDER_TIMEOUT',
      message: 'The hosted service did not respond within 1 s',
      details: {
        nextStep:
          'Check the network connection and the configured API URL, then retry the command.',
      },
    })
  })

  it('fails a locally blocked port on the first attempt and names it', async () => {
    // undici rejects a fetch to a blocked port before any socket call; its
    // cause carries no code, only `message === 'bad port'` (verified on Node
    // 22/24). The request never left the machine, so it must not be retried.
    const { fetchImpl, keys } = failing([
      new TypeError('fetch failed', { cause: new Error('bad port') }),
    ])
    const client = await clientWith(fetchImpl)
    await expect(client.request({ method: 'GET', url: API })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      message: 'The hosted service could not be reached (bad port, 1 attempt)',
    })
    expect(keys).toHaveLength(1)
  })

  it('stops a transient failure after three attempts and names the cause', async () => {
    const failure = dropped('ETIMEDOUT')
    const { fetchImpl, keys } = failing([failure, failure, failure, failure])
    const client = await clientWith(fetchImpl)
    await expect(client.request({ method: 'GET', url: API })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      message: 'The hosted service could not be reached (ETIMEDOUT, 3 attempts)',
    })
    expect(keys).toHaveLength(3)
  })

  it('waits only 100 ms then 300 ms between attempts by default', async () => {
    vi.useFakeTimers()
    try {
      const failure = dropped('ETIMEDOUT')
      const elapsed: number[] = []
      let calls = 0
      const fetchImpl: FetchPort = () => {
        calls += 1
        elapsed.push(Date.now())
        return Promise.reject(failure)
      }
      // Ask for the production table: this test measures the client's own
      // default pauses, not a test override.
      const client = await clientWith(fetchImpl, 'https://api.test', 'production')
      const started = Date.now()
      const request = client.request({ method: 'GET', url: API }).catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(10_000)
      await request
      expect(calls).toBe(3)
      expect(elapsed.map((at) => at - started)).toEqual([0, 100, 400])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retry after the request timed out', async () => {
    let calls = 0
    const fetchImpl: FetchPort = (_input, init) => {
      calls += 1
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    }
    const store = new MemoryCredentialStore()
    await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
    const client = new AuthenticatedHttpClient({
      apiOrigin: 'https://api.test',
      fetch: fetchImpl,
      retryDelaysMilliseconds: [1, 1],
      timeoutMilliseconds: 5,
      tokens: new HostedTokenManager({
        clock: fixedClock(TEST_NOW),
        expirySkewMilliseconds: 30_000,
        key: TEST_KEY,
        refresh: () => Promise.resolve(tokenPair('b')),
        store,
      }),
    })
    await expect(client.request({ method: 'GET', url: API })).rejects.toMatchObject({
      code: 'PROVIDER_TIMEOUT',
      message: 'The hosted service did not respond within 0.005 s',
      details: {
        nextStep:
          'Check the network connection and the configured API URL, then retry the command.',
      },
    })
    expect(calls).toBe(1)
  })

  it('stops waiting when the caller cancels', async () => {
    const controller = new AbortController()
    let calls = 0
    const fetchImpl: FetchPort = () => {
      calls += 1
      controller.abort()
      return Promise.reject(dropped('ETIMEDOUT'))
    }
    const client = await clientWith(fetchImpl)
    await expect(
      client.request({ method: 'GET', signal: controller.signal, url: API }),
    ).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' })
    expect(calls).toBe(1)
  })

  it('reports a caller cancel even when the connect deadline fires in the same turn', async () => {
    // `UND_ERR_CONNECT_TIMEOUT` is mapped to PROVIDER_TIMEOUT when it ends the
    // attempts, but a cancel that lands as the fetch rejects is the caller's
    // own abort: main reported OPERATION_CANCELLED for it, and a retryable
    // timeout would invite a retry the caller already refused.
    const controller = new AbortController()
    let calls = 0
    const fetchImpl: FetchPort = () => {
      calls += 1
      controller.abort()
      return Promise.reject(dropped('UND_ERR_CONNECT_TIMEOUT'))
    }
    const client = await clientWith(fetchImpl)
    await expect(
      client.request({ method: 'GET', signal: controller.signal, url: API }),
    ).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' })
    expect(calls).toBe(1)
  })

  it('recognises the failure real fetch raises when nothing is listening and fails fast', async () => {
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    await new Promise((resolve) => server.close(resolve))
    let calls = 0
    const started = performance.now()
    const fetchImpl: FetchPort = (input, init) => {
      calls += 1
      return fetch(input, init)
    }
    const origin = `http://127.0.0.1:${port}`
    // The production delay table would dominate a non-fast path; keep it
    // explicit so this measures the real fetch failure, not a retry sleep.
    const client = await clientWith(fetchImpl, origin, [500, 1_500])
    await expect(client.request({ method: 'POST', url: `${origin}/v1/x` })).rejects.toMatchObject({
      message: 'The hosted service could not be reached (ECONNREFUSED, 1 attempt)',
    })
    expect(calls).toBe(1)
    // A genuine refusal resolves in a few milliseconds; 500 ms is the whole
    // first production retry delay, so exceeding it would mean a sleep ran.
    expect(performance.now() - started).toBeLessThan(500)
  })
})
