import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { connectEarly, type HttpResponse, neverConnected, send } from './http.js'
import { type LiveEvent, readEvents } from './live.js'
import { AccountError, accessToken, apiAddress, type Environment, notConnected } from './sign-in.js'
import { tooOld, USER_AGENT } from './version.js'

/** A file as the box has it, or `null` when the box deleted it. */
export interface FileVersion {
  readonly path: string
  readonly base: string | null
}

/** The service answered with a refusal. */
export class ApiError extends AccountError {
  constructor(
    readonly status: number,
    /** The service's name for the reason, such as `box_stopped`. */
    readonly reason: string,
    message: string,
    /** The files the refusal is about, when it names some. */
    readonly paths: readonly string[] = [],
    /** What the box holds of those files, when the refusal names it. */
    readonly versions: readonly FileVersion[] = [],
  ) {
    super(message)
  }
}

export interface CallOptions {
  readonly body?: unknown
  /** The same key makes a repeated call answer with the first one's result. */
  readonly key?: string
  readonly signal?: AbortSignal | undefined
  readonly timeoutMs?: number
  /** Take a busy service's first answer: the caller has another way, which is faster than waiting. */
  readonly once?: boolean
}

const ATTEMPTS = 5
/** The service cannot say whether it started the command, so unlike when it is busy, it may run. */
export const UNCONFIRMED = 'api_execution_acceptance_unconfirmed'

/** The hosted API: JSON in, JSON out, with the user's token. */
export class Api {
  readonly #base: URL
  readonly #environment: Environment

  constructor(environment: Environment) {
    this.#environment = environment
    this.#base = apiAddress(environment)
  }

  /** Saves the first call its connection time. */
  prepare(): void {
    connectEarly(this.#base)
  }

  /** Names this service, so boxes of two services never share what was sent. */
  get host(): string {
    return this.#base.host
  }

  async call<Answer>(method: string, path: string, options: CallOptions = {}): Promise<Answer> {
    const { text } = await this.#ask(method, path, options)
    return (text === '' ? undefined : JSON.parse(text)) as Answer
  }

  /** The same call, answered by events while they happen when the service offers that for it. */
  async live<Answer>(
    method: string,
    path: string,
    options: CallOptions & { readonly after?: string | undefined } = {},
  ): Promise<{ readonly events: AsyncGenerator<LiveEvent> } | { readonly answer: Answer }> {
    const { text, body } = await this.#ask(method, path, options, {
      accept: 'text/event-stream, application/json;q=0.5',
      ...(options.after === undefined ? {} : { 'last-event-id': options.after }),
    })
    if (body !== undefined) return { events: readEvents(body) }
    return { answer: (text === '' ? undefined : JSON.parse(text)) as Answer }
  }

  /** `live`: the headers that ask for events. */
  async #ask(
    method: string,
    path: string,
    options: CallOptions,
    live?: Readonly<Record<string, string>>,
  ): Promise<HttpResponse> {
    const { signal } = options
    const key = options.key ?? randomUUID()
    let refused: string | undefined
    for (let attempt = 1; ; attempt += 1) {
      const token = await accessToken(this.#environment, {
        signal,
        ...(refused === undefined ? {} : { refused }),
      })
      const answer = await send({
        method,
        url: new URL(path, this.#base),
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          'user-agent': USER_AGENT,
          ...(method === 'GET' ? {} : { 'idempotency-key': key }),
          ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...live,
        },
        ...(live === undefined ? {} : { live: true }),
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal,
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      }).catch((error: unknown) => {
        throw neverConnected(error) ? notConnected(this.host) : error
      })
      if (answer.status >= 200 && answer.status < 300) return answer
      if (answer.status === 401 && refused === undefined) {
        refused = token
        continue
      }
      // Busy or starting up: every call here can be repeated safely. Too many live answers are
      // open for longer than this would wait, and the caller has another way.
      const error = refusal(answer.status, answer.text)
      const busy =
        (answer.status === 503 && error.reason !== UNCONFIRMED) ||
        (answer.status === 429 && live === undefined)
      if (busy && options.once !== true && attempt < ATTEMPTS) {
        const wait = Math.min(answer.retryAfterSeconds ?? 0.25 * 2 ** attempt, 10)
        await sleep(wait * 1000, undefined, { signal })
        continue
      }
      const old = await tooOld(this.#base, answer.status, signal)
      if (old !== undefined) throw new AccountError(old)
      throw error
    }
  }
}

function refusal(status: number, text: string): ApiError {
  try {
    const { error } = JSON.parse(text) as {
      error: {
        code: string
        reasonCode?: string
        message: string
        nextStep?: string
        conflictPaths?: readonly string[]
        conflictVersions?: readonly FileVersion[]
      }
    }
    if (typeof error.message === 'string')
      return new ApiError(
        status,
        error.reasonCode ?? error.code,
        [error.message, error.nextStep].filter(Boolean).join(' '),
        error.conflictPaths,
        error.conflictVersions,
      )
  } catch {
    // Not from the service itself; the status is all there is.
  }
  return new ApiError(status, 'unknown', `OpenCloudBox answered ${status}.`)
}
