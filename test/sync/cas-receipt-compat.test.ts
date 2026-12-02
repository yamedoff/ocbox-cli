import { describe, expect, it } from 'vitest'
import {
  CasFastApplyResultSchema,
  CasResultSchema,
  CasSnapshotResultSchema,
} from '../../src/sync/cas-contract.js'

/**
 * OCB-K17: the three CAS receipts stay strict, and a server that reports a skipped-path count
 * may add it. `z.strictObject` still refuses an unknown key; `ignoredPaths` is the one optional
 * field the schemas accept, so a future server's count (or an older one) parses the same.
 */
const hash = 'a'.repeat(64)
const snapshotId = `cssnap_${'b'.repeat(30)}`

describe('CAS receipts accept an optional ignoredPaths and nothing else new', () => {
  it('parses the v2 push receipt with and without the count', () => {
    const base = {
      version: 2,
      planId: `casdo_${'c'.repeat(30)}`,
      state: 'succeeded',
      expiresAt: 9_000_000_000,
      replayed: false,
    }
    expect(CasResultSchema.safeParse(base).success).toBe(true)
    expect(CasResultSchema.safeParse({ ...base, ignoredPaths: 3 }).success).toBe(true)
    expect(CasResultSchema.safeParse({ ...base, ignoredPaths: -1 }).success).toBe(false)
    expect(CasResultSchema.safeParse({ ...base, ignoredPaths: 1.5 }).success).toBe(false)
    // Any other new key is still a parse failure, as `strictObject` promises.
    expect(CasResultSchema.safeParse({ ...base, addedLater: 1 }).success).toBe(false)
  })

  it('parses the v3 fast-apply receipt with and without the count', () => {
    const base = {
      version: 3,
      state: 'applied',
      fingerprint: hash,
      missing: [],
      writtenFiles: 1,
      linkedFiles: 0,
      removedFiles: 0,
      fetchedBlobs: 1,
      fetchedBytes: 3,
      replayed: false,
    }
    expect(CasFastApplyResultSchema.safeParse(base).success).toBe(true)
    expect(CasFastApplyResultSchema.safeParse({ ...base, ignoredPaths: 0 }).success).toBe(true)
    expect(CasFastApplyResultSchema.safeParse({ ...base, addedLater: 1 }).success).toBe(false)
  })

  it('parses the v2 snapshot receipt with and without the count', () => {
    const base = {
      version: 2,
      snapshotId,
      state: 'succeeded',
      expiresAt: 9_000_000_000,
      replayed: false,
    }
    expect(CasSnapshotResultSchema.safeParse(base).success).toBe(true)
    expect(CasSnapshotResultSchema.safeParse({ ...base, ignoredPaths: 5 }).success).toBe(true)
    expect(CasSnapshotResultSchema.safeParse({ ...base, addedLater: 1 }).success).toBe(false)
  })
})
