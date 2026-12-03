import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CasFastApplyRequest, CasFastTransport } from '../../src/sync/cas-contract.js'
import { fastApplyCasSnapshot, IMMEDIATE_REASK_LIMIT } from '../../src/sync/cas-transfer.js'

const LOCAL = 'a'.repeat(64)
const BOX = 'b'.repeat(64)

function receipt(state: 'applied' | 'awaiting_blobs' | 'changed', fingerprint: string) {
  return {
    version: 3 as const,
    state,
    fingerprint,
    missing: [],
    writtenFiles: 0,
    linkedFiles: 0,
    removedFiles: 1,
    fetchedBlobs: 0,
    fetchedBytes: 0,
    replayed: false,
  }
}

function transport(reply: Record<string, unknown>): CasFastTransport {
  return {
    fastApply: async (_request: CasFastApplyRequest) => reply,
  } as unknown as CasFastTransport
}

const input = { fingerprint: LOCAL, files: [], blobs: [], deletedPaths: ['old.txt'] }

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

/** A cache directory holding one real blob, so the upload reads real bytes. */
async function cacheWith(
  content: string,
): Promise<{ cache: string; blob: { hash: string; size: number } }> {
  const cache = await mkdtemp(join(tmpdir(), 'ocbox-cas-fast-apply-'))
  roots.push(cache)
  const bytes = Buffer.from(content)
  const hash = createHash('sha256').update(bytes).digest('hex')
  await writeFile(join(cache, hash), bytes)
  return { cache, blob: { hash, size: bytes.length } }
}

describe('CAS fast apply receipt', () => {
  it('accepts an applied receipt whose box fingerprint differs and reports it', async () => {
    // The box computes its fingerprint from its previous manifest plus the
    // delta, so files the CLI never sent (kept excluded paths, box-made files)
    // make it differ from the local tree after a successful --delete push.
    const result = await fastApplyCasSnapshot(input, '/unused', transport(receipt('applied', BOX)))
    expect(result).toEqual({ uploadedBlobs: 0, uploadedBytes: 0, boxFingerprint: BOX })
  })

  it('reports nothing extra when the fingerprints match', async () => {
    const result = await fastApplyCasSnapshot(
      input,
      '/unused',
      transport(receipt('applied', LOCAL)),
    )
    expect(result).toEqual({ uploadedBlobs: 0, uploadedBytes: 0 })
  })

  it('turns a box whose files moved into a conflict naming the edited paths', async () => {
    // The server answers `changed` when the box was edited since the last sync. It used to be
    // read as an invalid receipt (SYNC_INTEGRITY) with no path named.
    const reply = { ...receipt('changed', BOX), editedPaths: ['src/a.ts', 'b.txt'], editedCount: 2 }
    await expect(fastApplyCasSnapshot(input, '/unused', transport(reply))).rejects.toMatchObject({
      code: 'SYNC_CONFLICT',
      message: expect.stringContaining('2 edited: src/a.ts, b.txt'),
    })
  })

  it('still refuses a receipt for another plan while blobs are awaited', async () => {
    await expect(
      fastApplyCasSnapshot(input, '/unused', transport(receipt('awaiting_blobs', BOX))),
    ).rejects.toMatchObject({ code: 'SYNC_INTEGRITY' })
  })
})

describe('CAS fast apply after an upload', () => {
  it('re-asks at once once the blobs it named are uploaded, without the retry wait', async () => {
    // The push measurement: the server answers `awaiting_blobs`, the CLI
    // uploads, and the next request applies. Waiting a full retry interval
    // between the acknowledged upload and the re-ask was ~1 s of dead time on
    // a one-file push. The pause is recorded, so an extra wait is a failure.
    const { cache, blob } = await cacheWith('plop')
    const pauses: number[] = []
    const requests: CasFastApplyRequest[] = []
    let applied = false
    const fast: CasFastTransport = {
      async fastApply(request: CasFastApplyRequest) {
        requests.push(request)
        if (applied)
          return { ...receipt('applied', request.fingerprint), removedFiles: 0, writtenFiles: 1 }
        applied = true
        return {
          ...receipt('awaiting_blobs', request.fingerprint),
          missing: [{ ...blob, url: 'https://upload.example.invalid/blob' }],
        }
      },
    } as unknown as CasFastTransport
    const result = await fastApplyCasSnapshot(
      { fingerprint: LOCAL, files: [], blobs: [blob], deletedPaths: [] },
      cache,
      fast,
      {
        fetcher: async () => new Response(null, { status: 200 }),
        pause: async (milliseconds) => {
          pauses.push(milliseconds)
        },
      },
    )
    expect(result.uploadedBlobs).toBe(1)
    expect(requests).toHaveLength(2)
    expect(pauses).toEqual([])
  })

  it('falls back to the bounded wait after the immediate-repeat limit', async () => {
    // A server that keeps naming a blob the client has not uploaded yet must
    // not turn the client into a hot loop: at most IMMEDIATE_REASK_LIMIT
    // immediate re-asks follow the first upload, then the normal cadence
    // resumes. Each request names a different blob that is declared and not
    // yet uploaded, so every pass takes the immediate branch and only the
    // counter can stop it. The pause throws so the run stops at the first
    // wait, and the stub runs out of blobs if the counter stops counting.
    const pool = Array.from({ length: 8 }, (_, index) => `fresh-${index}`)
    const declared = pool.map((content) => ({
      hash: createHash('sha256').update(content).digest('hex'),
      size: Buffer.byteLength(content),
    }))
    const cache = await mkdtemp(join(tmpdir(), 'ocbox-cas-fast-apply-'))
    roots.push(cache)
    await Promise.all(
      declared.map((blob, index) => writeFile(join(cache, blob.hash), Buffer.from(pool[index]!))),
    )
    const pauses: number[] = []
    let calls = 0
    const fast: CasFastTransport = {
      async fastApply(request: CasFastApplyRequest) {
        calls += 1
        const next = declared[calls - 1]
        if (!next) throw new Error('the immediate re-ask never stopped; the wait was skipped')
        return {
          ...receipt('awaiting_blobs', request.fingerprint),
          missing: [{ ...next, url: `https://upload.example.invalid/blob-${calls}` }],
        }
      },
    } as unknown as CasFastTransport
    await expect(
      fastApplyCasSnapshot(
        { fingerprint: LOCAL, files: [], blobs: declared, deletedPaths: [] },
        cache,
        fast,
        {
          fetcher: async () => new Response(null, { status: 200 }),
          pause: async (milliseconds) => {
            pauses.push(milliseconds)
            throw new Error('stop after the first bounded wait')
          },
        },
      ),
    ).rejects.toThrow('stop after the first bounded wait')
    // The first request names a new blob, which is uploaded; each immediate
    // re-ask names another, which is uploaded too. Only the ask after the
    // limit is spent waits, so the counts pin the bound exactly: without the
    // counter the run never reaches the wait, and a larger limit reaches it
    // later than `1 + IMMEDIATE_REASK_LIMIT`. The bound itself is pinned
    // because raising it trades that many waits for latency; doing so must be
    // a deliberate change that moves this test with it.
    expect(IMMEDIATE_REASK_LIMIT).toBe(2)
    expect(pauses).toEqual([1000])
    expect(calls).toBe(1 + IMMEDIATE_REASK_LIMIT)
  })
})
