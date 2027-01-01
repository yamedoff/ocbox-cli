import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { type Api, ApiError, type FileVersion } from '../account/api.js'
import { send } from '../account/http.js'
import { AccountError, NotReached } from '../account/sign-in.js'
import { TargetError } from './contract.js'

/** What the cutter gives for a whole project: its head once, and each piece of at most 8 MiB. */
export type CutEvent =
  | {
      readonly kind: 'piece'
      readonly hash: string
      readonly stored: number
      /** Absent when the piece was rebuilt from the record; the bytes are asked for by hash. */
      readonly bytes?: Buffer
      /** True on the first event when this cut replaced a recorded cut that did not match. */
      readonly recut?: boolean
    }
  | {
      readonly kind: 'head'
      readonly head: { readonly fingerprint: string }
      readonly recut?: boolean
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
  /**
   * Asks the cutter for just these pieces again, with their bytes. Absent: cut again in full.
   */
  readonly cutOnly?: (hashes: ReadonlySet<string>) => AsyncIterable<CutEvent>
  /**
   * Whether a version the box holds of a path is one this caller put there itself, so a push may
   * replace it instead of refusing.
   */
  readonly mayReplace?: (path: string, base: string | null) => boolean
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
/** No piece is larger, so a group stops with this much left: no piece is ever read for a full group. */
const MAX_PIECE_BYTES = 8 * 1024 * 1024
/** Groups being sent at once. The first ones are small, so their bytes count, not only their number. */
const MAX_GROUPS = 8
/**
 * Pieces this small together go inside the last request: nothing is uploaded or fetched for them.
 * In base64 they and the head stay under what one request may hold. Of a larger project only the
 * list goes inside: the last request waits for every upload, so bytes in it cost more there than
 * beside the other uploads (measured: 0.6 MB inside made it a second slower).
 */
export const INSIDE = { wholeBytes: 1_500_000, tailBytes: 128 * 1024 }
const MAX_PUTS = 8
const MAX_TRIES = 5
/** How far a push that may replace edited files goes before it gives up. */
const MAX_REPLACE_PATHS = 400
const MAX_REPLACE_ROUNDS = 20
/** At most four progress calls a second within one stage. */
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
  /** How long the service may take to answer a finish request. */
  placeTimeoutMs: 30_000,
}

const FAILED_UPLOAD =
  'The files could not be sent: the connection failed several times. Run it again: what arrived is kept.'
const STOPPED = 'The box stopped taking the files. Run it again: what arrived is kept.'
const UNCONFIRMED =
  'The box did not confirm that it took the files, so the command did not run. Run it again: ocbox then finds out what arrived.'
const NOT_OFFERED = 'api_source_large_unavailable'

/** Keeps only so many PUTs going at once; the rest wait their turn. */
export class Limiter {
  #active = 0
  readonly #waiting: (() => void)[] = []

  constructor(readonly most: number) {}

  async run<Answer>(task: () => Promise<Answer>, signal?: AbortSignal): Promise<Answer> {
    signal?.throwIfAborted()
    if (this.#active >= this.most) {
      await new Promise<void>((go, fail) => {
        const take = (): void => {
          signal?.removeEventListener('abort', onAbort)
          go()
        }
        const onAbort = (): void => {
          const at = this.#waiting.indexOf(take)
          if (at !== -1) this.#waiting.splice(at, 1)
          fail(signal?.reason)
        }
        this.#waiting.push(take)
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    } else {
      this.#active += 1
    }
    try {
      // A turn handed over just as the caller stopped is passed on, not used.
      signal?.throwIfAborted()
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
  constructor(
    readonly paths: readonly string[],
    readonly versions: readonly FileVersion[],
  ) {}
}

/** The service or the box does not take a project this way, so SSH has to. */
class Elsewhere {}

/** What is needed to upload one piece, and nothing of its bytes. */
interface Piece {
  readonly hash: string
  readonly stored: number
}

/** One piece with its bytes in base64, as it goes inside the request. */
interface Inside {
  readonly hash: string
  readonly content: string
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
  readonly pieces?: number
  readonly piecesInBox?: number
  readonly bytes?: number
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
  cutOnly,
  mayReplace,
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
  /** Says at once that another stage began: the push does not wait for its own progress. */
  const announce = (stage: 'sending' | 'placing'): void => {
    lastReport = Date.now()
    progress?.({ sentBytes, stage })
  }

  const first: { pieces: First; large: First } = {
    pieces: { still: true },
    large: { still: true },
  }
  /** What a push that may replace edited files sends back, the newest version of each path. */
  const versions = new Map<string, string | null>()
  let replaceRounds = 0
  const body = {
    head: undefined as unknown,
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
              throw new Refused(error.paths, error.versions)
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

  const put = async (piece: Piece, address: Address, bytes: Buffer): Promise<void> => {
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
        const answer = await limiter.run(
          () =>
            send({
              method: 'PUT',
              url: new URL(current.url),
              headers: { 'content-type': 'application/octet-stream' },
              body: bytes,
              signal: active,
              timeoutMs: PATIENCE.putTimeoutMs,
            }),
          active,
        )
        outcome =
          answer.status >= 200 && answer.status < 300
            ? 'ok'
            : answer.status === 403
              ? 'forbidden'
              : 'failed'
      } catch {
        // An error names the address, which is a secret, so it is never kept or shown.
        active.throwIfAborted()
        outcome = 'failed'
      }
      if (outcome === 'ok') {
        done.add(piece.hash)
        sentBytes += bytes.length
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

  /**
   * Uploads the pieces `only` names, or all of them; gives back the head the cutter gave. The
   * bytes of a piece are kept only while its group is being sent, and not after its PUT is over.
   */
  const upload = async (
    only?: ReadonlySet<string>,
  ): Promise<{
    readonly head?: { readonly fingerprint: string }
    readonly inside: readonly Inside[]
  }> => {
    announce('sending')
    const iterator = (only !== undefined && cutOnly !== undefined ? cutOnly(only) : cut())[
      Symbol.asyncIterator
    ]()
    let head: { readonly fingerprint: string } | undefined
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
    interface Group {
      readonly pieces: Piece[]
      readonly bytes: Map<string, Buffer>
    }
    /**
     * Reads one group, of at most `most` pieces or 32 MiB, with its bytes; `end` at the cutter's
     * end. It stops as soon as it holds more than `enough` bytes.
     */
    /** `only`, until a cut in full replaces a recorded cut that did not match. */
    let filter = only
    const takeGroup = async (
      most: number,
      enough = MAX_GROUP_BYTES,
    ): Promise<{ readonly group: Group; readonly end: boolean }> => {
      const group: Group = { pieces: [], bytes: new Map() }
      let bytes = 0
      for (;;) {
        // A full group stops before the next piece is read: nothing is read ahead.
        if (
          group.pieces.length >= most ||
          bytes > Math.min(enough, MAX_GROUP_BYTES - MAX_PIECE_BYTES)
        )
          return { group, end: false }
        const next = await withStop(iterator.next())
        if (next.done === true) return { group, end: true }
        const event = next.value
        // A recorded cut that did not match is replaced by a full cut: take all it offers.
        if (event.recut === true) filter = undefined
        if (event.kind === 'head') {
          head = event.head
          continue
        }
        if (filter !== undefined && !filter.has(event.hash)) continue
        if (claimed.has(event.hash) || done.has(event.hash)) continue
        // A piece rebuilt from the record has no bytes here: the box asks for it by hash when it
        // lacks it, and only then are its files read.
        if (event.bytes === undefined) continue
        claimed.add(event.hash)
        group.pieces.push({ hash: event.hash, stored: event.stored })
        group.bytes.set(event.hash, event.bytes)
        bytes += event.stored
      }
    }
    const uploadGroup = async ({ pieces, bytes }: Group): Promise<void> => {
      const answers = await askPieces(pieces)
      const byHash = new Map(pieces.map((piece) => [piece.hash, piece]))
      await Promise.all(
        answers.map(async (address) => {
          const piece = byHash.get(address.hash)
          if (piece === undefined) return
          // The bytes are taken out for the PUT and nothing keeps them afterwards.
          const data = bytes.get(piece.hash)
          bytes.delete(piece.hash)
          if (address.url === null) {
            done.add(piece.hash)
            return
          }
          if (data === undefined) return
          await put(piece, { url: address.url, expiresAt: address.expiresAt }, data)
        }),
      )
      // Nothing of this group's bytes is kept once its uploads are over.
      bytes.clear()
    }
    /** Takes the last pieces of the last group out of it, as many as fit inside the request. */
    const takeInside = ({ pieces, bytes }: Group, room: number): readonly Inside[] => {
      const inside: Inside[] = []
      let left = room
      for (;;) {
        const last = pieces.at(-1)
        const data = last === undefined ? undefined : bytes.get(last.hash)
        if (last === undefined || data === undefined || data.length > left) return inside
        if (inside.length === MAX_PIECES) return inside
        left -= data.length
        inside.push({ hash: last.hash, content: data.toString('base64') })
        bytes.delete(last.hash)
        pieces.pop()
      }
    }
    let inside: readonly Inside[] = []
    const tasks = new Set<Promise<void>>()
    /** The bytes of the groups being sent. */
    let holding = 0
    let failure: { readonly error: unknown } | undefined
    const launch = (group: Group): void => {
      let task: Promise<void> | undefined
      const size = group.pieces.reduce((sum, { stored }) => sum + stored, 0)
      holding += size
      task = uploadGroup(group)
        .catch((error: unknown) => {
          if (failure === undefined) {
            failure = { error }
            stop.abort(error)
          }
        })
        .finally(() => {
          holding -= size
          if (task !== undefined) tasks.delete(task)
        })
      tasks.add(task)
    }
    try {
      // The first group waits only until the project is known to be too large for one request. The
      // groups grow from there, so sending starts while the rest is still being cut.
      for (let round = 0; ; round += 1) {
        active.throwIfAborted()
        if (failure !== undefined) break
        // At most two full groups in memory: stop reading until there is room for another.
        while (tasks.size >= MAX_GROUPS || holding > MAX_GROUP_BYTES) await Promise.race(tasks)
        if (failure !== undefined) break
        active.throwIfAborted()
        const whole = round === 0 && only === undefined
        const { group, end } = whole
          ? await takeGroup(MAX_PIECES, INSIDE.wholeBytes)
          : await takeGroup(Math.min(MAX_PIECES, 2 ** round))
        if (end && only === undefined)
          inside = takeInside(group, whole ? INSIDE.wholeBytes : INSIDE.tailBytes)
        if (group.pieces.length > 0) launch(group)
        if (end) break
      }
      while (tasks.size > 0) await Promise.race(tasks)
    } finally {
      // A cutter still reading ends when it can; nothing waits for it after a stop.
      void iterator.return?.()?.catch(() => {})
    }
    if (signal.aborted) throw signal.reason
    if (failure !== undefined) throw failure.error
    return { ...(head === undefined ? {} : { head }), inside }
  }

  try {
    const firstCut = await upload()
    let head = firstCut.head
    /**
     * Sent until the push is taken: the box then has them, or names what it lacks. A refused one
     * brings them again, as a refusal leaves nothing in the box.
     */
    let inside = firstCut.inside
    let seen: { readonly pieces: number; readonly bytes: number } | undefined
    let lastGrew = Date.now()
    let uploadRounds = 0
    /**
     * What a refusal says the box holds. All of it has to be a version this caller put there, or
     * the push is refused, naming the paths it may not replace.
     */
    const replaceable = (error: Refused): boolean => {
      if (mayReplace === undefined || error.versions.length === 0) return false
      const held = new Map(error.versions.map(({ path, base }) => [path, base]))
      const named = error.paths.length > 0 ? error.paths : [...held.keys()]
      const denied = named.filter((path) => {
        if (!held.has(path)) return true
        return !mayReplace(path, held.get(path) ?? null)
      })
      if (denied.length === 0) return true
      throw new Refused(denied, error.versions)
    }
    announce('placing')
    for (;;) {
      signal.throwIfAborted()
      if (head === undefined)
        throw new TargetError('The files could not be sent: the project was cut without a head.')
      body.head = head
      const listed = [...versions.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([path, base]) => ({ path, base }))
      const payload = {
        ...body,
        ...(listed.length === 0 ? {} : { replace: listed }),
        ...(inside.length === 0 ? {} : { inline: inside }),
      }
      let answer: LargeAnswer
      try {
        answer = await ask<LargeAnswer>(`${source}/large`, payload, {
          first: first.large,
          key,
          now: false,
          timeoutMs: PATIENCE.placeTimeoutMs,
        })
        inside = []
      } catch (error) {
        if (error instanceof Refused && replaceable(error)) {
          for (const { path, base } of error.versions) versions.set(path, base)
          replaceRounds += 1
          if (versions.size > MAX_REPLACE_PATHS || replaceRounds > MAX_REPLACE_ROUNDS)
            throw new Elsewhere()
          continue
        }
        throw error
      }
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
        uploadRounds += 1
        if (uploadRounds > 3) throw new TargetError(FAILED_UPLOAD)
        const missing = new Set<string>(answer.missing ?? [])
        for (const hash of missing) {
          done.delete(hash)
          claimed.delete(hash)
        }
        if (missing.size > 0) {
          // A piece the box asks for after a cut in full came without bytes in a recorded cut:
          // the cutter reads exactly its files again, with no head and no other piece.
          const listed = missing as ReadonlySet<string>
          const more = await upload(listed)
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
