import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { connectEarly, neverConnected, send } from './http.js'
import { AccountError, accessToken, apiAddress, type Environment } from './sign-in.js'
import { tooOld, USER_AGENT } from './version.js'

/** The service answered with a refusal. */
export class ApiError extends AccountError {
  constructor(
    readonly status: number,
    /** The service's name for the reason, such as `box_stopped`. */
    readonly reason: string,
    message: string,
    /** The files the refusal is about, when it names some. */
    readonly paths: readonly string[] = [],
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
}

const ATTEMPTS = 5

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
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal,
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      }).catch((error: unknown) => {
        if (!neverConnected(error)) throw error
        throw new AccountError(
          `Could not connect to ${this.host}. Check your network and try again.`,
        )
      })
      if (answer.status >= 200 && answer.status < 300)
        return (answer.text === '' ? undefined : JSON.parse(answer.text)) as Answer
      if (answer.status === 401 && refused === undefined) {
        refused = token
        continue
      }
      // Busy or starting up: every call here can be repeated safely.
      if ((answer.status === 429 || answer.status === 503) && attempt < ATTEMPTS) {
        const wait = Math.min(answer.retryAfterSeconds ?? 0.25 * 2 ** attempt, 10)
        await sleep(wait * 1000, undefined, { signal })
        continue
      }
      const old = await tooOld(this.#base, answer.status, signal)
      if (old !== undefined) throw new AccountError(old)
      throw refusal(answer.status, answer.text)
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
      }
    }
    if (typeof error.message === 'string')
      return new ApiError(
        status,
        error.reasonCode ?? error.code,
        [error.message, error.nextStep].filter(Boolean).join(' '),
        error.conflictPaths,
      )
  } catch {
    // Not from the service itself; the status is all there is.
  }
  return new ApiError(status, 'unknown', `OpenCloudBox answered ${status}.`)
}
