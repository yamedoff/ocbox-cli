import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { type Api, ApiError } from '../account/api.js'
import { send } from '../account/http.js'
import { AccountError, NotReached } from '../account/sign-in.js'
import { TargetError } from './contract.js'

/** What the cutter gives for a whole project: its head once, and each piece of at most 8 MiB. */
export type CutEvent =
  | {
      readonly kind: 'piece'
      readonly hash: string
      readonly stored: number
      readonly bytes: Buffer
    }
  | {
      readonly kind: 'head'
      readonly head: { readonly fingerprint: string; readonly [field: string]: unknown }
    }

export type LargeOutcome =
  | { readonly kind: 'applied' }
  | { readonly kind: 'refused'; readonly paths: readonly string[] }
  | { readonly kind: 'elsewhere' }

export interface LargeOptions {
  readonly api: Api
  readonly box: string
  /** May be called more than once; gives the same pieces every time. */
  readonly cut: () => AsyncIterable<CutEvent>
  readonly replace?: 'any' | Readonly<Record<string, string | null>>
  readonly keep?: readonly string[]
  readonly signal: AbortSignal
  readonly progress?: (state: {
    readonly sentBytes: number
    readonly stage: 'sending' | 'placing'
  }) => void
}

/** The service's own limits for one group of pieces, and for uploads at once. */
const MAX_PIECES = 16
const MAX_GROUP_BYTES = 32 * 1024 * 1024
const MAX_GROUPS = 2
const MAX_PUTS = 8
const MAX_TRIES = 5
/** At most four progress calls a second. */
const PROGRESS_MS = 250

export const PATIENCE = {
  /** Waited after each failed PUT before it is sent again. */
  putBackoffMs: [500, 1_000, 2_000, 4_000] as readonly number[],
  /** A PUT with no answer for this long failed. */
  putTimeoutMs: 60_000,
  /** An address this close to its end is asked for again and not used. */
  expiredWithinMs: 10_000,
  /** How long the same request is asked again with no answer or a 5xx answer. */
  lostMs: 60_000,
  /** How long a box that takes nothing more is given. */
  stillMs: 120_000,
  /** The wait between two looks at the box while it fetches. */
  fetchPauseMs: 500,
  /** The first wait before the same request is asked again after no answer or a 5xx answer. */
  retryMs: 500,
}

const FAILED_UPLOAD =
  'The files could not be sent: the connection failed several times. Run it again: what arrived is kept.'
const STOPPED = 'The box stopped taking the files. Run it again: what arrived is kept.'
const UNCONFIRMED =
  'The box did not confirm that it took the files, so the command did not run. Run it again: ocbox then finds out what arrived.'
const NOT_OFFERED = 'api_source_large_unavailable'

/** Keeps only so many PUTs going at once; the rest wait their turn. */
class Limiter {
  #active = 0
  readonly #waiting: (() => void)[] = []

  constructor(readonly most: number) {}

  async run<Answer>(task: () => Promise<Answer>): Promise<Answer> {
    if (this.#active >= this.most) await new Promise<void>((go) => void this.#waiting.push(go))
    else this.#active += 1
    try {
      return await task()
    } finally {
      const next = this.#waiting.shift()
      if (next === undefined) this.#active -= 1
      else next()
    }
  }
}

/** The service refuses because the box changed, as `#push` does. */
class Refused {
  constructor(readonly paths: readonly string[]) {}
}

/** The service or the box does not take a project this way, so SSH has to. */
class Elsewhere {}

interface Piece {
  readonly hash: string
  readonly stored: number
  readonly bytes: Buffer
}

interface Address {
  readonly url: string
  readonly expiresAt: number
}

/** Whether the next request is the first one that could reach the service. */
interface First {
  still: boolean
}

interface LargeAnswer {
  readonly state: string
  readonly reason?: string
  readonly piecesInBox?: number
  readonly bytesInBox?: number
  readonly missing?: readonly string[]
}

/**
 * Sends a large project to the box: uploads the pieces the store lacks, then asks the service
 * with one key until the box has all of it. `elsewhere`: nothing was sent and SSH has to do it.
 */
export async function sendLarge({
  api,
  box,
  cut,
  replace,
  keep,
  signal,
  progress,
}: LargeOptions): Promise<LargeOutcome> {
  signal.throwIfAborted()
  const source = `sessions/${box}/source`
  const key = randomUUID()
  const done = new Set<string>()
  const claimed = new Set<string>()
  const limiter = new Limiter(MAX_PUTS)
  const stop = new AbortController()
  const active = AbortSignal.any([signal, stop.signal])
  let sentBytes = 0
  let lastReport = Number.NEGATIVE_INFINITY

  const maybeReport = (stage: 'sending' | 'placing'): void => {
    if (progress === undefined) return
    const now = Date.now()
    if (now - lastReport < PROGRESS_MS) return
    lastReport = now
    progress({ sentBytes, stage })
  }
  /** Says where the push stands now, waiting a little when the last word was just said. */
  const announce = async (stage: 'sending' | 'placing'): Promise<void> => {
    if (progress === undefined) return
    const wait = PROGRESS_MS - (Date.now() - lastReport)
    if (wait > 0) await pause(wait, active)
    lastReport = Date.now()
    progress({ sentBytes, stage })
  }

  const first: { pieces: First; large: First } = {
    pieces: { still: true },
    large: { still: true },
  }
  const body = {
    head: undefined as unknown,
    ...(replace === undefined || (typeof replace !== 'string' && Object.keys(replace).length === 0)
      ? {}
      : { replace }),
    ...(keep === undefined || keep.length === 0 ? {} : { keep }),
  }

  /**
   * One request to the service, asked again while it gives no answer or answers 5xx, for at most
   * `PATIENCE.lostMs` in a row. `now`: the caller stops the request itself. Step B does not, as
   * only the answer says what arrived.
   */
  const ask = async <Answer>(
    path: string,
    payload: unknown,
    options: {
      readonly first: First
      readonly key?: string
      readonly now: boolean
      readonly timeoutMs?: number
    },
  ): Promise<Answer> => {
    let failingSince: number | undefined
    for (let attempt = 1; ; attempt += 1) {
      signal.throwIfAborted()
      try {
        // Step B never stops a request half sent: only its answer says what arrived.
        const answer = await api.call<Answer>('POST', path, {
          body: payload,
          ...(options.key === undefined ? {} : { key: options.key }),
          ...(options.now ? { signal: active } : {}),
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        })
        options.first.still = false
        return answer
      } catch (error) {
        active.throwIfAborted()
        if (error instanceof ApiError) {
          if (error.status < 500) {
            const wasFirst = options.first.still
            options.first.still = false
            if (error.reason === 'box_edited' && error.paths.length > 0)
              throw new Refused(error.paths)
            if (wasFirst && (error.reason === NOT_OFFERED || [404, 422].includes(error.status)))
              throw new Elsewhere()
            throw error
          }
        } else if (error instanceof AccountError && !(error instanceof NotReached)) {
          // Not signed in: asking again would not change that.
          options.first.still = false
          throw error
        }
        const now = Date.now()
        failingSince ??= now
        if (now - failingSince >= PATIENCE.lostMs) throw new TargetError(UNCONFIRMED)
        await pause(Math.min(PATIENCE.retryMs * attempt, 2_000), active)
      }
    }
  }

  const askPieces = async (asked: readonly Piece[]) => {
    const answer = await ask<{
      readonly pieces: readonly {
        readonly hash: string
        readonly url: string | null
        readonly expiresAt: number
      }[]
    }>(
      `${source}/pieces`,
      { for: 'upload', pieces: asked.map(({ hash, stored }) => ({ hash, size: stored })) },
      { first: first.pieces, now: true },
    )
    return answer.pieces
  }

  /** Asks for a new address for one piece after its old one was refused or came too near its end. */
  const readdress = async (piece: Piece): Promise<Address | 'in-store'> => {
    const answers = await askPieces([piece])
    const answer = answers.find((one) => one.hash === piece.hash) ?? answers[0]
    if (answer === undefined || answer.url === null) {
      done.add(piece.hash)
      return 'in-store'
    }
    return { url: answer.url, expiresAt: answer.expiresAt }
  }

  const put = async (piece: Piece, address: Address): Promise<void> => {
    let current = address
    let tries = 0
    let retries = 0
    for (;;) {
      active.throwIfAborted()
      if (current.expiresAt - Date.now() <= PATIENCE.expiredWithinMs) {
        tries += 1
        if (tries > MAX_TRIES) throw new TargetError(FAILED_UPLOAD)
        // The old address is not used: it may already have ended on the way.
        const next = await readdress(piece)
        if (next === 'in-store') return
        current = next
        continue
      }
      tries += 1
      let outcome: 'ok' | 'forbidden' | 'failed'
      try {
        const answer = await limiter.run(() =>
          send({
            method: 'PUT',
            url: new URL(current.url),
            headers: { 'content-type': 'application/octet-stream' },
            body: piece.bytes,
            signal: active,
            timeoutMs: PATIENCE.putTimeoutMs,
          }),
        )
        outcome =
          answer.status >= 200 && answer.status < 300
            ? 'ok'
            : answer.status === 403
              ? 'forbidden'
              : 'failed'
      } catch {
        active.throwIfAborted()
        outcome = 'failed'
      }
      if (outcome === 'ok') {
        done.add(piece.hash)
        sentBytes += piece.bytes.length
        maybeReport('sending')
        return
      }
      if (tries >= MAX_TRIES) throw new TargetError(FAILED_UPLOAD)
      if (outcome === 'forbidden') {
        const next = await readdress(piece)
        if (next === 'in-store') return
        current = next
        continue
      }
      const backoff = PATIENCE.putBackoffMs
      const wait = backoff[Math.min(retries, backoff.length - 1)] ?? 0
      retries += 1
      await pause(wait, active)
    }
  }

  /** Uploads the pieces `only` names, or all of them; gives back the head the cutter gave. */
  const upload = async (
    only?: ReadonlySet<string>,
  ): Promise<{ readonly head?: { readonly fingerprint: string } }> => {
    await announce('sending')
    const iterator = cut()[Symbol.asyncIterator]()
    let head: { readonly fingerprint: string } | undefined
    let pending: CutEvent | undefined
    /** Ends at once when stopped, even while the cutter is still reading a piece. */
    const withStop = <Answer>(work: Promise<Answer>): Promise<Answer> =>
      new Promise<Answer>((resolve, reject) => {
        const onAbort = (): void => {
          reject(active.reason)
        }
        if (active.aborted) {
          onAbort()
          return
        }
        active.addEventListener('abort', onAbort, { once: true })
        work.then(
          (value) => {
            active.removeEventListener('abort', onAbort)
            resolve(value)
          },
          (error: unknown) => {
            active.removeEventListener('abort', onAbort)
            reject(error)
          },
        )
      })
    const take = async (): Promise<CutEvent | undefined> => {
      if (pending !== undefined) {
        const event = pending
        pending = undefined
        return event
      }
      const next = await withStop(iterator.next())
      return next.done === true ? undefined : next.value
    }
    const nextGroup = async (): Promise<{
      readonly pieces: readonly Piece[]
      readonly end: boolean
    }> => {
      const group: Piece[] = []
      let bytes = 0
      for (;;) {
        const event = await take()
        if (event === undefined) return { pieces: group, end: true }
        if (event.kind === 'head') {
          head = event.head
          continue
        }
        if (only !== undefined && !only.has(event.hash)) continue
        if (claimed.has(event.hash)) continue
        if (
          group.length > 0 &&
          (group.length >= MAX_PIECES || bytes + event.stored > MAX_GROUP_BYTES)
        ) {
          pending = event
          return { pieces: group, end: false }
        }
        claimed.add(event.hash)
        group.push({ hash: event.hash, stored: event.stored, bytes: event.bytes })
        bytes += event.stored
      }
    }
    const uploadGroup = async (group: readonly Piece[]): Promise<void> => {
      const answers = await askPieces(group)
      const byHash = new Map(group.map((piece) => [piece.hash, piece]))
      await Promise.all(
        answers.map(async (address) => {
          const piece = byHash.get(address.hash)
          if (piece === undefined) return
          if (address.url === null) {
            done.add(piece.hash)
            return
          }
          await put(piece, { url: address.url, expiresAt: address.expiresAt })
        }),
      )
    }
    const tasks = new Set<Promise<void>>()
    let failure: { readonly error: unknown } | undefined
    const launch = (group: readonly Piece[]): void => {
      let task: Promise<void> | undefined
      task = uploadGroup(group)
        .catch((error: unknown) => {
          if (failure === undefined) {
            failure = { error }
            stop.abort(error)
          }
        })
        .finally(() => {
          if (task !== undefined) tasks.delete(task)
        })
      tasks.add(task)
    }
    try {
      for (;;) {
        active.throwIfAborted()
        if (failure !== undefined) break
        // At most two groups in memory: stop reading until one is done.
        while (tasks.size >= MAX_GROUPS) await Promise.race(tasks)
        if (failure !== undefined) break
        active.throwIfAborted()
        const group = await nextGroup()
        if (group.pieces.length > 0) launch(group.pieces)
        if (group.end) break
      }
      while (tasks.size > 0) await Promise.race(tasks)
    } finally {
      // A cutter still reading ends when it can; nothing waits for it after a stop.
      void iterator.return?.()?.catch(() => {})
    }
    if (signal.aborted) throw signal.reason
    if (failure !== undefined) throw failure.error
    return head === undefined ? {} : { head }
  }

  try {
    const firstCut = await upload()
    let head = firstCut.head
    let seen: { readonly pieces: number; readonly bytes: number } | undefined
    let lastGrew = Date.now()
    let rounds = 0
    for (;;) {
      signal.throwIfAborted()
      if (head === undefined)
        throw new TargetError('The files could not be sent: the project was cut without a head.')
      body.head = head
      await announce('placing')
      const answer = await ask<LargeAnswer>(`${source}/large`, body, {
        first: first.large,
        key,
        now: false,
        timeoutMs: 30_000,
      })
      signal.throwIfAborted()
      if (answer.state === 'succeeded') return { kind: 'applied' }
      if (answer.state === 'fetching') {
        const piecesInBox = answer.piecesInBox ?? 0
        const bytesInBox = answer.bytesInBox ?? 0
        const grew = seen === undefined || piecesInBox > seen.pieces || bytesInBox > seen.bytes
        if (grew) {
          lastGrew = Date.now()
          seen = { pieces: piecesInBox, bytes: bytesInBox }
        } else if (Date.now() - lastGrew >= PATIENCE.stillMs) {
          throw new TargetError(STOPPED)
        }
        await pause(PATIENCE.fetchPauseMs, signal)
        continue
      }
      if (answer.state === 'upload') {
        rounds += 1
        if (rounds > 3) throw new TargetError(FAILED_UPLOAD)
        const missing = new Set<string>(answer.missing ?? [])
        for (const hash of missing) {
          done.delete(hash)
          claimed.delete(hash)
        }
        if (missing.size > 0) {
          const more = await upload(missing)
          head = more.head ?? head
        }
        continue
      }
      const { state, reason } = answer as { readonly state: string; readonly reason?: string }
      throw new TargetError(
        `The box did not take the files: ${(reason ?? state).replaceAll('_', ' ')}`,
      )
    }
  } catch (error) {
    if (error instanceof Refused) return { kind: 'refused', paths: error.paths }
    if (error instanceof Elsewhere) return { kind: 'elsewhere' }
    if (signal.aborted) throw signal.reason
    throw error
  }
}

/** Waits, and ends with the signal's own reason when it stops. */
async function pause(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await sleep(ms, undefined, { signal })
  } catch (error) {
    if (signal.aborted) throw signal.reason
    throw error
  }
}
