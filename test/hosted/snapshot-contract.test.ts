import { describe, expect, it, vi } from 'vitest'
import { createOcboxApiClient } from '../../src/api/client/index.js'
import { protocolEndpointsFromIssuer } from '../../src/auth/config.js'
import type { FetchPort } from '../../src/auth/ports.js'
import { credentialFromTokenPair, HostedTokenManager } from '../../src/auth/token-manager.js'
import {
  createSnapshotOperation,
  deleteSnapshotOperation,
  listSnapshots,
  restoreSnapshotOperation,
  snapshotFailureCode,
} from '../../src/commands/snapshot/index.js'
import {
  fixedClock,
  MemoryCredentialStore,
  TEST_KEY,
  TEST_NOW,
  tokenPair,
} from '../auth/doubles.js'

const SESSION = 'ses_0123456789abcdef0123456789abcdef'
const SNAPSHOT = 'snap_1'
const REQUEST_ID = '11111111-1111-4111-8111-111111111111'

function operation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'opa_0123456789abcdef0123456789abcdef01234567',
    createdAt: '2026-11-23T10:00:00.000Z',
    updatedAt: '2026-11-23T10:00:00.000Z',
    kind: 'session.snapshot',
    projectId: 'prj_1',
    sessionId: SESSION,
    state: 'running',
    progress: 10,
    requestId: 'act_1',
    error: null,
    resource: { type: 'session', id: SESSION },
    ...overrides,
  }
}

/** The real client over a fake transport, so the paths and headers are asserted. */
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
  const api = createOcboxApiClient({
    protocol: protocolEndpointsFromIssuer('https://api.test'),
    tokens,
    fetch,
  })
  return api
}

function responder(answer: (request: Request) => Response) {
  const calls: Request[] = []
  const fetch = vi.fn<FetchPort>(async (input, init) => {
    const request = new Request(String(input), init)
    calls.push(request)
    return answer(request)
  })
  return { calls, fetch }
}

describe('snapshot routes against the published contract', () => {
  it('posts the create to the Session snapshot collection with an idempotency key', async () => {
    const { calls, fetch } = responder(
      () =>
        new Response(JSON.stringify(operation()), {
          status: 202,
          headers: { 'content-type': 'application/json', 'x-request-id': REQUEST_ID },
        }),
    )
    const api = await client(fetch)

    const accepted = await createSnapshotOperation(api, SESSION, 'snapshot-create-key-1')

    expect(accepted.id).toBe('opa_0123456789abcdef0123456789abcdef01234567')
    expect(accepted.state).toBe('running')
    expect(calls[0]?.method).toBe('POST')
    expect(new URL(calls[0]?.url ?? '').pathname).toBe(`/v1/sessions/${SESSION}/snapshots`)
    expect(calls[0]?.headers.get('idempotency-key')).toBe('snapshot-create-key-1')
    expect(calls[0]?.body).toBeNull()
  })

  it('posts the restore to the snapshot restore route with an idempotency key', async () => {
    const { calls, fetch } = responder(
      () => new Response(JSON.stringify(operation({ kind: 'session.restore' })), { status: 202 }),
    )
    const api = await client(fetch)

    await restoreSnapshotOperation(api, SESSION, SNAPSHOT, 'snapshot-restore-key-1')

    expect(calls[0]?.method).toBe('POST')
    expect(new URL(calls[0]?.url ?? '').pathname).toBe(
      `/v1/sessions/${SESSION}/snapshots/${SNAPSHOT}/restore`,
    )
    expect(calls[0]?.headers.get('idempotency-key')).toBe('snapshot-restore-key-1')
    expect(calls[0]?.body).toBeNull()
  })

  it('deletes with DELETE and an idempotency key, and reads 202', async () => {
    const { calls, fetch } = responder(
      () =>
        new Response(JSON.stringify(operation({ kind: 'session.snapshot_delete' })), {
          status: 202,
        }),
    )
    const api = await client(fetch)

    await deleteSnapshotOperation(api, SESSION, SNAPSHOT, 'snapshot-delete-key-1')

    expect(calls[0]?.method).toBe('DELETE')
    expect(new URL(calls[0]?.url ?? '').pathname).toBe(
      `/v1/sessions/${SESSION}/snapshots/${SNAPSHOT}`,
    )
    expect(calls[0]?.headers.get('idempotency-key')).toBe('snapshot-delete-key-1')
  })

  it('reads the snapshot list and keeps the published fields', async () => {
    const { calls, fetch } = responder(
      () =>
        new Response(
          JSON.stringify({
            snapshots: [
              { id: 'snap_new', createdAt: '2026-11-23T10:00:00.000Z', sizeBytes: 1024 },
              { id: 'snap_old', createdAt: '2026-11-22T10:00:00.000Z' },
            ],
          }),
          { status: 200 },
        ),
    )
    const api = await client(fetch)

    const list = await listSnapshots(api, SESSION)

    expect(list.snapshots.map((snapshot) => snapshot.id)).toEqual(['snap_new', 'snap_old'])
    expect(list.snapshots[0]?.sizeBytes).toBe(1024)
    expect(calls[0]?.method).toBe('GET')
    expect(new URL(calls[0]?.url ?? '').pathname).toBe(`/v1/sessions/${SESSION}/snapshots`)
  })

  it('reports a replayed acceptance instead of a fresh one', async () => {
    const { fetch } = responder(
      () =>
        new Response(JSON.stringify(operation()), {
          status: 202,
          headers: { 'idempotency-replayed': 'true' },
        }),
    )
    const api = await client(fetch)

    const result = await api.createSnapshot(SESSION, 'snapshot-replay-key-1')

    expect(result.replay).toBe(true)
    expect(result.status).toBe(202)
  })

  it('surfaces the Retry-After hint of a rate-limited create', async () => {
    const { fetch } = responder(
      () =>
        new Response(
          JSON.stringify({
            error: { code: 'RATE_LIMITED', message: 'Too many requests', retryAfterSeconds: 5 },
            requestId: REQUEST_ID,
          }),
          { status: 429, headers: { 'retry-after': '5' } },
        ),
    )
    const api = await client(fetch)

    await expect(
      createSnapshotOperation(api, SESSION, 'snapshot-rate-key-1'),
    ).rejects.toMatchObject({
      code: 'PROVIDER_RATE_LIMIT',
      details: { retryAfterSeconds: 5 },
    })
  })

  it('maps snapshot_unsupported to CAPABILITY_UNSUPPORTED, not a transient conflict', () => {
    expect(snapshotFailureCode('snapshot_unsupported')).toBe('CAPABILITY_UNSUPPORTED')
  })
})
