import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openSubscription } from '../../src/remote-agent/subscription.js'

/** Downloads the real proxy, so only where the network is part of the test. */
describe.runIf(process.env['CI'])('the proxy for a subscription', () => {
  let folder: string
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'ocbox-proxy-'))
    mkdirSync(join(folder, 'auth'))
    writeFileSync(join(folder, 'auth', 'claude-test.json'), '{}')
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }))

  it('is the pinned one, answers only its own key, and is gone afterwards', async () => {
    const proxy = await openSubscription(folder, 'claude', {
      again: false,
      signal: new AbortController().signal,
    })
    const models = (key: string): Promise<number> =>
      fetch(`http://127.0.0.1:${proxy.port}/v1/models`, {
        headers: { authorization: `Bearer ${key}` },
      }).then(({ status }) => status)
    expect(await models('guess')).toBe(401)
    expect(await models(proxy.key)).toBe(200)
    await proxy.close()
    await expect(models(proxy.key)).rejects.toThrow()
    expect(readdirSync(folder).sort()).toEqual(['auth', 'releases'])
  }, 90_000)
})
