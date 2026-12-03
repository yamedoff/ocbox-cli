import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  OperationIdSchema,
  ProjectIdSchema,
  SessionIdSchema,
  UtcTimestampSchema,
} from '../../src/contracts.js'
import {
  canonicalSnapshotJsonl,
  createVerifiedBaseline,
  SyncSnapshotEntrySchema,
  VerifiedSyncBaselineSchema,
} from '../../src/sync/baseline.js'
import { SyncBaselineStore, SyncBaselineStoreError } from '../../src/sync/baseline-store.js'
import { scanSourceManifest } from '../../src/sync/manifest.js'

const roots: string[] = []
async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'ocbox-baseline-'))
  roots.push(path)
  return path
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { force: true, recursive: true })))
})

const PROJECT_ID = ProjectIdSchema.parse('11111111-1111-4111-8111-111111111111')
const SESSION_ID = SessionIdSchema.parse('22222222-2222-4222-8222-222222222222')
const TIMESTAMP = UtcTimestampSchema.parse('2026-09-10T00:00:00.000Z')

/** Mirrors the per-root baseline directory without importing a private helper. */
function baselinePath(state: string, localRoot: string, document = 'baseline.json'): string {
  const key = createHash('sha256')
    .update(JSON.stringify(['baseline', localRoot]))
    .digest('hex')
  return join(state, 'sync', PROJECT_ID, SESSION_ID, 'baseline', key, document)
}

async function baselineFor(source: string) {
  const manifest = await scanSourceManifest(source)
  return createVerifiedBaseline(manifest, TIMESTAMP)
}

describe('sync baseline store', () => {
  it('round-trips verified evidence with relative paths only', async () => {
    const state = await root()
    const source = await root()
    await writeFile(join(source, 'value.txt'), 'content')
    const baseline = await baselineFor(source)
    const store = new SyncBaselineStore(state, PROJECT_ID, SESSION_ID, source)

    expect(await store.load()).toBeNull()
    await store.save(baseline)
    const loaded = await store.load()
    expect(loaded).toEqual(baseline)
    expect(JSON.stringify(loaded)).not.toContain(source)
  })

  it('keys the baseline by local root so another folder reads as unsynced', async () => {
    const state = await root()
    const folderA = await root()
    const folderB = await root()
    await writeFile(join(folderA, 'value.txt'), 'content')
    const baseline = await baselineFor(folderA)
    await new SyncBaselineStore(state, PROJECT_ID, SESSION_ID, folderA).save(baseline)

    expect(await new SyncBaselineStore(state, PROJECT_ID, SESSION_ID, folderA).load()).toEqual(
      baseline,
    )
    expect(await new SyncBaselineStore(state, PROJECT_ID, SESSION_ID, folderB).load()).toBeNull()
  })

  it('fails closed on a corrupt baseline document', async () => {
    const state = await root()
    const source = await root()
    const store = new SyncBaselineStore(state, PROJECT_ID, SESSION_ID, source)
    await store.save(await baselineFor(source))
    const path = baselinePath(state, source)
    await writeFile(path, '{"schemaVersion":1,')
    await expect(store.load()).rejects.toBeInstanceOf(SyncBaselineStoreError)
    await expect(store.load()).rejects.toMatchObject({ code: 'CORRUPT_BASELINE' })
  })

  it('rejects a tampered checksum instead of trusting it', async () => {
    const state = await root()
    const source = await root()
    await writeFile(join(source, 'value.txt'), 'content')
    const baseline = await baselineFor(source)
    const path = baselinePath(state, source)
    await new SyncBaselineStore(state, PROJECT_ID, SESSION_ID, source).save(baseline)
    const parsed = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    await writeFile(path, JSON.stringify({ ...parsed, snapshotSha256: 'a'.repeat(64) }))
    await expect(
      new SyncBaselineStore(state, PROJECT_ID, SESSION_ID, source).load(),
    ).rejects.toMatchObject({
      code: 'CORRUPT_BASELINE',
    })
  })

  it('promotes a pending intent into the verified baseline without nesting', async () => {
    const state = await root()
    const source = await root()
    await writeFile(join(source, 'value.txt'), 'content')
    const baseline = await baselineFor(source)
    const store = new SyncBaselineStore(state, PROJECT_ID, SESSION_ID, source)
    const pending = {
      schemaVersion: 1 as const,
      operationId: OperationIdSchema.parse('33333333-3333-4333-8333-333333333333'),
      mode: 'push' as const,
      targetSide: 'remote' as const,
      baseline,
    }

    expect(await store.loadPending()).toBeNull()
    await store.savePending(pending)
    expect(await store.loadPending()).toEqual(pending)
    expect(await store.load()).toBeNull()

    await store.promotePending()
    expect(await store.load()).toEqual(baseline)
    expect(await store.loadPending()).toBeNull()
  })

  it('discards a pending intent without touching the verified baseline', async () => {
    const state = await root()
    const source = await root()
    await writeFile(join(source, 'value.txt'), 'content')
    const baseline = await baselineFor(source)
    const store = new SyncBaselineStore(state, PROJECT_ID, SESSION_ID, source)
    await store.save(baseline)
    await store.savePending({
      schemaVersion: 1,
      operationId: OperationIdSchema.parse('44444444-4444-4444-8444-444444444444'),
      mode: 'pull',
      targetSide: 'local',
      baseline,
    })
    await store.clearPending()
    expect(await store.loadPending()).toBeNull()
    expect(await store.load()).toEqual(baseline)
  })

  /**
   * Fix round 5: a host path in a URL's query or fragment is a host path, and
   * the baseline guard must refuse a document carrying one. A manifest path
   * may not hold a colon, so the shape a baseline can carry is the home path
   * `?q=~/.ssh/id_rsa`; before the round the guard read only the URL's path and
   * let it through.
   */
  it('refuses a baseline whose path hides a home path in a query value', async () => {
    const state = await root()
    const source = await root()
    const entries = [
      SyncSnapshotEntrySchema.parse({
        path: 'view?q=~/.ssh/id_rsa',
        type: 'file',
        size: 1,
        sha256: 'a'.repeat(64),
        mode: 0o644,
        linkTarget: null,
      }),
    ]
    const document = {
      schemaVersion: 1 as const,
      verified: true as const,
      verifiedAt: TIMESTAMP,
      snapshotSha256: createHash('sha256').update(canonicalSnapshotJsonl(entries)).digest('hex'),
      entries,
    }
    // The document is well-formed for the schema; only the safety guard
    // refuses it. That is what makes the refusal the guard's and not the
    // schema's.
    const parsed = VerifiedSyncBaselineSchema.parse(document)
    const store = new SyncBaselineStore(state, PROJECT_ID, SESSION_ID, source)
    await expect(store.save(parsed)).rejects.toMatchObject({ code: 'UNSAFE_BASELINE' })

    // A hand-written document is refused on load the same way.
    const path = baselinePath(state, source)
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, `${JSON.stringify(document)}\n`, 'utf8')
    await expect(store.load()).rejects.toMatchObject({ code: 'UNSAFE_BASELINE' })
  })

  it('fails closed on a corrupt pending document', async () => {
    const state = await root()
    const source = await root()
    const store = new SyncBaselineStore(state, PROJECT_ID, SESSION_ID, source)
    await store.save(await baselineFor(source))
    const path = baselinePath(state, source, 'pending-baseline.json')
    await writeFile(path, '{"schemaVersion":1,')
    await expect(store.loadPending()).rejects.toMatchObject({ code: 'CORRUPT_BASELINE' })
  })
})
