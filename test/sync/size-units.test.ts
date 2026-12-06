import { describe, expect, it } from 'vitest'
import { hostedMemoryMib, requestedSpecMatches } from '../../src/providers/ocbox/requested-spec.js'
import { CAS_LIMITS, CasFileSchema, CasManifestSchema } from '../../src/sync/cas-contract.js'
import { MAX_SYNC_BYTES, MAX_SYNC_FILE_BYTES } from '../../src/sync/manifest.js'
import { PUSH_FILES_MAX_DECODED_BYTES } from '../../src/sync/push-files.js'

/**
 * Binary size units and CAS limits (Mega Fix 1C-2, finding #26).
 *
 * Every figure is binary: 1 MiB is 1,048,576 bytes and 1 GiB is 1,073,741,824
 * bytes. The CLI's caps are the same numbers the hosted CAS v2 service
 * enforces, so a tree the service accepts is never refused locally first, and
 * the boundary is exact: the limit itself succeeds and one byte over fails.
 */

const MIB = 1_048_576
const GIB = 1_073_741_824

describe('the sync caps are the service’s binary figures', () => {
  it('states the total and per-file caps in bytes', () => {
    expect(MAX_SYNC_BYTES).toBe(2 * GIB)
    expect(MAX_SYNC_FILE_BYTES).toBe(1 * GIB)
    // The inline one-call push keeps the tool's own 2 MiB aggregate.
    expect(PUSH_FILES_MAX_DECODED_BYTES).toBe(2 * MIB)
  })

  it('accepts a file at the per-file cap and refuses one byte over', () => {
    const base = {
      path: 'a.bin',
      type: 'file' as const,
      hash: 'a'.repeat(64),
      mode: 420 as const,
      parts: [],
    }
    expect(CasFileSchema.safeParse({ ...base, size: MAX_SYNC_FILE_BYTES }).success).toBe(true)
    expect(CasFileSchema.safeParse({ ...base, size: MAX_SYNC_FILE_BYTES + 1 }).success).toBe(false)
  })

  it('accepts a manifest at the total cap and refuses one byte over', () => {
    const base = {
      syncId: 'a'.repeat(32),
      pageHashes: ['b'.repeat(64)],
      fileCount: 1,
    }
    expect(CasManifestSchema.safeParse({ ...base, totalBytes: MAX_SYNC_BYTES }).success).toBe(true)
    expect(CasManifestSchema.safeParse({ ...base, totalBytes: MAX_SYNC_BYTES + 1 }).success).toBe(
      false,
    )
  })

  it('keeps the CAS part and page limits binary and consistent', () => {
    expect(CAS_LIMITS.partBytes).toBe(16 * MIB)
    expect(CAS_LIMITS.bundleBytes).toBe(8 * MIB)
    expect(CAS_LIMITS.maxPageBytes).toBe(512 * 1024)
    expect(CAS_LIMITS.maxManifestBytes).toBe(32 * MIB)
    // A 1 GiB file is 64 whole 16 MiB parts, inside the 65-part allowance.
    expect(MAX_SYNC_FILE_BYTES / CAS_LIMITS.partBytes).toBe(64)
  })
})

describe('hosted memory units never silently shrink a request', () => {
  it('rounds a byte count up to whole MiB', () => {
    expect(hostedMemoryMib(MIB)).toBe(1)
    expect(hostedMemoryMib(MIB + 1)).toBe(2)
    expect(hostedMemoryMib(4 * GIB)).toBe(4096)
  })

  it('reads a bare number as MiB up to the 256 GiB view ceiling', () => {
    // The vendored OpenAPI caps `memoryMib` at 262,144 MiB = 256 GiB.
    const atCeiling = { requestedSpec: {}, effectiveSpec: { memory: 262_144 } }
    expect(requestedSpecMatches(atCeiling, { memory: 262_144 })).toBe(true)
    // Above the ceiling a bare number is a byte count, so 2 GiB stays 2 GiB.
    const bytes = { requestedSpec: {}, effectiveSpec: { memory: 2 * GIB } }
    expect(requestedSpecMatches(bytes, { memory: 2 * GIB })).toBe(true)
  })

  it('reads KB, MB and GB as binary units, matching MiB', () => {
    // `512 MB` must mean 512 MiB, not 512,000,000 bytes.
    const observed = { requestedSpec: {}, effectiveSpec: { memory: '512 MB' } }
    expect(requestedSpecMatches(observed, { memory: 512 * MIB })).toBe(true)
    const observedGb = { requestedSpec: {}, effectiveSpec: { memory: '4 GB' } }
    expect(requestedSpecMatches(observedGb, { memory: 4 * GIB })).toBe(true)
  })

  it('never matches two different amounts under a shared reading', () => {
    expect(
      requestedSpecMatches(
        { requestedSpec: {}, effectiveSpec: { memory: 8192 } },
        { memory: 4096 },
      ),
    ).toBe(false)
    expect(
      requestedSpecMatches(
        { requestedSpec: {}, effectiveSpec: { memory: 4 * GIB } },
        { memory: 2 * GIB },
      ),
    ).toBe(false)
  })
})
