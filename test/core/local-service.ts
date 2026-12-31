import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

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

export interface LocalService {
  readonly server: Server
  /** `http://127.0.0.1:<port>`, where the service listens. */
  readonly base: string
  /** The bytes the store got by PUT, by the hash in the piece's address. */
  readonly store: Map<string, Buffer>
}

export interface LocalOptions {
  /** Every request, in order. */
  readonly calls: Call[]
  /** What the service answers, where the default is not wanted. */
  readonly answer?: (call: Call) => Answer | undefined
  /** Runs on each PUT to a piece's address; `false` answers 404 and keeps nothing. */
  readonly put?: (hash: string, bytes: Buffer) => boolean
}

/** What the service answers when the test has nothing of its own: its store and a large push. */
function defaultAnswer(call: Call, store: Map<string, Buffer>, base: string): Answer | undefined {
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
  if (call.line.endsWith('/source/large')) return [200, { state: 'succeeded' }]
  return undefined
}

/**
 * A local stand-in for the service and its store: it records every request, takes the pieces a
 * PUT brings into `store`, names the pieces the store lacks, and answers the rest through
 * `answer`. A test that wants another answer for a route returns it there.
 */
export async function startLocalService(options: LocalOptions): Promise<LocalService> {
  const { calls } = options
  const store = new Map<string, Buffer>()
  let base = ''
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
        const hash = url.startsWith('/store/') ? url.slice('/store/'.length) : ''
        const taken = hash !== '' && (options.put?.(hash, bytes) ?? true)
        if (!taken) {
          response.writeHead(404)
          response.end()
          return
        }
        store.set(hash, bytes)
        response.writeHead(200)
        response.end()
        return
      }
      const said = options.answer?.(call) ?? defaultAnswer(call, store, base)
      if (said === undefined) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { code: 'X', message: 'Unexpected.' } }))
        return
      }
      if (said === 'silence') return
      if (said === 'drop') {
        response.destroy()
        return
      }
      if (typeof said === 'function') {
        response.writeHead(202, { 'content-type': 'text/event-stream; charset=utf-8' })
        said(response)
        return
      }
      response.writeHead(said[0], { 'content-type': 'application/json', 'retry-after': '0' })
      response.end(JSON.stringify(said[1]))
    })
  })
  await new Promise<void>((resolve) => void server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { server, base, store }
}
