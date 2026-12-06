import { createHash } from 'node:crypto'
import { z } from 'zod'
import { ManifestPathSchema } from './path-policy.js'

/** The owned-tree manifest's name; see `OCB_OWNED_MANIFEST_PATH` in `manifest.ts`. */
export const CAS_OWNED_MANIFEST_NAME = '.ocb-cas-owned.json'

export const CAS_LIMITS = {
  bundleBytes: 8 * 1024 * 1024,
  partBytes: 16 * 1024 * 1024,
  pageEntries: 512,
  maxPageBytes: 512 * 1024,
  maxPages: 512,
  maxBlobs: 4096,
  maxManifestBytes: 32 * 1024 * 1024,
  uploadConcurrency: 4,
  attempts: 3,
  uploadTimeoutMs: 120_000,
  applyTimeoutMs: 900_000,
  retryMs: 1000,
} as const

const hash = z.string().regex(/^[a-f0-9]{64}$/)
const size = z.number().int().nonnegative().safe()
/**
 * How many input paths an upload's rule skipped, when a server reports one. The released server
 * (OCB-K17) sends none: it reports the count in the `OCB-Ignored-Paths` response header so the
 * receipts stay strict. A server that later adds the field is accepted here, never required, so
 * parsing an older count never fails the sync.
 */
const ignoredPaths = size.optional()
export const CasBlobSchema = z.strictObject({ hash, size: size.max(CAS_LIMITS.partBytes) })
const part = z.strictObject({ hash, offset: size, size })
// The owned-tree manifest's name is refused as any path segment, from the same
// constant the scanner excludes and the one-call push refuses, so the three
// lanes cannot drift on the spelling.
const path = ManifestPathSchema.refine((value) =>
  value.split('/').every((segment) => segment !== CAS_OWNED_MANIFEST_NAME),
)
export const CasFileSchema = z.discriminatedUnion('type', [
  z.strictObject({ path, type: z.literal('directory') }),
  z.strictObject({
    path,
    type: z.literal('file'),
    hash,
    // The contract's per-file ceiling: 1 GiB, the same figure the server's
    // `maxFileBytes` enforces. A part is at most 16 MiB, so a 1 GiB file needs
    // at most 64 parts plus the one a boundary can add.
    size: size.max(1_073_741_824),
    mode: z.union([z.literal(420), z.literal(493)]),
    parts: z.array(part).max(65),
  }),
])
export const CasPageSchema = z.strictObject({
  index: size.max(CAS_LIMITS.maxPages - 1),
  files: z.array(CasFileSchema).max(CAS_LIMITS.pageEntries),
  blobs: z.array(CasBlobSchema).max(CAS_LIMITS.maxBlobs),
})
export const CasManifestSchema = z.strictObject({
  syncId: z.string().regex(/^[a-f0-9]{32}$/),
  pageHashes: z.array(hash).min(1).max(CAS_LIMITS.maxPages),
  fileCount: size.max(100_000),
  // The contract's total-content ceiling: 2 GiB, the same figure the server's
  // `maxTotalBytes` enforces.
  totalBytes: size.max(2_147_483_648),
})
export const CasCheckResultSchema = z.strictObject({
  version: z.literal(3),
  state: z.enum(['unchanged', 'changed']),
  changedPaths: z.array(z.string().max(4096)).max(100),
  changedCount: size,
  editedPaths: z.array(z.string().max(4096)).max(100),
  editedCount: size,
  replayed: z.boolean(),
})
export const CasFastApplyResultSchema = z.strictObject({
  version: z.literal(3),
  // `changed`: the box's files moved since the last sync; nothing was applied and the
  // server names the edited paths (at most a sample, with the full count).
  state: z.enum(['awaiting_blobs', 'applied', 'changed']),
  fingerprint: hash,
  missing: z.array(CasBlobSchema.extend({ url: z.string().max(16_384) })).max(CAS_LIMITS.maxBlobs),
  writtenFiles: size,
  linkedFiles: size,
  removedFiles: size,
  fetchedBlobs: size,
  fetchedBytes: size,
  ignoredPaths,
  editedPaths: z.array(z.string().max(4096)).max(1000).optional(),
  editedCount: size.optional(),
  replayed: z.boolean(),
})
export const CasResultSchema = z.strictObject({
  version: z.literal(2),
  planId: z.string().regex(/^casdo_[a-f0-9]{30}$/),
  state: z.enum(['uploading', 'pending', 'succeeded', 'failed']),
  expiresAt: size,
  replayed: z.boolean(),
  missing: z
    .array(CasBlobSchema.extend({ url: z.string().max(16_384) }))
    .max(CAS_LIMITS.maxBlobs)
    .optional(),
  fetchedBlobs: size.optional(),
  fetchedBytes: size.optional(),
  ignoredPaths,
  reason: z.string().max(128).optional(),
})
const snapshotId = z.string().regex(/^cssnap_[a-f0-9]{30}$/)
const pullId = z.string().regex(/^caspull_[a-f0-9]{30}$/)
export const CasSnapshotResultSchema = z.strictObject({
  version: z.literal(2),
  snapshotId,
  state: z.enum(['pending', 'succeeded', 'failed']),
  expiresAt: size,
  replayed: z.boolean(),
  observedAt: size.optional(),
  stale: z.boolean().optional(),
  ignoredPaths,
  manifest: CasManifestSchema.optional(),
  page: CasPageSchema.optional(),
  reason: z.string().max(128).optional(),
})
export const CasSnapshotPageResultSchema = z.strictObject({
  version: z.literal(2),
  snapshotId,
  state: z.enum(['pending', 'succeeded', 'failed']),
  page: CasPageSchema.optional(),
  reason: z.string().max(128).optional(),
})
export const CasPullResultSchema = z.strictObject({
  version: z.literal(2),
  pullId,
  snapshotId,
  state: z.enum(['pending', 'succeeded', 'failed']),
  expiresAt: size,
  replayed: z.boolean(),
  blobs: z
    .array(
      z.strictObject({
        hash,
        size: size.max(CAS_LIMITS.partBytes),
        url: z.string().max(16_384),
      }),
    )
    .max(CAS_LIMITS.maxBlobs)
    .optional(),
  nextCursor: z.string().max(256).nullable().optional(),
  uploadedBlobs: size.optional(),
  uploadedBytes: size.optional(),
  reason: z.string().max(128).optional(),
})
export type CasFile = z.infer<typeof CasFileSchema>
export type CasBlob = z.infer<typeof CasBlobSchema>
export type CasPage = z.infer<typeof CasPageSchema>
export type CasManifest = z.infer<typeof CasManifestSchema>
export type CasResult = z.infer<typeof CasResultSchema>
export type CasSnapshotResult = z.infer<typeof CasSnapshotResultSchema>
export type CasSnapshotPageResult = z.infer<typeof CasSnapshotPageResultSchema>
export type CasPullResult = z.infer<typeof CasPullResultSchema>
export type CasCheckResult = z.infer<typeof CasCheckResultSchema>
export type CasFastApplyResult = z.infer<typeof CasFastApplyResultSchema>
export type CasRequest =
  | { operation: 'plan'; manifest: CasManifest; page: CasPage; idempotencyKey: string }
  | { operation: 'apply'; planId: string; idempotencyKey: string }
export interface CasFastApplyRequest {
  readonly fingerprint: string
  readonly files: readonly CasFile[]
  readonly blobs: readonly CasBlob[]
  readonly deletedPaths?: readonly string[]
}
export interface CasTransport {
  readonly sessionId: string
  readonly scope: string
  call(request: CasRequest): Promise<CasResult>
}
/** The v3 check and fast apply; an older server answers the routes with 404. */
export interface CasFastTransport {
  check(
    fingerprint: string,
    changedPaths: readonly string[] | undefined,
    idempotencyKey: string,
  ): Promise<CasCheckResult>
  fastApply(request: CasFastApplyRequest, idempotencyKey: string): Promise<CasFastApplyResult>
}
/** Hosted read-back control calls; the server owns snapshot and pull identity. */
export interface CasReadTransport {
  readonly sessionId: string
  readonly scope: string
  snapshot(refresh: boolean, idempotencyKey: string): Promise<CasSnapshotResult>
  snapshotPage(
    snapshotIdValue: string,
    index: number,
    idempotencyKey: string,
  ): Promise<CasSnapshotPageResult>
  pull(
    snapshotIdValue: string,
    paths: readonly string[],
    idempotencyKey: string,
    cursor?: string,
  ): Promise<CasPullResult>
}
export interface CasSourceTransport extends CasTransport, CasReadTransport, CasFastTransport {}

/**
 * The content fingerprint of a source tree, identical to the server's
 * `casTreeFingerprint`: SHA-256 over path-ordered entries, files as
 * (path, hash, size, mode) and directories as (path).
 */
export function casTreeFingerprint(files: Iterable<CasFile>): string {
  const entries = [...files].map((file) =>
    file.type === 'directory' ? [file.path] : [file.path, file.hash, file.size, file.mode],
  )
  entries.sort(([a], [b]) => Buffer.compare(Buffer.from(String(a)), Buffer.from(String(b))))
  for (let index = 1; index < entries.length; index += 1)
    if (entries[index]?.[0] === entries[index - 1]?.[0])
      throw new TypeError('CAS fingerprint path repeats')
  return createHash('sha256')
    .update('ocb-cas-tree-1\n')
    .update(JSON.stringify(entries))
    .digest('hex')
}

/** Canonical object-key ordering is part of the v2 page identity. */
export function casHash(value: unknown): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([key, child]) => [key, canonical(child)]),
          )
        : v
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex')
}

/** Validates persisted unsigned metadata before it can select cache files. */
export function validateCasPages(manifest: CasManifest, pages: CasPage[]): void {
  CasManifestSchema.parse(manifest)
  if (pages.length !== manifest.pageHashes.length) throw new Error('Invalid pages')
  const paths = new Set<string>(),
    blobs = new Map<string, number>()
  let count = 0,
    bytes = 0,
    metadata = 0
  for (const [index, page] of pages.entries()) {
    CasPageSchema.parse(page)
    metadata += Buffer.byteLength(JSON.stringify(page))
    if (
      page.index !== index ||
      Buffer.byteLength(JSON.stringify(page)) > CAS_LIMITS.maxPageBytes ||
      casHash({ files: page.files, blobs: page.blobs }) !== manifest.pageHashes[index]
    )
      throw new Error('Invalid page')
    const localBlobs = new Map(page.blobs.map((blob) => [blob.hash, blob.size]))
    if (localBlobs.size !== page.blobs.length) throw new Error('Duplicate blob')
    for (const blob of page.blobs) {
      if (blobs.has(blob.hash) && blobs.get(blob.hash) !== blob.size)
        throw new Error('Invalid blob')
      blobs.set(blob.hash, blob.size)
    }
    for (const file of page.files) {
      if (paths.has(file.path)) throw new Error('Duplicate path')
      paths.add(file.path)
      count++
      if (file.type === 'directory') continue
      bytes += file.size
      let partBytes = 0
      for (const part of file.parts) {
        const bound = localBlobs.get(part.hash)
        if (bound === undefined || part.offset + part.size > bound) throw new Error('Invalid part')
        partBytes += part.size
      }
      if (partBytes !== file.size) throw new Error('Invalid file')
    }
  }
  if (
    count !== manifest.fileCount ||
    bytes !== manifest.totalBytes ||
    blobs.size > CAS_LIMITS.maxBlobs ||
    metadata > CAS_LIMITS.maxManifestBytes
  )
    throw new Error('Invalid manifest')
}
