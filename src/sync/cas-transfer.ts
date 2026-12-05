import { CasPlanRefused, casRefusal } from '../providers/ocbox/cas.js'
import { sleepWithSignal } from '../providers/ocbox/retry.js'
import {
  CAS_LIMITS,
  type CasBlob,
  CasFastApplyResultSchema,
  type CasFastTransport,
  type CasFile,
  type CasResult,
  CasResultSchema,
  type CasTransport,
} from './cas-contract.js'
import { type CasSnapshot, casError, readCasBlob } from './cas-snapshot.js'

/**
 * Immediate repeats of a fast-apply request whose named blobs are already
 * uploaded; after this many, the normal retry cadence takes over. Bounds the
 * work a server that keeps naming present blobs can cause.
 */
export const IMMEDIATE_REASK_LIMIT = 2

export interface CasProgress {
  phase: 'scan' | 'prepared' | 'plan' | 'upload' | 'apply' | 'complete'
  files?: number
  pages?: number
  uploadedBlobs?: number
  uploadedBytes?: number
}
export interface CasTransferOptions {
  signal?: AbortSignal | undefined
  onProgress?: ((event: CasProgress) => void) | undefined
  fetcher?: typeof fetch
  pause?: (ms: number) => Promise<void>
  now?: () => number
}

/** Four uploads at a time; wait for every active worker before releasing the state lock. */
async function parallel<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0,
    failure: unknown
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(CAS_LIMITS.uploadConcurrency, items.length) }, async () => {
      while (!failure) {
        const item = items[cursor++]
        if (item === undefined) return
        try {
          await work(item)
        } catch (error) {
          failure = error
          throw error
        }
      }
    }),
  )
  const rejected = results.find((r) => r.status === 'rejected')
  if (rejected?.status === 'rejected') throw rejected.reason
}

/** Capabilities are opaque HTTPS URLs (HTTP only on loopback); never attach API credentials. */
function uploadTarget(input: string): string {
  try {
    const url = new URL(input)
    if (
      url.username ||
      url.password ||
      url.hash ||
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
    )
      throw new Error()
    return input
  } catch {
    throw casError('SYNC_INTEGRITY', 'Source sync returned an invalid upload capability')
  }
}

/** Plan every page, PUT missing blobs, then replay apply until a matching terminal receipt. */
export async function syncCasSnapshot(
  snapshot: CasSnapshot,
  cache: string,
  transport: CasTransport,
  options: CasTransferOptions = {},
): Promise<{ uploadedBlobs: number; uploadedBytes: number; planId: string }> {
  const fetcher = options.fetcher ?? fetch,
    pause = options.pause ?? ((ms) => sleepWithSignal(ms, options.signal)),
    now = options.now ?? Date.now
  const uploaded = new Set<string>()
  let uploadedBytes = 0,
    planId: string | undefined
  const check = () => {
    if (options.signal?.aborted)
      throw casError('OPERATION_CANCELLED', 'Source sync was cancelled; rerun push to resume')
  }
  const receipt = (value: CasResult) => {
    const parsed = CasResultSchema.safeParse(value)
    if (!parsed.success || (planId && planId !== parsed.data.planId))
      throw casError('SYNC_INTEGRITY', 'Source sync receipt did not match its plan')
    planId = parsed.data.planId
    if (parsed.data.state === 'failed')
      throw new CasPlanRefused(casRefusal(200, parsed.data.reason))
    return parsed.data
  }
  for (const page of snapshot.pages) {
    check()
    options.onProgress?.({ phase: 'plan', pages: page.index + 1 })
    const reply = receipt(
      await transport.call({
        operation: 'plan',
        manifest: snapshot.manifest,
        page,
        idempotencyKey: `cas-${snapshot.manifest.syncId}-p${page.index}`,
      }),
    )
    // A replay after apply/response loss may already be terminal; still verify all page receipts.
    const missing = reply.missing ?? []
    if (reply.state !== 'uploading' && missing.length)
      throw casError('SYNC_INTEGRITY', 'Source sync returned inconsistent upload instructions')
    const seen = new Set<string>()
    for (const blob of missing) {
      const declared = page.blobs.find((b) => b.hash === blob.hash)
      if (!declared || declared.size !== blob.size || seen.has(blob.hash))
        throw casError('SYNC_INTEGRITY', 'Source sync requested an undeclared blob')
      seen.add(blob.hash)
      uploadTarget(blob.url)
    }
    await parallel(missing, async (blob) => {
      if (uploaded.has(blob.hash)) return
      check()
      let bytes: Buffer
      try {
        bytes = await readCasBlob(cache, blob)
      } catch {
        throw casError('SYNC_INTEGRITY', 'A local source blob is missing or corrupt; rerun push')
      }
      for (let attempt = 1; ; attempt++) {
        check()
        let response: Response | undefined
        try {
          response = await fetcher(blob.url, {
            method: 'PUT',
            body: bytes,
            redirect: 'error',
            credentials: 'omit',
            signal: options.signal
              ? AbortSignal.any([options.signal, AbortSignal.timeout(CAS_LIMITS.uploadTimeoutMs)])
              : AbortSignal.timeout(CAS_LIMITS.uploadTimeoutMs),
          })
          await response.body?.cancel()
        } catch {
          /* retry without exposing capability or transport diagnostics */
        }
        check()
        if (response?.ok) {
          uploaded.add(blob.hash)
          uploadedBytes += blob.size
          options.onProgress?.({ phase: 'upload', uploadedBlobs: uploaded.size, uploadedBytes })
          return
        }
        if (response && response.status !== 429 && response.status < 500)
          throw casRefusal(response.status)
        if (attempt >= CAS_LIMITS.attempts)
          throw casError('SYNC_FAILED', 'Source upload was interrupted; rerun push to resume')
        await pause(CAS_LIMITS.retryMs * 2 ** (attempt - 1))
      }
    })
  }
  if (!planId) throw casError('SYNC_INTEGRITY', 'Source sync did not return a plan')
  const deadline = now() + CAS_LIMITS.applyTimeoutMs
  for (;;) {
    check()
    if (now() >= deadline)
      throw casError(
        'OPERATION_TIMEOUT',
        'Source apply did not finish in time; rerun push to resume',
      )
    options.onProgress?.({ phase: 'apply' })
    const reply = receipt(
      await transport.call({
        operation: 'apply',
        planId,
        idempotencyKey: `cas-${snapshot.manifest.syncId}-apply`,
      }),
    )
    if (reply.state === 'succeeded') {
      options.onProgress?.({ phase: 'complete', uploadedBlobs: uploaded.size, uploadedBytes })
      return { planId, uploadedBlobs: uploaded.size, uploadedBytes }
    }
    if (reply.state !== 'pending')
      throw casError('SYNC_INTEGRITY', 'Source apply returned an unexpected state')
    await pause(Math.min(CAS_LIMITS.retryMs, deadline - now()))
  }
}

/**
 * The v3 fast apply: send the changed files and deleted paths, upload only the
 * blobs the store lacks, and repeat the same request key until the receipt is
 * terminal. The server answers `awaiting_blobs` until every blob is present.
 */
export async function fastApplyCasSnapshot(
  input: {
    readonly fingerprint: string
    readonly files: readonly CasFile[]
    readonly blobs: readonly CasBlob[]
    readonly deletedPaths: readonly string[]
  },
  cache: string,
  transport: CasFastTransport,
  options: CasTransferOptions = {},
): Promise<{ uploadedBlobs: number; uploadedBytes: number; boxFingerprint?: string }> {
  const fetcher = options.fetcher ?? fetch,
    pause = options.pause ?? ((ms) => sleepWithSignal(ms, options.signal)),
    now = options.now ?? Date.now
  const declared = new Map(input.blobs.map((blob) => [blob.hash, blob]))
  const uploaded = new Set<string>()
  let uploadedBytes = 0
  const check = () => {
    if (options.signal?.aborted)
      throw casError('OPERATION_CANCELLED', 'Source sync was cancelled; rerun push to resume')
  }
  const deadline = now() + CAS_LIMITS.applyTimeoutMs
  const idempotencyKey = `cas-fast-${input.fingerprint}`
  let immediateReasks = 0
  for (;;) {
    check()
    if (now() >= deadline)
      throw casError(
        'OPERATION_TIMEOUT',
        'Source apply did not finish in time; rerun push to resume',
      )
    options.onProgress?.({ phase: 'apply' })
    const raw = await transport.fastApply(
      {
        fingerprint: input.fingerprint,
        files: input.files,
        blobs: input.blobs,
        deletedPaths: input.deletedPaths,
      },
      idempotencyKey,
    )
    const parsed = CasFastApplyResultSchema.safeParse(raw)
    if (!parsed.success)
      throw casError('SYNC_INTEGRITY', 'Source sync returned an invalid fast-apply receipt')
    const reply = parsed.data
    // The box's own files moved since the last sync: nothing was applied. A conflict naming the
    // edited paths, not an integrity failure (it used to read "invalid fast-apply receipt").
    if (reply.state === 'changed') {
      const count = reply.editedCount ?? reply.editedPaths?.length ?? 0
      const sample = (reply.editedPaths ?? []).slice(0, 5).join(', ')
      throw casError(
        'SYNC_CONFLICT',
        `The box workspace changed since the last sync (${count} edited${sample ? `: ${sample}` : ''}); run ocbox sync diff, then ocbox sync pull to take the box changes`,
      )
    }
    if (reply.state === 'applied') {
      options.onProgress?.({ phase: 'complete', uploadedBlobs: uploaded.size, uploadedBytes })
      // The applied fingerprint is the box's own: the applier computes it from
      // the box's previous manifest plus this delta, never from the CLI's
      // claim. When the box holds paths the CLI does not send (files left in
      // place because they are excluded locally, or written on the box by an
      // earlier push the local tree no longer has), the two differ even though
      // every file the CLI sent was applied and hash-checked by the box. That
      // is a box with extra files, not a broken transfer.
      return reply.fingerprint === input.fingerprint
        ? { uploadedBlobs: uploaded.size, uploadedBytes }
        : { uploadedBlobs: uploaded.size, uploadedBytes, boxFingerprint: reply.fingerprint }
    }
    // While blobs are still awaited the receipt names the plan being built,
    // which must be the one this push asked for.
    if (reply.fingerprint !== input.fingerprint)
      throw casError('SYNC_INTEGRITY', 'Source sync receipt did not match its tree')
    const seen = new Set<string>()
    for (const blob of reply.missing) {
      const known = declared.get(blob.hash)
      if (!known || known.size !== blob.size || seen.has(blob.hash))
        throw casError('SYNC_INTEGRITY', 'Source sync requested an undeclared blob')
      seen.add(blob.hash)
      uploadTarget(blob.url)
    }
    let uploadedThisPass = 0
    await parallel(reply.missing, async (blob) => {
      if (uploaded.has(blob.hash)) return
      check()
      let bytes: Buffer
      try {
        bytes = await readCasBlob(cache, blob)
      } catch {
        throw casError('SYNC_INTEGRITY', 'A local source blob is missing or corrupt; rerun push')
      }
      for (let attempt = 1; ; attempt++) {
        check()
        let response: Response | undefined
        try {
          response = await fetcher(blob.url, {
            method: 'PUT',
            body: bytes,
            redirect: 'error',
            credentials: 'omit',
            signal: options.signal
              ? AbortSignal.any([options.signal, AbortSignal.timeout(CAS_LIMITS.uploadTimeoutMs)])
              : AbortSignal.timeout(CAS_LIMITS.uploadTimeoutMs),
          })
          await response.body?.cancel()
        } catch {
          /* retry without exposing capability or transport diagnostics */
        }
        check()
        if (response?.ok) {
          uploaded.add(blob.hash)
          uploadedBytes += blob.size
          uploadedThisPass += 1
          options.onProgress?.({ phase: 'upload', uploadedBlobs: uploaded.size, uploadedBytes })
          return
        }
        if (response && response.status !== 429 && response.status < 500)
          throw casRefusal(response.status)
        if (attempt >= CAS_LIMITS.attempts)
          throw casError('SYNC_FAILED', 'Source upload was interrupted; rerun push to resume')
        await pause(CAS_LIMITS.retryMs * 2 ** (attempt - 1))
      }
    })
    // Every blob this receipt asked for is now uploaded and acknowledged, so
    // the next request is the one that applies the delta; the server answered
    // `awaiting_blobs` only because those uploads had not landed when it
    // looked. Sleeping a full retry interval here was dead time: a one-file
    // push spent one of its 1.6 s waiting after a 200 OK for the very blob it
    // was waiting on. Repeating the request at once is safe: the key is the
    // same, and every immediate repeat counts against one shared bound, so a
    // server that keeps naming blobs the client has already sent — or answers
    // with a newly named blob the client uploads on the next pass — cannot
    // turn this into a hot loop.
    const allAcknowledged =
      reply.missing.length > 0 && reply.missing.every((blob) => uploaded.has(blob.hash))
    if (allAcknowledged && uploadedThisPass > 0 && immediateReasks < IMMEDIATE_REASK_LIMIT) {
      immediateReasks += 1
      continue
    }
    // Anything else — no upload was needed, or the immediate repeats are spent
    // (a newly named blob uploaded on a pass that was itself an immediate
    // repeat is bounded by the same counter) — keeps the bounded wait before
    // asking again.
    await pause(Math.min(CAS_LIMITS.retryMs, Math.max(0, deadline - now())))
  }
}
