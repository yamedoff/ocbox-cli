import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createOcboxApiClient } from '../../src/api/client/index.js'
import { protocolEndpointsFromIssuer } from '../../src/auth/config.js'
import { credentialFromTokenPair, HostedTokenManager } from '../../src/auth/token-manager.js'
import { ProjectIdSchema, SessionIdSchema } from '../../src/domain/ids.js'
import { createCasTransport } from '../../src/providers/ocbox/cas.js'
import { type CasPage, casHash } from '../../src/sync/cas-contract.js'
import { addResendEntries, casStatePaths, readResendList } from '../../src/sync/cas-push.js'
import {
  renderSyncApplied,
  runSyncApply,
  runSyncDiff,
  type SyncContext,
} from '../../src/sync/service.js'
import {
  fixedClock,
  MemoryCredentialStore,
  TEST_KEY,
  TEST_NOW,
  tokenPair,
} from '../auth/doubles.js'

const HOSTED_SESSION = `ses_${'1'.repeat(30)}`
const roots: string[] = []
const servers: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((close) => close()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')

function file(path: string, content: string) {
  const bytes = Buffer.from(content)
  return {
    path,
    type: 'file' as const,
    hash: sha(bytes),
    size: bytes.length,
    mode: 420,
    parts: bytes.length === 0 ? [] : [{ hash: sha(bytes), offset: 0, size: bytes.length }],
  }
}

function page(index: number, files: ReturnType<typeof file>[]): CasPage {
  const blobs = [
    ...new Map(
      files.flatMap((entry) => entry.parts.map((part) => [part.hash, part.size] as const)),
    ).entries(),
  ]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([hash, size]) => ({ hash, size }))
  return { index, files: files as CasPage['files'], blobs }
}

function manifest(pages: CasPage[]) {
  return {
    syncId: 'a'.repeat(32),
    pageHashes: pages.map((entry) => casHash({ files: entry.files, blobs: entry.blobs })),
    fileCount: pages.reduce((total, entry) => total + entry.files.length, 0),
    totalBytes: pages.reduce(
      (total, entry) =>
        total +
        entry.files.reduce((bytes, item) => bytes + (item.type === 'file' ? item.size : 0), 0),
      0,
    ),
  }
}

interface RecordedRequest {
  readonly body: Record<string, unknown>
  readonly idempotencyKey: string | undefined
  readonly method: string
  readonly path: string
}

async function serve(
  handler: (request: RecordedRequest, response: ServerResponse) => void | Promise<void>,
): Promise<{ origin: string; requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = []
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const text = Buffer.concat(chunks).toString('utf8')
    const recorded: RecordedRequest = {
      body: text.length === 0 ? {} : (JSON.parse(text) as Record<string, unknown>),
      idempotencyKey:
        typeof request.headers['idempotency-key'] === 'string'
          ? request.headers['idempotency-key']
          : undefined,
      method: request.method ?? 'GET',
      path: request.url ?? '/',
    }
    requests.push(recorded)
    await handler(recorded, response)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  servers.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      ),
  )
  return { origin, requests }
}

function json(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, {
    'content-type': 'application/json',
    'x-request-id': 'req_test',
  })
  response.end(JSON.stringify(body))
}

async function contextFor(origin: string, localRoot: string): Promise<SyncContext> {
  const root = dirname(localRoot)
  const store = new MemoryCredentialStore()
  await store.set(TEST_KEY, credentialFromTokenPair(tokenPair('a'), TEST_NOW))
  const tokens = new HostedTokenManager({
    clock: fixedClock(TEST_NOW),
    expirySkewMilliseconds: 30_000,
    key: TEST_KEY,
    refresh: () => Promise.resolve(tokenPair('b')),
    store,
  })
  const api = createOcboxApiClient({
    protocol: protocolEndpointsFromIssuer(origin),
    tokens,
  })
  const transport = createCasTransport(api, HOSTED_SESSION)
  return {
    providerName: 'ocbox',
    projectId: ProjectIdSchema.parse('11111111-1111-4111-8111-111111111111'),
    sessionId: SessionIdSchema.parse('22222222-2222-4222-8222-222222222222'),
    stateDirectory: join(root, 'state'),
    localRoot,
    remoteRoot: join(root, 'remote'),
    casTransport: transport,
    casReadTransport: transport,
  }
}

async function localRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ocbox-cas-fast-'))
  roots.push(root)
  const local = join(root, 'local')
  await mkdir(local)
  return local
}

const options = {
  cliRules: [],
  delete: false,
  yes: false,
  interactive: false,
  confirm: async () => false,
  pause: async () => {},
}

function v2Routes(request: RecordedRequest, response: ServerResponse, pages: CasPage[]): boolean {
  if (request.path.endsWith('/source/cas/plan')) {
    json(response, {
      version: 2,
      planId: `casdo_${'a'.repeat(30)}`,
      state: 'uploading',
      expiresAt: Date.now() + 60_000,
      replayed: false,
      missing: [],
    })
    return true
  }
  if (request.path.endsWith('/source/cas/apply')) {
    json(response, {
      version: 2,
      planId: `casdo_${'a'.repeat(30)}`,
      state: 'succeeded',
      expiresAt: Date.now() + 60_000,
      replayed: false,
      fetchedBlobs: 0,
      fetchedBytes: 0,
    })
    return true
  }
  if (request.path.endsWith('/source/cas/snapshot')) {
    json(response, {
      version: 2,
      snapshotId: `cssnap_${'a'.repeat(30)}`,
      state: 'succeeded',
      expiresAt: Date.now() + 60_000,
      replayed: false,
      manifest: manifest(pages),
      page: pages[0],
    })
    return true
  }
  return false
}

describe('CAS v3 fast re-sync', () => {
  it('stops after the check when the tree is unchanged', async () => {
    const local = await localRoot()
    await writeFile(join(local, 'a.txt'), 'one')
    const pages = [page(0, [file('a.txt', 'one')])]
    let checkState: 'unchanged' | 'changed' = 'changed'
    const { origin, requests } = await serve((request, response) => {
      if (request.path.endsWith('/source/cas/check')) {
        json(response, {
          version: 3,
          state: checkState,
          changedPaths: [],
          changedCount: 0,
          editedPaths: [],
          editedCount: 0,
          replayed: false,
        })
        return
      }
      if (!v2Routes(request, response, pages))
        json(response, { error: { code: 'NOT_FOUND', message: 'not found' } }, 404)
    })
    const context = await contextFor(origin, local)
    await runSyncApply(context, 'push', options)
    const before = requests.length
    checkState = 'unchanged'
    const view = await runSyncApply(context, 'push', options)
    expect(requests.length - before).toBe(1)
    expect(requests.at(-1)?.path).toContain('/source/cas/check')
    expect(renderSyncApplied(view)).toBe('Source unchanged.')
  })

  it('uses the fast apply for a one-file change', async () => {
    const local = await localRoot()
    await writeFile(join(local, 'a.txt'), 'one')
    const pages = [page(0, [file('a.txt', 'one')])]
    const fastBodies: Record<string, unknown>[] = []
    const { origin, requests } = await serve((request, response) => {
      if (request.path.endsWith('/source/cas/check')) {
        json(response, {
          version: 3,
          state: 'changed',
          changedPaths: ['a.txt'],
          changedCount: 1,
          editedPaths: [],
          editedCount: 0,
          replayed: false,
        })
        return
      }
      if (request.path.endsWith('/source/cas/fast')) {
        fastBodies.push(request.body)
        json(response, {
          version: 3,
          state: 'applied',
          fingerprint: request.body['fingerprint'],
          missing: [],
          writtenFiles: 1,
          linkedFiles: 0,
          removedFiles: 0,
          fetchedBlobs: 0,
          fetchedBytes: 0,
          replayed: false,
        })
        return
      }
      if (!v2Routes(request, response, pages))
        json(response, { error: { code: 'NOT_FOUND', message: 'not found' } }, 404)
    })
    const context = await contextFor(origin, local)
    await runSyncApply(context, 'push', options)
    const plansBefore = requests.filter((entry) => entry.path.endsWith('/source/cas/plan')).length
    await writeFile(join(local, 'a.txt'), 'two')
    const view = await runSyncApply(context, 'push', options)
    expect(fastBodies).toHaveLength(1)
    expect(fastBodies[0]?.['files']).toEqual([
      expect.objectContaining({ path: 'a.txt', type: 'file' }),
    ])
    expect(requests.filter((entry) => entry.path.endsWith('/source/cas/plan'))).toHaveLength(
      plansBefore,
    )
    expect(renderSyncApplied(view)).toContain('1 modification(s)')
  })

  it('pushes a delete-then-re-add as a plain addition despite a stale box tombstone', async () => {
    const local = await localRoot()
    await writeFile(join(local, 'a.txt'), 'one')
    let pages = [page(0, [file('a.txt', 'one')])]
    const fastBodies: Record<string, unknown>[] = []
    let checks = 0
    const { origin } = await serve((request, response) => {
      if (request.path.endsWith('/source/cas/check')) {
        const check = checks++
        json(response, {
          version: 3,
          state: 'changed',
          changedPaths: check === 2 ? ['a.txt'] : [],
          changedCount: check === 2 ? 1 : 0,
          // The re-add check still names the deletion tombstone, although the
          // box snapshot no longer contains the file.
          editedPaths: check === 2 ? ['a.txt'] : [],
          editedCount: check === 2 ? 1 : 0,
          replayed: false,
        })
        return
      }
      if (request.path.endsWith('/source/cas/fast')) {
        fastBodies.push(request.body)
        json(response, {
          version: 3,
          state: 'applied',
          fingerprint: request.body['fingerprint'],
          missing: [],
          writtenFiles: 1,
          linkedFiles: 0,
          removedFiles: 0,
          fetchedBlobs: 0,
          fetchedBytes: 0,
          replayed: false,
        })
        return
      }
      if (!v2Routes(request, response, pages))
        json(response, { error: { code: 'NOT_FOUND', message: 'not found' } }, 404)
    })
    const context = await contextFor(origin, local)
    await runSyncApply(context, 'push', options)

    await rm(join(local, 'a.txt'))
    pages = [page(0, [])]
    await runSyncApply(context, 'push', { ...options, delete: true, yes: true })
    expect(fastBodies[0]?.['deletedPaths']).toEqual(['a.txt'])

    await writeFile(join(local, 'a.txt'), 'recreated')
    const diff = await runSyncDiff(context, { cliRules: [], pause: async () => {} })
    expect(diff.additions).toEqual([{ side: 'local', kind: 'addition', path: 'a.txt' }])
    expect(diff.deletions).toEqual([])
    expect(diff.conflicts).toEqual([])

    const view = await runSyncApply(context, 'push', options)
    expect(view.additions).toEqual([{ side: 'local', kind: 'file', path: 'a.txt' }])
    expect(fastBodies[1]?.['deletedPaths']).toEqual([])
    expect(fastBodies[1]?.['files']).toEqual([
      expect.objectContaining({ path: 'a.txt', type: 'file' }),
    ])
    expect(renderSyncApplied(view)).toContain('1 addition(s), 0 modification(s), 0 deletion(s)')
  })

  it('never sends ignore-matched or secret-looking files in the fast apply', async () => {
    const local = await localRoot()
    await writeFile(join(local, 'a.txt'), 'one')
    await writeFile(join(local, '.gitignore'), '.env\nignored.txt\nignored-later.txt\n')
    await writeFile(join(local, '.env'), 'SECRET_TOKEN=do-not-upload')
    await writeFile(join(local, 'ignored.txt'), 'gitignore-content')
    const pages = [page(0, [file('a.txt', 'one')])]
    const fastBodies: Record<string, unknown>[] = []
    const checkBodies: Record<string, unknown>[] = []
    const { origin } = await serve((request, response) => {
      if (request.path.endsWith('/source/cas/check')) {
        checkBodies.push(request.body)
        json(response, {
          version: 3,
          state: 'changed',
          changedPaths: ['a.txt'],
          changedCount: 1,
          editedPaths: [],
          editedCount: 0,
          replayed: false,
        })
        return
      }
      if (request.path.endsWith('/source/cas/fast')) {
        fastBodies.push(request.body)
        json(response, {
          version: 3,
          state: 'applied',
          fingerprint: request.body['fingerprint'],
          missing: [],
          writtenFiles: 1,
          linkedFiles: 0,
          removedFiles: 0,
          fetchedBlobs: 0,
          fetchedBytes: 0,
          replayed: false,
        })
        return
      }
      if (!v2Routes(request, response, pages))
        json(response, { error: { code: 'NOT_FOUND', message: 'not found' } }, 404)
    })
    const context = await contextFor(origin, local)
    await runSyncApply(context, 'push', options)
    // A new ignored file and a rotated secret appear beside a visible edit; the
    // fast delta must carry only the visible file.
    await writeFile(join(local, 'a.txt'), 'two')
    await writeFile(join(local, 'ignored-later.txt'), 'later-secret')
    await writeFile(join(local, '.env'), 'SECRET_TOKEN=rotated-do-not-upload')
    await runSyncApply(context, 'push', options)

    expect(fastBodies).toHaveLength(1)
    const fast = fastBodies[0] ?? {}
    const files = fast['files'] as { path: string }[]
    expect(files.map((entry) => entry.path)).toEqual(['a.txt'])
    expect(fast['deletedPaths']).toEqual([])
    expect(checkBodies.at(-1)?.['changedPaths']).toEqual(['a.txt'])
    for (const path of ['.env', 'ignored.txt', 'ignored-later.txt'])
      expect(files.some((entry) => entry.path === path)).toBe(false)
    const blobHashes = (fast['blobs'] as { hash: string }[]).map((blob) => blob.hash)
    for (const secret of [
      'SECRET_TOKEN=do-not-upload',
      'SECRET_TOKEN=rotated-do-not-upload',
      'gitignore-content',
      'later-secret',
    ])
      expect(blobHashes).not.toContain(sha(secret))
  })

  it('resends the files a pull wrote, then clears the list once the box applied them', async () => {
    // A pull writes box files locally without changing the box's applied record, so the box
    // still counts them as edited on its side. The next push must name them in its delta or
    // the box refuses it as a box-side edit (OCB-K5).
    const local = await localRoot()
    await writeFile(join(local, 'a.txt'), 'one')
    await writeFile(join(local, 'b.txt'), 'bee')
    const pages = [page(0, [file('a.txt', 'one'), file('b.txt', 'bee')])]
    const fastBodies: Record<string, unknown>[] = []
    // A real box has applied nothing before the first push, so it reports no edits yet.
    let checks = 0
    const { origin } = await serve((request, response) => {
      if (request.path.endsWith('/source/cas/check')) {
        json(response, {
          version: 3,
          state: 'changed',
          changedPaths: [],
          changedCount: 0,
          ...(checks++ === 0
            ? { editedPaths: [], editedCount: 0 }
            : { editedPaths: ['a.txt'], editedCount: 1 }),
          replayed: false,
        })
        return
      }
      if (request.path.endsWith('/source/cas/fast')) {
        fastBodies.push(request.body)
        json(response, {
          version: 3,
          state: 'applied',
          fingerprint: request.body['fingerprint'],
          missing: [],
          writtenFiles: 2,
          linkedFiles: 0,
          removedFiles: 0,
          fetchedBlobs: 0,
          fetchedBytes: 0,
          replayed: false,
        })
        return
      }
      if (!v2Routes(request, response, pages))
        json(response, { error: { code: 'NOT_FOUND', message: 'not found' } }, 404)
    })
    const context = await contextFor(origin, local)
    await runSyncApply(context, 'push', options)
    const scope = context.casTransport?.scope
    if (scope === undefined) throw new Error('no CAS transport')
    const { resendPath } = casStatePaths(context, scope)
    // As a pull leaves it: a.txt was written from the box and is unchanged locally since.
    const aHash = createHash('sha256')
      .update(await readFile(join(local, 'a.txt')))
      .digest('hex')
    await addResendEntries(resendPath, [['a.txt', aHash]])
    await writeFile(join(local, 'b.txt'), 'bee two')
    await runSyncApply(context, 'push', options)
    expect(fastBodies).toHaveLength(1)
    const files = (fastBodies[0]?.['files'] ?? []) as { path: string }[]
    const sent = files.map((f) => f.path).sort()
    expect(sent).toEqual(['a.txt', 'b.txt'])
    expect((await readResendList(resendPath)).size).toBe(0)
  })

  it.each(['box addition', 'recreated'])(
    'keeps a post-delete remote addition with %s content out of the tombstone bypass',
    async (remoteContent) => {
      const local = await localRoot()
      await writeFile(join(local, 'a.txt'), 'one')
      let pages = [page(0, [file('a.txt', 'one')])]
      const fastBodies: Record<string, unknown>[] = []
      let checks = 0
      const { origin } = await serve((request, response) => {
        if (request.path.endsWith('/source/cas/check')) {
          const check = checks++
          json(response, {
            version: 3,
            state: 'changed',
            changedPaths: check === 2 ? ['a.txt'] : [],
            changedCount: check === 2 ? 1 : 0,
            editedPaths: check === 2 ? ['a.txt'] : [],
            editedCount: check === 2 ? 1 : 0,
            replayed: false,
          })
          return
        }
        if (request.path.endsWith('/source/cas/fast')) {
          fastBodies.push(request.body)
          json(response, {
            version: 3,
            state: 'applied',
            fingerprint: request.body['fingerprint'],
            missing: [],
            writtenFiles: 0,
            linkedFiles: 0,
            removedFiles: 0,
            fetchedBlobs: 0,
            fetchedBytes: 0,
            replayed: false,
          })
          return
        }
        if (!v2Routes(request, response, pages))
          json(response, { error: { code: 'NOT_FOUND', message: 'not found' } }, 404)
      })
      const context = await contextFor(origin, local)
      await runSyncApply(context, 'push', options)

      // The delete makes both the client baseline and box tree empty before
      // either side adds the path again.
      await rm(join(local, 'a.txt'))
      pages = [page(0, [])]
      await runSyncApply(context, 'push', { ...options, delete: true, yes: true })
      expect(fastBodies).toHaveLength(1)

      await writeFile(join(local, 'a.txt'), 'recreated')
      pages = [page(0, [file('a.txt', remoteContent)])]
      const diff = await runSyncDiff(context, { cliRules: [], pause: async () => {} })
      expect(diff.additions).toEqual([
        { side: 'local', kind: 'addition', path: 'a.txt' },
        { side: 'remote', kind: 'addition', path: 'a.txt' },
      ])
      if (remoteContent === 'recreated') expect(diff.conflicts).toEqual([])
      else
        expect(diff.conflicts).toEqual([
          expect.objectContaining({ kind: 'both-changed', path: 'a.txt' }),
        ])

      await expect(runSyncApply(context, 'push', options)).rejects.toMatchObject({
        code: 'SYNC_CONFLICT',
        details: { paths: ['a.txt'] },
      })
      // Only the deletion was applied; neither a differing nor an equal-content
      // box addition is overwritten by the local re-add.
      expect(fastBodies).toHaveLength(1)
    },
  )

  it('falls back to the v2 cycle when the server has no check route', async () => {
    const local = await localRoot()
    await writeFile(join(local, 'a.txt'), 'one')
    const pages = [page(0, [file('a.txt', 'one')])]
    const { origin, requests } = await serve((request, response) => {
      if (request.path.endsWith('/source/cas/check')) {
        json(response, { error: { code: 'NOT_FOUND', message: 'not found' } }, 404)
        return
      }
      if (!v2Routes(request, response, pages))
        json(response, { error: { code: 'NOT_FOUND', message: 'not found' } }, 404)
    })
    const context = await contextFor(origin, local)
    const view = await runSyncApply(context, 'push', options)
    expect(requests.some((entry) => entry.path.endsWith('/source/cas/check'))).toBe(true)
    expect(requests.some((entry) => entry.path.endsWith('/source/cas/plan'))).toBe(true)
    expect(requests.some((entry) => entry.path.endsWith('/source/cas/apply'))).toBe(true)
    expect(renderSyncApplied(view)).toContain('Source synced: 1 addition(s)')
  })
})
