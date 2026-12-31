import https from 'node:https'
import { setTimeout as sleep } from 'node:timers/promises'
import tls from 'node:tls'

export interface HttpRequest {
  readonly method: string
  readonly url: URL
  readonly headers: Readonly<Record<string, string>>
  readonly body?: string | Buffer
  readonly signal?: AbortSignal | undefined
  /** How long the server may stay silent. */
  readonly timeoutMs?: number
  /** Take an answer of events as it comes, and not once it is whole. */
  readonly live?: boolean
}

export interface HttpResponse {
  readonly status: number
  readonly text: string
  /** Set instead of the text for a live answer. */
  readonly body?: AsyncIterable<Buffer>
  readonly retryAfterSeconds: number | undefined
}

let early: { readonly host: string; readonly socket: tls.TLSSocket } | undefined

/** Keeps connections between requests, and starts from the early one when there is one. */
class ReadyAgent extends https.Agent {
  override createConnection(
    options: https.RequestOptions,
    done?: Parameters<https.Agent['createConnection']>[1],
  ): ReturnType<https.Agent['createConnection']> {
    const ready = early
    if (ready?.host === `${options.host}:${options.port}`) {
      early = undefined
      if (!ready.socket.destroyed) return ready.socket
    }
    return super.createConnection(options, done)
  }
}

const agent = new ReadyAgent({ keepAlive: true })

/**
 * Starts the secure connection while the project is still being read. Setting one up takes
 * longer than the request itself, so the first request then finds it ready.
 */
export function connectEarly(base: URL): void {
  if (base.protocol !== 'https:' || early !== undefined) return
  const port = Number(base.port || 443)
  const socket = tls.connect({
    host: base.hostname,
    port,
    servername: base.hostname,
    ALPNProtocols: ['http/1.1'],
  })
  // The request that would have used it connects again and reports the failure itself.
  socket.on('error', () => {})
  early = { host: `${base.hostname}:${port}`, socket }
}

/** Whether no connection came about at all, so that nothing of the request was sent. */
export function neverConnected(error: unknown): boolean {
  const [first] = error instanceof AggregateError ? error.errors : [error]
  return (
    first instanceof Error &&
    'syscall' in first &&
    (first.syscall === 'connect' || first.syscall === 'getaddrinfo')
  )
}

/** One request. A connection that never came about gets one more try, with time for a slow network. */
export async function send(request: HttpRequest): Promise<HttpResponse> {
  try {
    return await sendOnce(request)
  } catch (error) {
    if (!neverConnected(error)) throw error
    await sleep(250, undefined, { signal: request.signal })
    return sendOnce(request, { autoSelectFamilyAttemptTimeout: 3_000 })
  }
}

/**
 * This is `node:https` and not `fetch` because loading `fetch` alone costs a
 * command about 0.1 s. Redirects are not followed: a token must not travel to another address.
 */
async function sendOnce(
  request: HttpRequest,
  connection: { readonly autoSelectFamilyAttemptTimeout?: number } = {},
): Promise<HttpResponse> {
  const { url, body, signal, timeoutMs = 30_000 } = request
  // Only for a service on this computer. Loading it costs every other command 0.04 s.
  const http = url.protocol === 'http:' ? await import('node:http') : undefined
  return new Promise((resolve, reject) => {
    const options: https.RequestOptions = {
      ...connection,
      method: request.method,
      headers: {
        ...request.headers,
        ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }),
      },
      timeout: timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    }
    const call =
      http === undefined ? https.request(url, { ...options, agent }) : http.request(url, options)
    call.on('response', (response) => {
      const events = response.headers['content-type']?.startsWith('text/event-stream')
      if (request.live && events) {
        // Whoever reads it sees a broken connection; one that breaks unread is nobody's failure.
        response.on('error', () => {})
        const status = response.statusCode ?? 0
        resolve({ status, text: '', body: response, retryAfterSeconds: undefined })
        return
      }
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => void chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => {
        const wait = Number(response.headers['retry-after'])
        resolve({
          status: response.statusCode ?? 0,
          text: Buffer.concat(chunks).toString('utf8'),
          retryAfterSeconds: Number.isFinite(wait) ? wait : undefined,
        })
      })
    })
    call.on('timeout', () => {
      call.destroy(new Error(`${url.host} did not answer in ${Math.round(timeoutMs / 1000)} s`))
    })
    call.on('error', reject)
    call.end(body)
  })
}

/** Lets the process end: an unused connection would keep it waiting. */
export function closeConnections(): void {
  early?.socket.destroy()
  early = undefined
  agent.destroy()
}
