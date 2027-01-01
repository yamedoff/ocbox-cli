import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Api } from '../../src/account/api.js'
import { closeConnections } from '../../src/account/http.js'
import { TargetError } from '../../src/targets/contract.js'
import {
  type CutEvent,
  INSIDE,
  Limiter,
  PATIENCE,
  sendLarge,
} from '../../src/targets/large-push.js'

interface ServiceCall {
  readonly line: string
  readonly token: string
  readonly headers: Readonly<Record<string, string | string[] | undefined>>
  readonly body: Record<string, unknown>
}

interface PutCall {
  readonly url: string
  readonly authorization: string | undefined
  readonly contentType: string | undefined
  readonly bytes: Buffer
}

/** `handled`: the test's own answer was sent; otherwise the service answers as by default. */
type Answer = 'handled' | undefined

const PIECE_COUNT = 40
const hashOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

let server: Server
let base: string
let serviceCalls: ServiceCall[]
let putCalls: PutCall[]
let onService: (call: ServiceCall, response: ServerResponse) => Answer | undefined
let onPut: (call: PutCall, response: ServerResponse) => void
/** Where each piece's bytes ended up, by hash. */
let stored: Map<string, Buffer>
/** Hashes the service says its store already has. */
let inStore: Set<string>
/** The version of a piece's address: one new address per piece and request. */
const issued = new Map<string, number>()
/** Pieces whose address is told to expire in the past, or near it. */
let expiry: Map<string, number>
let uploadDelayMs = 0
let activePuts = 0
let mostPuts = 0
let environment: Record<string, string>

beforeEach(async () => {
  // Every piece is uploaded, except in the tests of what goes inside the request.
  Object.assign(INSIDE, { wholeBytes: 0, tailBytes: 0 })
  serviceCalls = []
  putCalls = []
  stored = new Map()
  inStore = new Set()
  expiry = new Map()
  issued.clear()
  uploadDelayMs = 0
  activePuts = 0
  mostPuts = 0
  onService = () => undefined
  onPut = (call, response) => {
    stored.set(hashOf(call.bytes), call.bytes)
    response.writeHead(200)
    response.end()
  }
  server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => void chunks.push(chunk))
    request.on('end', () => {
      const bytes = Buffer.concat(chunks)
      if (request.method === 'PUT') {
        activePuts += 1
        mostPuts = Math.max(mostPuts, activePuts)
        const call: PutCall = {
          url: request.url ?? '',
          authorization: request.headers.authorization,
          contentType: request.headers['content-type'],
          bytes,
        }
        putCalls.push(call)
        const finish = (): void => {
          activePuts -= 1
          onPut(call, response)
        }
        if (uploadDelayMs > 0) setTimeout(finish, uploadDelayMs)
        else finish()
        return
      }
      const text = bytes.toString('utf8')
      const call: ServiceCall = {
        line: `${request.method} ${request.url}`,
        token: request.headers.authorization ?? '',
        headers: request.headers,
        body: JSON.parse(text || '{}') as Record<string, unknown>,
      }
      serviceCalls.push(call)
      if (onService(call, response) !== 'handled') answerService(call, response)
    })
  })
  await new Promise<void>((resolve) => void server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  environment = { OCBOX_API_URL: base, OCBOX_TOKEN: 'given' }
})

afterEach(() => {
  Object.assign(PATIENCE, patience)
  Object.assign(INSIDE, inside)
  server.closeAllConnections()
  server.close()
  closeConnections()
})

const patience = { ...PATIENCE }
const inside = { ...INSIDE }

/** The service's own answers: pieces and the large push, in the simplest way. */
function answerService(call: ServiceCall, response: ServerResponse): void {
  if (call.line.endsWith('/source/pieces')) {
    const body = call.body as {
      pieces: readonly { hash: string; size: number }[]
    }
    const pieces = body.pieces.map(({ hash, size }) => {
      if (inStore.has(hash)) return { hash, size, url: null, expiresAt: Date.now() + 60_000 }
      const n = (issued.get(hash) ?? 0) + 1
      issued.set(hash, n)
      const expiresAt = expiry.get(hash) ?? Date.now() + 60_000
      return { hash, size, url: `${base}/put/${hash}/${n}`, expiresAt }
    })
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ pieces }))
    return
  }
  if (call.line.endsWith('/source/large')) {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ state: 'succeeded' }))
  }
}

const piece = (at: number, size = 1024): CutEvent => {
  const bytes = Buffer.alloc(size, at % 251)
  return { kind: 'piece', hash: hashOf(bytes), stored: size, bytes }
}

const head = { fingerprint: 'f'.repeat(64), total: 0 }

/** A cut of `count` pieces, numbered, giving the head first. */
function makeCut(
  count = PIECE_COUNT,
  size = 1024,
): {
  cut: () => AsyncIterable<CutEvent>
  pieces: Extract<CutEvent, { kind: 'piece' }>[]
  cuts: () => number
} {
  const pieces = Array.from(
    { length: count },
    (_, at) => piece(at, size) as Extract<CutEvent, { kind: 'piece' }>,
  )
  let calls = 0
  return {
    cut: () => {
      calls += 1
      return (async function* () {
        yield { kind: 'head', head } as CutEvent
        for (const one of pieces) yield one
      })()
    },
    pieces,
    cuts: () => calls,
  }
}

async function push(options: {
  cut: () => AsyncIterable<CutEvent>
  signal?: AbortSignal
  mayReplace?: (path: string, base: string | null) => boolean
  keep?: readonly string[]
  progress?: (state: { sentBytes: number; stage: 'sending' | 'placing' }) => void
}) {
  return sendLarge({
    api: new Api(environment),
    box: 'ses_1',
    cut: options.cut,
    ...(options.mayReplace === undefined ? {} : { mayReplace: options.mayReplace }),
    ...(options.keep === undefined ? {} : { keep: options.keep }),
    signal: options.signal ?? new AbortController().signal,
    ...(options.progress === undefined ? {} : { progress: options.progress }),
  })
}

/** The hashes of the pieces that came inside one call, each checked against its bytes. */
const broughtBy = (call: ServiceCall | undefined): string[] =>
  ((call?.body['inline'] ?? []) as readonly { hash: string; content: string }[]).map((one) => {
    expect(hashOf(Buffer.from(one.content, 'base64'))).toBe(one.hash)
    return one.hash
  })

const pieceCalls = () => serviceCalls.filter((call) => call.line.endsWith('/source/pieces'))
const largeCalls = () => serviceCalls.filter((call) => call.line.endsWith('/source/large'))

describe('a large push', () => {
  it('uploads every missing piece once, within the group and upload limits', async () => {
    uploadDelayMs = 2
    const { cut, pieces } = makeCut(40)
    inStore.add(pieces[0]?.hash as string)
    inStore.add(pieces[17]?.hash as string)
    /** One hash appears twice in the cut. */
    const twice = (): AsyncIterable<CutEvent> =>
      (async function* () {
        yield { kind: 'head', head } as CutEvent
        for (const [at, one] of pieces.entries()) {
          yield one
          if (at === 5) yield one
        }
      })()
    let taken = 0
    const counting = (): AsyncIterable<CutEvent> =>
      (async function* () {
        for await (const event of twice()) {
          if (event.kind === 'piece') taken += 1
          yield event
        }
      })()
    const outcome = await push({ cut: counting })
    expect(outcome).toEqual({ kind: 'applied' })
    // Every missing piece arrived exactly once, with its own bytes.
    for (const one of pieces) {
      const expected = inStore.has(one.hash) ? undefined : one.hash
      const arrivals = putCalls.filter((call) => hashOf(call.bytes) === one.hash)
      expect(arrivals).toHaveLength(expected === undefined ? 0 : 1)
      if (arrivals[0] !== undefined)
        expect(arrivals[0].bytes.equals(one.bytes as Buffer)).toBe(true)
    }
    expect(putCalls).toHaveLength(pieces.length - inStore.size)
    // The twice-listed hash was asked about once too.
    const asked = pieceCalls().flatMap((call) =>
      (call.body['pieces'] as readonly { hash: string }[]).map((p) => p.hash),
    )
    expect(asked.filter((h) => h === pieces[5]?.hash)).toHaveLength(1)
    expect(mostPuts).toBeLessThanOrEqual(8)
    // The first piece does not wait for the others to be cut.
    expect(pieceCalls()[0]?.body['pieces']).toHaveLength(1)
    // No group has more than 16 pieces.
    for (const call of pieceCalls()) {
      expect((call.body['pieces'] as readonly unknown[]).length).toBeLessThanOrEqual(16)
    }
    expect(taken).toBeGreaterThan(30)
  })

  it('never holds more than two full groups while the upload is slow', async () => {
    uploadDelayMs = 20
    const size = 4 * 1024 * 1024
    const { cut, pieces } = makeCut(24, size)
    let read = 0
    let mostAhead = 0
    let putsDone = 0
    onPut = (call, response) => {
      stored.set(hashOf(call.bytes), call.bytes)
      putsDone += 1
      response.writeHead(200)
      response.end()
    }
    const timer = setInterval(() => {
      // What is read and not yet uploaded is never more than two full groups of 32 MiB.
      mostAhead = Math.max(mostAhead, (read - putsDone) * size)
    }, 2)
    const watching = (): AsyncIterable<CutEvent> =>
      (async function* () {
        for await (const event of cut()) {
          if (event.kind === 'piece') read += 1
          yield event
        }
      })()
    try {
      expect(await push({ cut: watching })).toEqual({ kind: 'applied' })
    } finally {
      clearInterval(timer)
    }
    expect(putCalls).toHaveLength(pieces.length)
    expect(mostAhead).toBeLessThanOrEqual(64 * 1024 * 1024)
  })

  it('sends a PUT that fails twice again after a pause', async () => {
    Object.assign(PATIENCE, { putBackoffMs: [5, 5, 5, 5] })
    const { cut, pieces } = makeCut(2)
    let failed = 0
    onPut = (call, response) => {
      failed += 1
      if (failed <= 2) {
        response.writeHead(503)
        response.end()
        return
      }
      stored.set(hashOf(call.bytes), call.bytes)
      response.writeHead(200)
      response.end()
    }
    expect(await push({ cut })).toEqual({ kind: 'applied' })
    // One of the two pieces was accepted on each try; 3 tries for one of them at most.
    expect(putCalls.length).toBeGreaterThanOrEqual(3)
    expect(putCalls.length).toBeLessThanOrEqual(4)
    expect(stored.size).toBe(pieces.length)
  })

  it('asks for a new address when a PUT is refused with 403', async () => {
    const { cut } = makeCut(1)
    const addresses = new Set<string>()
    onPut = (call, response) => {
      addresses.add(call.url)
      if (addresses.size === 1) {
        response.writeHead(403)
        response.end()
        return
      }
      stored.set(hashOf(call.bytes), call.bytes)
      response.writeHead(200)
      response.end()
    }
    expect(await push({ cut })).toEqual({ kind: 'applied' })
    expect(addresses.size).toBe(2)
    expect(pieceCalls().length).toBeGreaterThanOrEqual(2)
  })

  it('fails after five tries when a PUT always fails, naming no address', async () => {
    Object.assign(PATIENCE, { putBackoffMs: [1, 1, 1, 1] })
    const { cut } = makeCut(2)
    onPut = (_call, response) => {
      response.writeHead(503)
      response.end()
    }
    let message = ''
    try {
      await push({ cut })
    } catch (error) {
      expect(error).toBeInstanceOf(TargetError)
      message = (error as Error).message
    }
    expect(message).toBe(
      'The files could not be sent: the connection failed several times. Run it again: what arrived is kept.',
    )
    expect(message).not.toContain('/put/')
    expect(message).not.toContain(base)
    expect(putCalls.every((call) => !call.url.startsWith('http'))).toBe(true)
    expect(putCalls.length).toBeLessThanOrEqual(10)
  })

  it('does not use an address that is within 10 s of its end, and asks for a new one', async () => {
    const { cut } = makeCut(1)
    let first = true
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/pieces')) return undefined
      const asked = call.body['pieces'] as readonly { hash: string; size: number }[]
      const pieces = asked.map(({ hash, size }) => {
        if (first) {
          first = false
          return { hash, size, url: `${base}/put/${hash}/1`, expiresAt: Date.now() + 5_000 }
        }
        return { hash, size, url: `${base}/put/${hash}/2`, expiresAt: Date.now() + 60_000 }
      })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ pieces }))
      return 'handled'
    }
    expect(await push({ cut })).toEqual({ kind: 'applied' })
    // The short-lived address was never used.
    expect(putCalls.map((call) => call.url)).toEqual([
      `/put/${makeCut(1).pieces[0]?.hash as string}/2`,
    ])
  })

  it('sends no authorization header on a PUT', async () => {
    const { cut } = makeCut(1)
    expect(await push({ cut })).toEqual({ kind: 'applied' })
    const [put] = putCalls
    expect(put?.authorization).toBeUndefined()
    expect(put?.contentType).toBe('application/octet-stream')
    // Only the content-type and the length are sent.
    expect(serviceCalls.filter((call) => call.line.includes('/put/'))).toHaveLength(0)
  })

  it('keeps asking with one key while fetching, then succeeds', async () => {
    Object.assign(PATIENCE, { fetchPauseMs: 1 })
    const { cut } = makeCut(1)
    let large = 0
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large')) return undefined
      large += 1
      response.writeHead(large < 4 ? 202 : 200, { 'content-type': 'application/json' })
      if (large === 1)
        response.end(
          JSON.stringify({ state: 'fetching', pieces: 1, piecesInBox: 0, bytes: 4, bytesInBox: 0 }),
        )
      else if (large === 2)
        response.end(
          JSON.stringify({ state: 'fetching', pieces: 1, piecesInBox: 0, bytes: 4, bytesInBox: 2 }),
        )
      else if (large === 3)
        response.end(
          JSON.stringify({ state: 'fetching', pieces: 1, piecesInBox: 1, bytes: 4, bytesInBox: 4 }),
        )
      else response.end(JSON.stringify({ state: 'succeeded' }))
      return 'handled'
    }
    expect(await push({ cut })).toEqual({ kind: 'applied' })
    expect(largeCalls()).toHaveLength(4)
    expect(largeCalls()).toHaveLength(4)
    const keys = new Set(largeCalls().map((call) => call.headers['idempotency-key']))
    expect(keys.size).toBe(1)
    expect([...keys][0]).toBeTruthy()
    // The body carries the head, and no replace or keep.
    expect(largeCalls()[0]?.body['head']).toEqual(head)
    expect(largeCalls()[0]?.body).not.toHaveProperty('replace')
    expect(largeCalls()[0]?.body).not.toHaveProperty('keep')
  })

  it('ends when the numbers stop growing, and keeps going while they grow', async () => {
    Object.assign(PATIENCE, { fetchPauseMs: 1, stillMs: 60 })
    const { cut } = makeCut(1)
    let large = 0
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large')) return undefined
      large += 1
      response.writeHead(202, { 'content-type': 'application/json' })
      // Grows until call 5 (more than 60 ms total may pass), then stands still past stillMs.
      if (large <= 6)
        response.end(
          JSON.stringify({
            state: 'fetching',
            pieces: 1,
            piecesInBox: large,
            bytes: 4,
            bytesInBox: large * 2,
          }),
        )
      else
        response.end(
          JSON.stringify({
            state: 'fetching',
            pieces: 1,
            piecesInBox: 6,
            bytes: 4,
            bytesInBox: 12,
          }),
        )
      return 'handled'
    }
    await expect(push({ cut })).rejects.toThrow(
      'The box stopped taking the files. Run it again: what arrived is kept.',
    )
  })

  it('brings a small project inside the request, and uploads nothing', async () => {
    Object.assign(INSIDE, inside)
    const { cut, pieces } = makeCut(4)
    expect(await push({ cut })).toEqual({ kind: 'applied' })
    expect(pieceCalls()).toHaveLength(0)
    expect(putCalls).toHaveLength(0)
    expect(largeCalls()).toHaveLength(1)
    expect(broughtBy(largeCalls()[0]).sort()).toEqual(pieces.map(({ hash }) => hash).sort())
  })

  it('uploads a larger project and brings only its last small pieces inside', async () => {
    Object.assign(INSIDE, { wholeBytes: 2048, tailBytes: 2048 })
    const { cut, pieces } = makeCut(12)
    expect(await push({ cut })).toEqual({ kind: 'applied' })
    const brought = broughtBy(largeCalls()[0])
    expect(brought).toHaveLength(2)
    expect(brought.sort()).toEqual(
      pieces
        .slice(-2)
        .map(({ hash }) => hash)
        .sort(),
    )
    // Everything else went up once, and nothing of what the request brought.
    expect(putCalls.map((call) => hashOf(call.bytes)).sort()).toEqual(
      pieces
        .slice(0, -2)
        .map(({ hash }) => hash)
        .sort(),
    )
  })

  it('uploads a piece that came inside when the box could not use it', async () => {
    Object.assign(INSIDE, inside)
    Object.assign(PATIENCE, { fetchPauseMs: 1 })
    const { cut, pieces } = makeCut(3)
    const lost = pieces[1]?.hash as string
    let large = 0
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large')) return undefined
      large += 1
      if (large > 1) return undefined
      response.writeHead(202, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ state: 'upload', missing: [lost] }))
      return 'handled'
    }
    expect(await push({ cut })).toEqual({ kind: 'applied' })
    expect(putCalls.map((call) => hashOf(call.bytes))).toEqual([lost])
    // The second call is the same push, without the bytes the box has by then.
    expect(largeCalls()).toHaveLength(2)
    expect(largeCalls()[1]?.headers['idempotency-key']).toBe(
      largeCalls()[0]?.headers['idempotency-key'],
    )
    expect(largeCalls()[1]?.body).not.toHaveProperty('inline')
  })

  it('sends only the missing hashes after an upload answer, then carries on', async () => {
    Object.assign(PATIENCE, { fetchPauseMs: 1 })
    const { cut, pieces } = makeCut(4)
    let large = 0
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large')) return undefined
      large += 1
      response.writeHead(large === 1 ? 202 : 200, { 'content-type': 'application/json' })
      if (large === 1)
        response.end(
          JSON.stringify({ state: 'upload', missing: [pieces[1]?.hash, pieces[3]?.hash] }),
        )
      else response.end(JSON.stringify({ state: 'succeeded' }))
      return 'handled'
    }
    expect(await push({ cut })).toEqual({ kind: 'applied' })
    // Each missing hash was uploaded a second time, and nothing else.
    const secondRound = serviceCalls
      .slice(serviceCalls.findIndex((call) => call.line.endsWith('/source/large')))
      .filter((call) => call.line.endsWith('/source/pieces'))
    const askedAfter = secondRound.flatMap((call) =>
      (call.body['pieces'] as readonly { hash: string }[]).map((p) => p.hash),
    )
    expect(askedAfter.sort()).toEqual([pieces[1]?.hash, pieces[3]?.hash].sort())
    for (const hash of [pieces[1]?.hash as string, pieces[3]?.hash as string]) {
      expect(putCalls.filter((call) => hashOf(call.bytes) === hash)).toHaveLength(2)
    }
  })

  it('goes on for as many rounds as the service names pieces it was not asked for before', async () => {
    Object.assign(PATIENCE, { fetchPauseMs: 1 })
    const { cut, pieces } = makeCut(8)
    let large = 0
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large')) return undefined
      const missing = pieces[large]?.hash
      large += 1
      if (missing === undefined) return undefined
      response.writeHead(202, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ state: 'upload', missing: [missing] }))
      return 'handled'
    }
    expect(await push({ cut })).toEqual({ kind: 'applied' })
    expect(largeCalls()).toHaveLength(9)
    expect(putCalls).toHaveLength(16)
  })

  it('asks the cutter for just the pieces the service names, and sends what came without bytes only then', async () => {
    Object.assign(PATIENCE, { fetchPauseMs: 1 })
    const { pieces } = makeCut(4)
    const lost = pieces[2]?.hash as string
    const asked: string[][] = []
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large') || largeCalls().length > 1) return undefined
      response.writeHead(202, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ state: 'upload', missing: [lost] }))
      return 'handled'
    }
    const outcome = await sendLarge({
      api: new Api(environment),
      box: 'ses_1',
      cut: async function* () {
        for (const { kind, hash, stored: size } of pieces) yield { kind, hash, stored: size }
        yield { kind: 'head', head }
      },
      cutOnly: async function* (hashes) {
        asked.push([...hashes])
        for (const one of pieces) if (hashes.has(one.hash)) yield one
      },
      signal: new AbortController().signal,
    })
    expect(outcome).toEqual({ kind: 'applied' })
    expect(asked).toEqual([[lost]])
    expect(putCalls.map((call) => hashOf(call.bytes))).toEqual([lost])
  })

  it('ends when the upload answer comes a fourth extra round', async () => {
    Object.assign(PATIENCE, { fetchPauseMs: 1 })
    const { cut } = makeCut(1)
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large')) return undefined
      response.writeHead(202, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ state: 'upload', missing: [] }))
      return 'handled'
    }
    await expect(push({ cut })).rejects.toThrow(
      'The files could not be sent: the connection failed several times. Run it again: what arrived is kept.',
    )
    expect(largeCalls()).toHaveLength(4)
  })

  it('refuses at once with the paths the box edited when there is no replacement', async () => {
    const { cut } = makeCut(1)
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large')) return undefined
      response.writeHead(409, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          error: {
            code: 'X',
            reasonCode: 'box_edited',
            message: 'no',
            conflictPaths: ['a.txt', 'b.txt'],
            conflictVersions: [
              { path: 'a.txt', base: 'a'.repeat(64) },
              { path: 'b.txt', base: null },
            ],
          },
        }),
      )
      return 'handled'
    }
    expect(await push({ cut })).toEqual({ kind: 'refused', paths: ['a.txt', 'b.txt'] })
    expect(largeCalls()).toHaveLength(1)
  })

  it('replaces edited files over two rounds of versions with the same key', async () => {
    const { cut } = makeCut(1)
    let large = 0
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large')) return undefined
      large += 1
      const body = call.body as { replace?: readonly { path: string; base: string | null }[] }
      if (large === 1) {
        response.writeHead(409, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            error: {
              code: 'X',
              reasonCode: 'box_edited',
              message: 'no',
              conflictPaths: ['b.txt'],
              conflictVersions: [{ path: 'b.txt', base: 'b'.repeat(64) }],
            },
          }),
        )
        return 'handled'
      }
      if (large === 2) {
        expect(body.replace).toEqual([{ path: 'b.txt', base: 'b'.repeat(64) }])
        response.writeHead(409, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            error: {
              code: 'X',
              reasonCode: 'box_edited',
              message: 'no',
              conflictPaths: ['a.txt', 'b.txt'],
              conflictVersions: [
                { path: 'a.txt', base: 'a'.repeat(64) },
                { path: 'b.txt', base: null },
              ],
            },
          }),
        )
        return 'handled'
      }
      // Sorted by path, the newest version of each.
      expect(body.replace).toEqual([
        { path: 'a.txt', base: 'a'.repeat(64) },
        { path: 'b.txt', base: null },
      ])
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ state: 'succeeded' }))
      return 'handled'
    }
    const asked: [string, string | null][] = []
    expect(
      await push({
        cut,
        mayReplace: (path, base) => {
          asked.push([path, base])
          return true
        },
      }),
    ).toEqual({ kind: 'applied' })
    expect(largeCalls()).toHaveLength(3)
    expect(new Set(largeCalls().map((call) => call.headers['idempotency-key'])).size).toBe(1)
    expect(asked).toEqual([
      ['b.txt', 'b'.repeat(64)],
      ['a.txt', 'a'.repeat(64)],
      ['b.txt', null],
    ])
  })

  it('refuses only the paths that are not the caller’s own version', async () => {
    const { cut } = makeCut(1)
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large')) return undefined
      response.writeHead(409, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          error: {
            code: 'X',
            reasonCode: 'box_edited',
            message: 'no',
            conflictPaths: ['a.txt', 'b.txt', 'c.txt'],
            conflictVersions: [
              { path: 'a.txt', base: 'a'.repeat(64) },
              { path: 'b.txt', base: 'b'.repeat(64) },
              { path: 'c.txt', base: null },
            ],
          },
        }),
      )
      return 'handled'
    }
    expect(await push({ cut, mayReplace: (path) => path !== 'b.txt' })).toEqual({
      kind: 'refused',
      paths: ['b.txt'],
    })
    expect(largeCalls()).toHaveLength(1)
  })

  it('refuses with every path when the refusal names no versions', async () => {
    const { cut } = makeCut(1)
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large')) return undefined
      response.writeHead(409, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          error: {
            code: 'X',
            reasonCode: 'box_edited',
            message: 'no',
            conflictPaths: ['a.txt', 'b.txt'],
          },
        }),
      )
      return 'handled'
    }
    expect(await push({ cut, mayReplace: () => true })).toEqual({
      kind: 'refused',
      paths: ['a.txt', 'b.txt'],
    })
    expect(largeCalls()).toHaveLength(1)
  })

  it('uses single moves or SSH when every version was allowed but too many', async () => {
    const { cut } = makeCut(1)
    let large = 0
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large')) return undefined
      large += 1
      if (large === 1) {
        response.writeHead(409, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            error: {
              code: 'X',
              reasonCode: 'box_edited',
              message: 'no',
              conflictPaths: ['a.txt'],
              conflictVersions: [{ path: 'a.txt', base: 'a'.repeat(64) }],
            },
          }),
        )
        return 'handled'
      }
      // A refusal naming more than 400 paths worth of versions at once.
      response.writeHead(409, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          error: {
            code: 'X',
            reasonCode: 'box_edited',
            message: 'no',
            conflictPaths: Array.from({ length: 50 }, (_, at) => `p${large}-${at}.txt`),
            conflictVersions: Array.from({ length: 50 }, (_, at) => ({
              path: `p${large}-${at}.txt`,
              base: 'a'.repeat(64),
            })),
          },
        }),
      )
      return 'handled'
    }
    // Rounds 2..20 each add up to 50 more paths, so it goes beyond 400.
    await expect(push({ cut, mayReplace: () => true })).resolves.toEqual({ kind: 'elsewhere' })
  })

  it('says elsewhere at the first call of step A or B, and not later', async () => {
    Object.assign(PATIENCE, { retryMs: 1, fetchPauseMs: 1 })
    const { cut } = makeCut(1)
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/pieces')) return undefined
      response.writeHead(409, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          error: { code: 'X', reasonCode: 'api_source_large_unavailable', message: 'no' },
        }),
      )
      return 'handled'
    }
    expect(await push({ cut })).toEqual({ kind: 'elsewhere' })

    serviceCalls = []
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large')) return undefined
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { code: 'X', reasonCode: 'not_found', message: 'no' } }))
      return 'handled'
    }
    expect(await push({ cut })).toEqual({ kind: 'elsewhere' })

    // A 404 at a later call is thrown as it comes.
    serviceCalls = []
    let large = 0
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large')) return undefined
      large += 1
      if (large === 1) {
        response.writeHead(202, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({ state: 'fetching', pieces: 1, piecesInBox: 1, bytes: 4, bytesInBox: 4 }),
        )
        return 'handled'
      }
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { code: 'X', reasonCode: 'not_found', message: 'no' } }))
      return 'handled'
    }
    Object.assign(PATIENCE, { fetchPauseMs: 1 })
    await expect(push({ cut })).rejects.toThrow('no')
  })

  it('asks a step B call again with the same key when its answer was lost', async () => {
    Object.assign(PATIENCE, { retryMs: 1, fetchPauseMs: 1 })
    const { cut } = makeCut(1)
    let large = 0
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large')) return undefined
      large += 1
      if (large === 1) {
        response.writeHead(503, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { code: 'X', reasonCode: 'busy', message: 'no' } }))
        return 'handled'
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ state: 'succeeded' }))
      return 'handled'
    }
    expect(await push({ cut })).toEqual({ kind: 'applied' })
    expect(largeCalls()).toHaveLength(2)
    expect(new Set(largeCalls().map((call) => call.headers['idempotency-key'])).size).toBe(1)
  })

  it('stops step A at once when the signal ends, and asks nothing more at step B', async () => {
    uploadDelayMs = 50
    const { cut } = makeCut(4)
    const stop = new AbortController()
    const reason = new Error('stopped by caller')
    let asked = 0
    onPut = (call, response) => {
      asked += 1
      stop.abort(reason)
      response.writeHead(200)
      response.end()
      void call
    }
    await expect(push({ cut, signal: stop.signal })).rejects.toBe(reason)
    expect(largeCalls()).toHaveLength(0)

    // Step B: the stop does not break the call half sent, and nothing is asked after it.
    serviceCalls = []
    const { cut: quiet } = makeCut(1)
    let large = 0
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large')) return undefined
      large += 1
      stop2.abort(reason2)
      response.writeHead(202, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({ state: 'fetching', pieces: 1, piecesInBox: 1, bytes: 4, bytesInBox: 4 }),
      )
      return 'handled'
    }
    const stop2 = new AbortController()
    const reason2 = new Error('stopped at step B')
    await expect(push({ cut: quiet, signal: stop2.signal })).rejects.toBe(reason2)
    expect(largeCalls()).toHaveLength(1)
  })

  it('sends replace and keep as they are, and leaves them out when empty', async () => {
    const { cut } = makeCut(1)
    const seen: Record<string, unknown>[] = []
    onService = (call, response): Answer => {
      if (!call.line.endsWith('/source/large')) return undefined
      seen.push(call.body)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ state: 'succeeded' }))
      return 'handled'
    }
    expect(await push({ cut, keep: ['a.txt'] })).toEqual({ kind: 'applied' })
    expect(seen[0]?.['keep']).toEqual(['a.txt'])
    expect(seen[0]).not.toHaveProperty('replace')
    seen.length = 0
    expect(await push({ cut, keep: [] })).toEqual({ kind: 'applied' })
    expect(seen[0]).not.toHaveProperty('keep')
  })

  it('reports progress at most four times a second within a stage, and a new stage at once', async () => {
    const { cut } = makeCut(40)
    const calls: { sentBytes: number; stage: string }[] = []
    const times: number[] = []
    const started = Date.now()
    expect(
      await push({
        cut,
        progress: (state) => {
          calls.push(state)
          times.push(Date.now())
        },
      }),
    ).toEqual({ kind: 'applied' })
    expect(calls.length).toBeGreaterThan(0)
    expect(calls[0]?.stage).toBe('sending')
    expect(calls.at(-1)?.stage).toBe('placing')
    const sending = times.filter((_, index) => calls[index]?.stage === 'sending')
    const gaps = sending.slice(1).map((at, index) => at - (sending[index] as number))
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(240)
    void started
  })
})

describe('the upload limiter', () => {
  it('stops a caller waiting for its turn at once, gives the turn to the next, and starts nothing after', async () => {
    const limiter = new Limiter(1)
    const events: string[] = []
    let release = (): void => {}
    const first = limiter.run(
      () =>
        new Promise<void>((done) => {
          events.push('first')
          release = done
        }),
    )
    const stop = new AbortController()
    const reason = new Error('stopped while waiting')
    const waiting = limiter.run(() => {
      events.push('stopped task ran')
      return Promise.resolve()
    }, stop.signal)
    const next = limiter.run(() => {
      events.push('next')
      return Promise.resolve()
    })
    expect(events).toEqual(['first'])
    stop.abort(reason)
    const settled = await Promise.race([
      waiting.then(
        () => 'resolved' as const,
        (error: unknown) => error,
      ),
      new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 100)),
    ])
    expect(settled).toBe(reason)
    release()
    await first
    await next
    expect(events).toEqual(['first', 'next'])
  })
})
