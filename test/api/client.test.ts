import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { createOcboxApiClient, OCBOX_CLI_USER_AGENT } from '../../src/api/client/index.js'
import { protocolEndpointsFromIssuer } from '../../src/auth/config.js'
import type { FetchPort } from '../../src/auth/ports.js'
import { credentialFromTokenPair, HostedTokenManager } from '../../src/auth/token-manager.js'
import {
  fixedClock,
  MemoryCredentialStore,
  TEST_KEY,
  TEST_NOW,
  tokenPair,
} from '../auth/doubles.js'

/** The version a shipped build runs, read from the same manifest npm publishes. */
async function shippedVersion(): Promise<string> {
  const manifest = JSON.parse(
    await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
  ) as { version: string }
  return manifest.version
}

/** The real client over a fake transport, so the header that reaches the wire is asserted. */
async function client(fetch: FetchPort) {
  const store = new MemoryCredentialStore()
  await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
  const tokens = new HostedTokenManager({
    store,
    key: TEST_KEY,
    clock: fixedClock(TEST_NOW),
    expirySkewMilliseconds: 30_000,
    refresh: async () => tokenPair('b'),
  })
  return createOcboxApiClient({
    protocol: protocolEndpointsFromIssuer('https://api.test'),
    tokens,
    fetch,
  })
}

describe('hosted API client User-Agent', () => {
  it('identifies the running package version instead of a frozen literal', async () => {
    // The header once said `ocbox-cli/0.1.0` forever, so a 0.1.1 install
    // reported the wrong version to the service. Reading the manifest makes
    // this assertion track every future bump without editing the test.
    expect(OCBOX_CLI_USER_AGENT).toBe(`ocbox-cli/${await shippedVersion()}`)
  })

  it('sends that User-Agent on generated and hand-written routes alike', async () => {
    const version = await shippedVersion()
    const requests: Headers[] = []
    const fetch: FetchPort = (_input, init) => {
      requests.push(new Headers(init?.headers))
      return Promise.resolve(new Response('{}', { status: 200 }))
    }
    const api = await client(fetch)
    await api.listSizes() // hand-written route
    await api.generated.listProjects() // generated route
    expect(requests).toHaveLength(2)
    for (const headers of requests) {
      expect(headers.get('user-agent')).toBe(`ocbox-cli/${version}`)
    }
  })
})
