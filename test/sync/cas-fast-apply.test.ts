import { describe, expect, it } from 'vitest'
import type { CasFastApplyRequest, CasFastTransport } from '../../src/sync/cas-contract.js'
import { fastApplyCasSnapshot } from '../../src/sync/cas-transfer.js'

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
