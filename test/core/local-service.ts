import { createHash } from 'node:crypto'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gunzipSync } from 'node:zlib'

/** One request the local service got. */
export interface Call {
  readonly line: string
  readonly token: string
  readonly key: string | undefined
  readonly accept: string | undefined
  /** The position a live answer goes on from. */
  readonly after: string | undefined
  readonly body: Record<string, unknown>
  /** The bytes of a PUT to the store. */
  readonly bytes?: Buffer
}

export type Answer =
  | readonly [status: number, body: unknown]
  | 'silence'
  /** Closes the connection without an answer. */
  | 'drop'
  | ((live: ServerResponse) => void)

/** One piece of a large push, as the head describes it. */
export interface Piece {
  readonly hash: string
  readonly stored: number
  readonly raw: number
  readonly how: 'raw' | 'gzip'
}

/** The head of a large push, as the service gets it. */
export interface Head {
  readonly version: number
  readonly files: number
  readonly bytes: number
  readonly pieces: readonly Piece[]
  readonly list: readonly Piece[]
  readonly fingerprint: string
}

/** The files of a large push unpacked from the store: bytes and mode by path. */
export type Applied = Map<string, { readonly bytes: Buffer; readonly mode: number }>

export interface LocalService {
  readonly server: Server
  /** `http://127.0.0.1:<port>`, where the service listens. */
  readonly base: string
  /** The bytes that came by PUT or inside a large push, by the hash of the piece. */
  readonly store: Map<string, Buffer>
  /** What the box holds after the last apply request of a large push, as unpacked from the store. */
  applied: Applied | undefined
  /** Unpacks what a head describes from the store's pieces: the files as the box gets them. */
  filesFrom(head: Head): Applied
}

export interface LocalOptions {
  /** Every request, in order. */
  readonly calls: Call[]
  /** What the service answers, where the default is not wanted. */
  readonly answer?: (call: Call) => Answer | undefined
  /**
   * Runs on each PUT to a piece's address before it is answered. `false` answers 404 and keeps
   * nothing; it may take its time to hold the answer back.
   */
  readonly put?: (hash: string, bytes: Buffer) => boolean | Promise<boolean>
}

const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

/** The raw bytes of a piece: stored either as they are or gzip. */
function pieceBytes(store: Map<string, Buffer>, piece: Piece): Buffer {
  const bytes = store.get(piece.hash)
  if (bytes === undefined) throw new Error(`the store has no piece ${piece.hash}`)
  return piece.how === 'gzip' ? gunzipSync(bytes) : bytes
}

/** Unpacks what a head describes from the store's pieces: the files as the box gets them. */
function decodeHead(store: Map<string, Buffer>, head: Head): Applied {
  const contents = head.pieces.map((piece) => pieceBytes(store, piece))
  const list = Buffer.concat(head.list.map((piece) => pieceBytes(store, piece))).toString('utf8')
  const files: Applied = new Map()
  for (const line of list.split('\n').filter(Boolean)) {
    const entry = JSON.parse(line) as {
      path: string
      size: number
      mode: number
      sha256: string
      parts: readonly (readonly [number, number, number])[]
    }
    const bytes = Buffer.concat(
      entry.parts.map(([at, offset, length]) =>
        (contents[at] as Buffer).subarray(offset, offset + length),
      ),
    )
    if (bytes.length !== entry.size || digest(bytes) !== entry.sha256)
      throw new Error(`the store holds other bytes for ${entry.path}`)
    files.set(entry.path, { bytes, mode: entry.mode })
  }
  return files
}

/** What the service answers when the test has nothing of its own: the pieces the store lacks. */
function defaultAnswer(
  call: Call,
  store: Map<string, Buffer>,
  base: string,
): readonly [number, unknown] | undefined {
  if (call.line.endsWith('/source/pieces')) {
    const asked = (call.body['pieces'] ?? []) as readonly { hash: string; size: number }[]
    return [
      200,
      {
        pieces: asked.map(({ hash, size }) => {
          const held = store.get(hash)
          if (held !== undefined && held.length === size)
            return { hash, size, url: null, expiresAt: Date.now() + 60_000 }
          return { hash, size, url: `${base}/store/${hash}`, expiresAt: Date.now() + 60_000 }
        }),
      },
    ]
  }
  return undefined
}

/**
 * A local stand-in for the service and its store: it records every request, takes the pieces a
 * PUT brings into `store`, names the pieces the store lacks, unpacks the head of a large push
 * from the store into `applied`, and answers the rest through `answer`. A test that wants
 * another answer for a route returns it there.
 */
export async function startLocalService(options: LocalOptions): Promise<LocalService> {
  const { calls } = options
  const store = new Map<string, Buffer>()
  let base = ''
  const service: LocalService = {
    server: undefined as unknown as Server,
    base: '',
    store,
    applied: undefined,
    filesFrom: (head) => decodeHead(store, head),
  }
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => void chunks.push(chunk))
    request.on('end', () => {
      const bytes = Buffer.concat(chunks)
      const url = request.url ?? ''
      const put = request.method === 'PUT'
      let body: Record<string, unknown> = {}
      if (!put) {
        const form = request.headers['content-type'] === 'application/x-www-form-urlencoded'
        const text = bytes.toString('utf8')
        body = form ? Object.fromEntries(new URLSearchParams(text)) : JSON.parse(text || '{}')
      }
      const call: Call = {
        line: `${request.method} ${url}`,
        token: request.headers.authorization ?? '',
        key: request.headers['idempotency-key'] as string | undefined,
        accept: request.headers.accept,
        after: request.headers['last-event-id'] as string | undefined,
        body,
        ...(put ? { bytes } : {}),
      }
      calls.push(call)
      if (put) {
        const rest = url.startsWith('/store/') ? url.slice('/store/'.length) : ''
        const hash = rest.split('/')[0] ?? ''
        const kept =
          hash === '' ? Promise.resolve(false) : Promise.resolve(options.put?.(hash, bytes) ?? true)
        void kept.then(
          (taken) => {
            if (!taken) {
              response.writeHead(404)
              response.end()
              return
            }
            store.set(hash, bytes)
            response.writeHead(200)
            response.end()
          },
          () => {
            response.writeHead(500)
            response.end()
          },
        )
        return
      }
      const inline = (call.body['inline'] ?? []) as readonly { hash: string; content: string }[]
      for (const { hash, content } of inline) store.set(hash, Buffer.from(content, 'base64'))
      const said = options.answer?.(call)
      if (said === undefined && call.line.endsWith('/source/large')) {
        const head = call.body['head'] as Head
        const missing = [...head.pieces, ...head.list]
          .map(({ hash }) => hash)
          .filter((hash) => !store.has(hash))
        if (missing.length > 0) {
          response.writeHead(202, { 'content-type': 'application/json', 'retry-after': '0' })
          response.end(JSON.stringify({ state: 'upload', missing: missing.slice(0, 128) }))
          return
        }
        service.applied = decodeHead(store, head)
        response.writeHead(200, { 'content-type': 'application/json', 'retry-after': '0' })
        response.end(JSON.stringify({ state: 'succeeded' }))
        return
      }
      const chosen = said ?? defaultAnswer(call, store, base)
      if (chosen === undefined) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { code: 'X', message: 'Unexpected.' } }))
        return
      }
      if (chosen === 'silence') return
      if (chosen === 'drop') {
        response.destroy()
        return
      }
      if (typeof chosen === 'function') {
        response.writeHead(202, { 'content-type': 'text/event-stream; charset=utf-8' })
        chosen(response)
        return
      }
      response.writeHead(chosen[0], { 'content-type': 'application/json', 'retry-after': '0' })
      response.end(JSON.stringify(chosen[1]))
    })
  })
  await new Promise<void>((resolve) => void server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  ;(service as { server: Server }).server = server
  ;(service as { base: string }).base = base
  return service
}
