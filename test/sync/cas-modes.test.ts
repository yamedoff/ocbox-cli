import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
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
import { casHash, type CasFile, type CasPage } from '../../src/sync/cas-contract.js'
import { runSyncApply, type SyncApplyOptions, type SyncContext } from '../../src/sync/service.js'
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

/** A mode assertion is only meaningful where the POSIX execute bit exists. */
const posixOnly = process.platform === 'win32' ? it.skip : it

function json(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, {
    'content-type': 'application/json',
    'x-request-id': 'req_test',
  })
  response.end(JSON.stringify(body))
}

interface RecordedRequest {
  readonly body: Record<string, unknown>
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
      // Blob uploads are raw bytes, not JSON: only control calls are parsed.
      body:
        request.method === 'PUT'
          ? {}
          : text.length === 0
            ? {}
            : (JSON.parse(text) as Record<string, unknown>),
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

async function contextFor(origin: string, localRoot: string): Promise<SyncContext> {
  const state = join(dirname(localRoot), 'state')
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
    stateDirectory: state,
    localRoot,
    remoteRoot: join(dirname(localRoot), 'remote'),
    casTransport: transport,
    casReadTransport: transport,
  }
}

async function localRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  const local = join(root, 'local')
  await mkdir(local)
  return local
}

const options: SyncApplyOptions = {
  cliRules: [],
  delete: false,
  yes: false,
  interactive: false,
  confirm: async () => false,
  pause: async () => {},
}

const filesOf = (body: Record<string, unknown>): CasFile[] =>
  (body['files'] as CasFile[] | undefined) ?? []
const modeOf = (files: readonly CasFile[], path: string): number | undefined => {
  const file = files.find((entry) => entry.path === path)
  return file?.type === 'file' ? file.mode : undefined
}

describe('executable mode through the CAS lanes', () => {
  posixOnly('sends mode 493 for an executable on the v2 full push', async () => {
    const local = await localRoot('ocbox-cas-modes-v2-')
    await writeFile(join(local, 'run.sh'), '#!/bin/sh\necho hi\n')
    await chmod(join(local, 'run.sh'), 0o755)
    await writeFile(join(local, 'data.txt'), 'data')
    await chmod(join(local, 'data.txt'), 0o644)

    const planPages: CasPage[] = []
    const blobs = new Map<string, { hash: string; size: number }>()
    const { origin, requests } = await serve((request, response) => {
      if (request.method === 'PUT') {
        response.writeHead(200)
        response.end()
        return
      }
      if (request.path.endsWith('/source/cas/plan')) {
        const page = request.body['page'] as CasPage
        planPages.push(page)
        const missing = page.blobs
          .filter((blob) => !blobs.has(blob.hash))
          .map((blob) => ({ ...blob, url: `${origin}/upload/${blob.hash}` }))
        for (const blob of page.blobs) blobs.set(blob.hash, blob)
        json(response, {
          version: 2,
          planId: `casdo_${'a'.repeat(30)}`,
          state: 'uploading',
          expiresAt: Date.now() + 60_000,
          replayed: false,
          missing,
        })
        return
      }
      if (request.path.endsWith('/source/cas/apply')) {
        json(response, {
          version: 2,
          planId: `casdo_${'a'.repeat(30)}`,
          state: 'succeeded',
          expiresAt: Date.now() + 60_000,
          replayed: false,
          fetchedBlobs: blobs.size,
          fetchedBytes: 0,
        })
        return
      }
      return json(response, { error: { code: 'NOT_FOUND', message: 'not found' } }, 404)
    })
    const context = await contextFor(origin, local)
    await runSyncApply(context, 'push', options)

    // The plan request carries the page the CLI built from its own scan.
    expect(planPages).toHaveLength(1)
    const sent = planPages[0]?.files ?? []
    expect(modeOf(sent, 'run.sh')).toBe(493)
    expect(modeOf(sent, 'data.txt')).toBe(420)
    expect(requests.some((request) => request.path.endsWith('/source/cas/plan'))).toBe(true)
  })

  posixOnly('sends mode 493 for an executable on the v3 fast push', async () => {
    const local = await localRoot('ocbox-cas-modes-v3-')
    await writeFile(join(local, 'run.sh'), '#!/bin/sh\necho v1\n')
    await chmod(join(local, 'run.sh'), 0o755)
    await writeFile(join(local, 'data.txt'), 'v1')
    await chmod(join(local, 'data.txt'), 0o644)

    let fastBodies: Record<string, unknown>[] = []
    let uploaded = false
    const { origin } = await serve((request, response) => {
      if (request.method === 'PUT') {
        uploaded = true
        response.writeHead(200)
        response.end()
        return
      }
      if (request.path.endsWith('/source/cas/check')) {
        const changed = (request.body['changedPaths'] as string[] | undefined) ?? []
        // The first push has no applied record on the box: report a change but no
        // box edits, so the local delta takes the fast apply.
        json(response, {
          version: 3,
          state: 'changed',
          changedPaths: changed,
          changedCount: changed.length,
          editedPaths: [],
          editedCount: 0,
          replayed: false,
        })
        return
      }
      if (request.path.endsWith('/source/cas/fast')) {
        fastBodies.push(request.body)
        const files = filesOf(request.body)
        // Ask for the changed blobs first, then report the apply as done.
        const missing = uploaded
          ? []
          : (request.body['blobs'] as { hash: string; size: number }[]).map((blob) => ({
              ...blob,
              url: `${origin}/upload/${blob.hash}`,
            }))
        json(response, {
          version: 3,
          state: missing.length > 0 ? 'awaiting_blobs' : 'applied',
          fingerprint: request.body['fingerprint'],
          missing,
          writtenFiles: missing.length > 0 ? 0 : files.length,
          linkedFiles: 0,
          removedFiles: 0,
          fetchedBlobs: 0,
          fetchedBytes: 0,
          replayed: false,
        })
        return
      }
      // The first push has no applied record on the box, so it takes the full
      // v2 cycle; this mock only serves it to establish the local state.
      if (request.path.endsWith('/source/cas/plan')) {
        const page = request.body['page'] as CasPage
        uploaded = false
        json(response, {
          version: 2,
          planId: `casdo_${'a'.repeat(30)}`,
          state: 'uploading',
          expiresAt: Date.now() + 60_000,
          replayed: false,
          missing: page.blobs.map((blob) => ({ ...blob, url: `${origin}/upload/${blob.hash}` })),
        })
        return
      }
      if (request.path.endsWith('/source/cas/apply')) {
        uploaded = false
        json(response, {
          version: 2,
          planId: `casdo_${'a'.repeat(30)}`,
          state: 'succeeded',
          expiresAt: Date.now() + 60_000,
          replayed: false,
          fetchedBlobs: 0,
          fetchedBytes: 0,
        })
        return
      }
      return json(response, { error: { code: 'NOT_FOUND', message: 'not found' } }, 404)
    })
    const context = await contextFor(origin, local)
    // The first push builds state and baseline without the fast lane.
    await runSyncApply(context, 'push', options)

    fastBodies = []
    const executable = join(local, 'run.sh')
    await writeFile(executable, '#!/bin/sh\necho v2\n')
    await chmod(executable, 0o755)
    await runSyncApply(context, 'push', options)

    // One request asks for the changed blob, the replay reports the apply, and
    // both name the same delta: the executable carries its execute bit.
    expect(fastBodies).toHaveLength(2)
    for (const body of fastBodies) {
      expect(modeOf(filesOf(body), 'run.sh')).toBe(493)
      expect(filesOf(body).map((file) => file.path)).toEqual(['run.sh'])
    }
  })

  posixOnly('applies mode 493 to a pulled executable file', async () => {
    const local = await localRoot('ocbox-cas-modes-pull-')
    const bytes = Buffer.from('#!/bin/sh\necho box\n')
    const hash = createHash('sha256').update(bytes).digest('hex')
    const executable = {
      path: 'run.sh',
      type: 'file',
      hash,
      size: bytes.length,
      mode: 493,
      parts: [{ hash, offset: 0, size: bytes.length }],
    }
    const page = {
      index: 0,
      files: [executable],
      blobs: [{ hash, size: bytes.length }],
    } as unknown as CasPage
    const manifest = {
      syncId: 'a'.repeat(32),
      pageHashes: [casHash({ files: page.files, blobs: page.blobs })],
      fileCount: 1,
      totalBytes: bytes.length,
    }
    const { origin } = await serve((request, response) => {
      if (request.path.endsWith('/source/cas/snapshot'))
        return json(response, {
          version: 2,
          snapshotId: `cssnap_${'a'.repeat(30)}`,
          state: 'succeeded',
          expiresAt: Date.now() + 60_000,
          replayed: false,
          manifest,
          page,
        })
      if (request.path.endsWith('/source/cas/pull'))
        return json(response, {
          version: 2,
          pullId: `caspull_${'b'.repeat(30)}`,
          snapshotId: `cssnap_${'a'.repeat(30)}`,
          state: 'succeeded',
          expiresAt: Date.now() + 60_000,
          replayed: false,
          blobs: [{ hash, size: bytes.length, url: `${origin}/blob/${hash}` }],
          nextCursor: null,
        })
      if (request.path.startsWith('/blob/')) {
        response.writeHead(200, { 'content-type': 'application/octet-stream' })
        response.end(bytes)
        return
      }
      return json(response, { error: { code: 'NOT_FOUND', message: 'not found' } }, 404)
    })
    const context = await contextFor(origin, local)
    const view = await runSyncApply(context, 'pull', options)
    expect(view.pulledFiles).toEqual(['run.sh'])
    expect(await readFile(join(local, 'run.sh'))).toEqual(bytes)
    expect(((await stat(join(local, 'run.sh'))).mode & 0o777).toString(8)).toBe('755')
  })
})
