import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { deflateSync } from 'node:zlib'
import { Api, ApiError, UNCONFIRMED } from '../account/api.js'
import { startBox, stopped } from '../account/boxes.js'
import { closeConnections } from '../account/http.js'
import type { EndedExecution, Interruption, LiveEvent } from '../account/live.js'
import { AccountError, NotReached } from '../account/sign-in.js'
import { shellQuote } from '../platform/shell-quote.js'
import { readBoxFiles } from './box-files.js'
import {
  type Changes,
  type ConnectOptions,
  type FileRemoval,
  type FileWrite,
  type Hash,
  type Machine,
  type MachineFile,
  type OpenTarget,
  type Program,
  type RunOutcome,
  type RunRequest,
  TargetError,
  type WholeProject,
} from './contract.js'
import { type LargeOutcome, sendLarge } from './large-push.js'
import {
  cutPieces,
  PIECES_MAX_FILES,
  PIECES_MAX_TOTAL_BYTES,
  PiecesCutError,
  piecesPath,
} from './pieces.js'
import { ShellMachine } from './shell-machine.js'

const FOLDER = '~/workspace'
/** The service's own limits for files that travel with a command. */
const MAX_FILES = 50
const MAX_PACKED = 40 * 1024
const MAX_PACKED_AND_COMMAND = 48 * 1024
const MAX_COMMAND = 8192
/** The service's own limits for changes sent before the command. */
const MAX_CHANGES = 200
const MAX_CHANGES_BYTES = 2 * 1024 * 1024
/** This box takes changes over SSH only. */
const NOT_OFFERED = 'api_source_changes_unavailable'
/** A newer push reached the box first, so it cannot say what became of this one. */
const OUTCOME_UNKNOWN = 'source_push_outcome_unknown'
/** How often changes are sent before ocbox gives up on an answer. */
const PUSH_ATTEMPTS = 3
/** Not a request the service knows, as with an older one, or one it finds too large. */
const NOT_TAKEN = [400, 404, 413, 422]
/** A whole project above this, with changes under a tenth of it, is cheaper over SSH. */
const LARGE_PROJECT_BYTES = 256 * 1024 * 1024
/** Removals before a large push go over the direct road, this many paths at a time. */
const REMOVALS_AT_ONCE = 200

const REFUSED = 'ocb: the command did not run: '
const REFUSED_EXIT = 97
/** An answer that takes longer is asked for once more, without waiting for the command. */
const PATIENCE_MS = 2_000
const POLL_MS = 400
/** A live connection is opened again after a short pause, and for this long while that fails. */
const RECONNECT_MS = 100
const RECONNECT_MOST_MS = 3_000
export const PATIENCE = {
  lostMs: 60_000,
  /** The same before the command has a name: nothing can be shown yet. */
  startMs: 10_000,
}
/** One that lasted this long was a good one. */
const GOOD_MS = 5_000
/** An older service, a box whose commands cannot be watched, or too many watched at once. */
const UNWATCHED = [404, 409, 429]

type Result =
  | {
      readonly kind: 'command'
      readonly exitCode: number
      readonly stdout: string
      readonly stderr: string
      readonly truncated: boolean
    }
  | { readonly kind: 'infrastructure'; readonly error: { readonly message: string } }
  | { readonly kind: 'cancelled' }

interface Execution {
  readonly id: string
  readonly result?: Result
}

/** What a start answers: the command, shown live where the service can. */
type Started = { readonly events: AsyncGenerator<LiveEvent> } | { readonly answer: Execution }

interface EventPage {
  readonly data: readonly {
    readonly sequence: number
    readonly kind: string
    readonly message: string
  }[]
  readonly nextCursor: string | null
}

interface SshAccess {
  readonly host: string
  readonly port: number
  readonly user: string
  readonly token: string
}

interface Sent {
  readonly path: string
  readonly content: string
  readonly mode: number
  readonly base?: Hash | null
  readonly encoding?: 'base64'
}

/** The files as the service takes them; read one after the other, so a failure stops the rest. */
async function sendable(files: readonly FileWrite[]): Promise<Sent[]> {
  const sent: Sent[] = []
  for (const { path, read, executable, base } of files)
    sent.push({
      path,
      content: (await read()).toString('base64'),
      mode: executable ? 0o755 : 0o644,
      ...(base === 'any' ? {} : { base }),
    })
  return sent
}

/** The same for files that go with a command, which may also be text there. */
const withCommand = async (files: readonly FileWrite[]): Promise<Sent[]> =>
  (await sendable(files)).map((file) => ({ ...file, encoding: 'base64' }))

/** What `fitsOneRequest` read to measure, so the command sends the same files without reading again. */
type Packed = { readonly files: readonly Sent[] }

/** Whether the files and the command fit in one web request. Reads nothing when the sizes say no. */
async function fitsOneRequest(
  { changes }: RunRequest,
  command: string,
): Promise<Packed | undefined> {
  const { write, remove } = changes
  // The request can write files but not remove them.
  if (remove.length > 0 || write.length > MAX_FILES) return undefined
  const size = Buffer.byteLength(command)
  if (size > MAX_COMMAND) return undefined
  if (write.length === 0) return { files: [] }
  if (write.reduce((sum, file) => sum + file.size, 0) > 1024 * 1024) return undefined
  const files = await withCommand(write)
  const packed = Math.ceil(deflateSync(JSON.stringify(files)).length / 3) * 4
  return packed <= MAX_PACKED && packed + size <= MAX_PACKED_AND_COMMAND ? { files } : undefined
}

/** Whether the service takes these changes in one request of their own, before the command. */
function fitsOnePush({ write, remove }: Changes): boolean {
  const count = write.length + remove.length
  const size = write.reduce((sum, { size }) => sum + size, 0)
  return count > 0 && count <= MAX_CHANGES && size <= MAX_CHANGES_BYTES
}

/**
 * An OpenCloudBox box. Small edits go with the command in one request, larger ones in a request
 * before it, and the rest over SSH.
 */
class Box implements Machine {
  readonly id: string
  readonly #box: string
  readonly #api: Api
  /** Folders with the settings of the SSH connections opened so far. */
  readonly #settings: string[] = []

  constructor(api: Api, box: string) {
    this.id = `box:${api.host}:${box}`
    this.#box = box
    this.#api = api
    api.prepare()
  }

  async run(request: RunRequest): Promise<RunOutcome> {
    const command =
      request.folder === ''
        ? request.command
        : `cd ${shellQuote(request.folder)} || exit\n${request.command}`
    const together = await fitsOneRequest(request, command)
    if (together === undefined) {
      const sent =
        Buffer.byteLength(command) > MAX_COMMAND ? 'elsewhere' : await this.#push(request)
      if (sent === 'elsewhere')
        return this.#overSsh((machine) => machine.run(request), request.signal)
      if (sent !== 'applied') return sent
      request.applied()
      request.signal.throwIfAborted()
      // What was sent is remembered now, so the rest is a run without changes.
      return this.run({ ...request, changes: { write: [], remove: [] }, applied: () => {} })
    }

    const { write } = request.changes
    const key = randomUUID()
    const body = { command, ...(write.length === 0 ? {} : { files: together.files }) }
    /** Whether the service may have the command, although it gave no answer about it. */
    let sent = false
    const asked = async (ask: () => Promise<Started>, signal?: AbortSignal): Promise<Started> => {
      try {
        return await ask()
      } catch (error) {
        if (signal?.aborted) throw error
        if (refused(error)) throw sent ? this.#mayRun(error) : error
        const busy =
          error instanceof ApiError &&
          [429, 503].includes(error.status) &&
          error.reason !== UNCONFIRMED
        if (!sent && (busy || error instanceof NotReached)) throw error
        sent = true
        throw new Unanswered(this.#lost().message)
      }
    }
    // One key, so it is one command however often it is sent.
    const plain = async (signal?: AbortSignal): Promise<Started> => ({
      answer: await this.#api.call<Execution>('POST', `sessions/${this.#box}/executions`, {
        body,
        key,
        signal,
      }),
    })
    const start: Start = async (live, signal) => {
      if (!live) return asked(() => plain(signal), signal)
      const ask = (): Promise<Started> =>
        this.#api.live<Execution>('POST', `sessions/${this.#box}/executions`, {
          body: { ...body, wait: true },
          key,
          signal,
        })
      const surely = async (way: () => Promise<Started>): Promise<Started> => {
        try {
          return await asked(way, signal)
        } catch (error) {
          if (signal?.aborted || !(error instanceof Unanswered)) throw error
          // Whether the command runs is known by asking for it again.
          return this.#persist(() => asked(way, signal), signal, PATIENCE.startMs)
        }
      }
      try {
        return await surely(ask)
      } catch (error) {
        if (signal?.aborted || !(error instanceof ApiError) || error.status !== 429) throw error
        return surely(() => plain(signal))
      }
    }
    const output = new Output(request, write.length > 0)
    let id: string | undefined
    try {
      const started = await this.#awake(() => sooner(start, request.signal), request.signal)
      if ('answer' in started) {
        id = started.answer.id
        if (started.answer.result !== undefined)
          return this.#finish(started.answer.result, output, false)
      }
      return await this.#watch(started, start, output, request.signal, (named) => {
        id = named
      })
    } catch (error) {
      if (request.signal.aborted) {
        // Perhaps before any answer: the same key says which command to stop.
        if (id === undefined) id = ((await start(false)) as { answer: Execution }).answer.id
        await this.#cancel(id)
      }
      throw error
    }
  }

  /**
   * Sends the changes alone. The box takes all of them or none. `elsewhere`: it took none and SSH
   * has to do it, because they are too large, or the box or the service does not offer this.
   */
  async #push(request: RunRequest): Promise<RunOutcome | 'applied' | 'elsewhere'> {
    if (!fitsOnePush(request.changes)) return this.#pushLarge(request)
    return this.#pushFiles(request.changes, request.signal)
  }

  /**
   * Sends what `fitsOnePush` allows: files and removals, or removals alone. The box takes all of
   * them or none.
   */
  async #pushFiles(
    { write, remove }: Pick<Changes, 'write' | 'remove'>,
    signal: AbortSignal,
  ): Promise<RunOutcome | 'applied' | 'elsewhere'> {
    const files = await sendable(write)
    const key = randomUUID()
    const push = () =>
      // Not stopped halfway: whether the files arrived must be known, or the next run would take
      // them for files that somebody changed in the box.
      this.#api.call<{ readonly state: string; readonly reason?: string }>(
        'POST',
        `sessions/${this.#box}/source/files`,
        {
          body: {
            files,
            remove: remove.map(({ path, base }) => ({
              path,
              ...(base === 'any' ? {} : { base }),
            })),
          },
          key,
        },
      )
    signal.throwIfAborted()
    let unsure = false
    for (let attempt = 1; ; attempt += 1) {
      try {
        const { state, reason } = await this.#awake(push, signal)
        if (state === 'succeeded') return 'applied'
        throw new TargetError(
          `The box did not take the files: ${(reason ?? state).replaceAll('_', ' ')}`,
        )
      } catch (error) {
        if (error instanceof TargetError) throw error
        if (error instanceof ApiError && error.status < 500 && error.reason !== OUTCOME_UNKNOWN) {
          if (error.reason === 'box_edited' && error.paths.length > 0)
            return { kind: 'refused', paths: error.paths }
          if (error.reason === NOT_OFFERED || NOT_TAKEN.includes(error.status)) return 'elsewhere'
          if (!unsure) throw error
        } else if (error instanceof AccountError && !(error instanceof ApiError) && !unsure) {
          // Not signed in, or never connected: nothing was sent.
          throw error
        }
        unsure = true
        // The same key again gives the first answer, or does what the lost request did not.
        if (attempt === PUSH_ATTEMPTS || signal.aborted) break
        await sleep(500 * attempt)
      }
    }
    throw new TargetError(
      'The box did not confirm that it took the files, so the command did not run. Run it again: ocbox then finds out what arrived.',
    )
  }

  /**
   * The changes do not fit one push: sends the whole project in pieces when that is cheaper, after
   * any removals. `elsewhere` when the changes are small beside a large project, the project is
   * beyond the limits, or the service does not take it this way.
   */
  async #pushLarge(request: RunRequest): Promise<RunOutcome | 'applied' | 'elsewhere'> {
    const { changes, signal } = request
    const whole = changes.whole
    if (whole === undefined) return 'elsewhere'
    const files = whole.files
    const bytes = files.reduce((sum, file) => sum + file.size, 0)
    const changed = changes.write.reduce((sum, file) => sum + file.size, 0)
    if (bytes > LARGE_PROJECT_BYTES && changed * 10 < bytes) return 'elsewhere'
    if (files.length > PIECES_MAX_FILES || bytes > PIECES_MAX_TOTAL_BYTES) return 'elsewhere'
    if (!files.every((file) => piecesPath(file.path))) return 'elsewhere'
    const removal = await this.#removeFirst(changes.remove, signal)
    if (removal !== 'applied') return removal
    const outcome = await this.#sendWhole(whole, files, request)
    if (outcome.kind === 'applied') return 'applied'
    if (outcome.kind === 'refused') return { kind: 'refused', paths: outcome.paths }
    return 'elsewhere'
  }

  /** Removes paths in groups of at most `REMOVALS_AT_ONCE`, over the direct road. */
  async #removeFirst(
    remove: readonly FileRemoval[],
    signal: AbortSignal,
  ): Promise<RunOutcome | 'applied' | 'elsewhere'> {
    for (let at = 0; at < remove.length; at += REMOVALS_AT_ONCE) {
      const group = remove.slice(at, at + REMOVALS_AT_ONCE)
      const sent = await this.#pushFiles({ write: [], remove: group }, signal)
      if (sent !== 'applied') return sent
    }
    return 'applied'
  }

  /** Cuts the whole project and lets `sendLarge` put it in the box, waking a stopped one. */
  async #sendWhole(
    whole: WholeProject,
    files: WholeProject['files'],
    request: RunRequest,
  ): Promise<LargeOutcome> {
    const { signal } = request
    const sources = files.map((file) => ({
      path: file.path,
      size: file.size,
      mode: file.executable ? 493 : 420,
      sha256: file.hash,
      open: () => file.open(),
    }))
    const total = files.reduce((sum, file) => sum + file.size, 0)
    try {
      return await this.#awake(
        () =>
          sendLarge({
            api: this.#api,
            box: this.#box,
            cut: () => cutPieces(sources, { signal }),
            mayReplace: whole.sentBefore,
            keep: whole.keep,
            signal,
            progress: ({ sentBytes, stage }) =>
              request.progress?.(
                stage === 'sending'
                  ? `Sending ${sizeInBytes(sentBytes)} of ${sizeInBytes(total)}`
                  : 'The box is putting the files in place',
              ),
          }),
        signal,
      )
    } catch (error) {
      if (error instanceof PiecesCutError) throw new TargetError(`${error.message}. Run it again.`)
      throw error
    } finally {
      request.progress?.(undefined)
    }
  }

  read(
    choose: (files: readonly MachineFile[]) => readonly string[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, Buffer>> {
    return readBoxFiles({
      api: this.#api,
      box: this.#box,
      choose,
      signal,
      overSsh: (pick) => this.#overSsh((machine) => machine.read(pick, signal), signal),
    })
  }

  connect(command: string | undefined, how: ConnectOptions): Promise<Program> {
    return this.#overSsh((machine) => machine.connect(command, how), how.signal)
  }

  async close(): Promise<void> {
    for (const settings of this.#settings) rmSync(settings, { recursive: true, force: true })
    closeConnections()
  }

  /** Asks again while the service cannot be reached or has trouble. A refusal is final. */
  async #persist<Answer>(
    ask: () => Promise<Answer>,
    signal?: AbortSignal,
    limitMs = PATIENCE.lostMs,
  ): Promise<Answer> {
    const since = Date.now()
    for (let pause = RECONNECT_MS; ; pause = Math.min(pause * 2, RECONNECT_MOST_MS)) {
      try {
        return await ask()
      } catch (error) {
        signal?.throwIfAborted()
        if (refused(error)) throw error
        if (Date.now() - since > limitMs) throw this.#lost()
      }
      await sleep(pause, undefined, { signal })
    }
  }

  /** What to say when the command can no longer be followed. */
  #lost(interruption?: Interruption): TargetError {
    if (interruption?.reason === 'box_stopped')
      return new TargetError('The box stopped or was paused while the command ran.')
    if (interruption?.resumable === false) return new TargetError(interruption.message)
    return new TargetError(`The connection was lost. ${this.#look()}`)
  }

  #look(): string {
    return (
      'The command may still be running in the box. ' +
      `Before you run it again, look with:\n  ocbox ssh --on box:${this.#box} "ps -ef"`
    )
  }

  /** The same refusal, for a command that was started or may have been. */
  #mayRun(error: unknown): unknown {
    if (!(error instanceof AccountError)) return error
    const message = `${error.message}\n${this.#look()}`
    return error instanceof ApiError
      ? new ApiError(error.status, error.reason, message, error.paths, error.versions)
      : new AccountError(message)
  }

  /**
   * Shows the output while the command runs, from the service's live answer. A connection that
   * breaks goes on after the last piece that came. Where there is no live answer, it asks again
   * and again instead.
   */
  async #watch(
    started: Started,
    start: Start,
    output: Output,
    signal: AbortSignal,
    named: (id: string) => void,
  ): Promise<RunOutcome> {
    let id = 'answer' in started ? started.answer.id : undefined
    let events = 'events' in started ? started.events : undefined
    let position: string | undefined
    let interruption: Interruption | undefined
    let pause = RECONNECT_MS
    let good = Date.now()
    for (;;) {
      signal.throwIfAborted()
      if (events === undefined) {
        try {
          const again: Started =
            id === undefined
              ? await start(true, signal)
              : await this.#api.live('GET', `executions/${id}/stream`, { signal, after: position })
          if ('answer' in again) {
            if (id !== undefined) return await this.#poll(id, output, signal)
            id = again.answer.id
            named(id)
            if (again.answer.result !== undefined)
              return this.#finish(again.answer.result, output, false)
            continue
          }
          events = again.events
        } catch (error) {
          signal.throwIfAborted()
          if (error instanceof ApiError && id !== undefined && UNWATCHED.includes(error.status))
            return this.#poll(id, output, signal)
          // A stopped box answers 503 for as long as it is stopped.
          const down = error instanceof ApiError && error.status === 503
          if (down && interruption?.reason === 'box_stopped') throw this.#lost(interruption)
          if (refused(error)) {
            if (error instanceof ApiError && interruption) throw this.#lost(interruption)
            // Without a name, the start that was refused has said it already.
            throw id === undefined ? error : this.#mayRun(error)
          }
          if (Date.now() - good > PATIENCE.lostMs) throw this.#lost(interruption)
          await sleep(pause, undefined, { signal })
          pause = Math.min(pause * 2, RECONNECT_MOST_MS)
          continue
        }
      }
      const opened = Date.now()
      interruption = undefined
      for await (const said of events) {
        if (said.event === 'execution') {
          id = said.data.execution.id
          named(id)
        } else if (said.event === 'output') {
          position = said.position ?? position
          const { data } = said
          output.add(
            data.stream,
            'text' in data ? Buffer.from(data.text) : Buffer.from(data.base64, 'base64'),
          )
          good = Date.now()
          pause = RECONNECT_MS
        } else if (said.event === 'gap') {
          position = said.position ?? position
          output.gap()
        } else if (said.event === 'end') return this.#ended(said.data.execution, output, signal)
        else if (said.event === 'interrupted') interruption = said.data
      }
      signal.throwIfAborted()
      if (interruption?.resumable === false) throw this.#lost(interruption)
      if (Date.now() - opened > GOOD_MS) {
        good = Date.now()
        pause = RECONNECT_MS
      }
      if (Date.now() - good > PATIENCE.lostMs) throw this.#lost(interruption)
      events = undefined
      await sleep(pause, undefined, { signal })
      pause = Math.min(pause * 2, RECONNECT_MOST_MS)
    }
  }

  async #ended(
    { id, state, exitCode, failureKind }: EndedExecution,
    output: Output,
    signal: AbortSignal,
  ): Promise<RunOutcome> {
    if (state === 'cancelled') return this.#finish({ kind: 'cancelled' }, output, true)
    if (exitCode !== null && failureKind !== 'infrastructure') return output.finish(exitCode)
    // No exit code of its own: the result says why.
    const result = await this.#persist(
      () => this.#api.call<Result>('GET', `executions/${id}/result`, { signal }),
      signal,
    )
    return this.#finish(result, output, true)
  }

  /** Shows the output of a command that cannot be watched live, in the steps the service keeps. */
  async #poll(execution: string, output: Output, signal: AbortSignal): Promise<RunOutcome> {
    // What a live answer already showed is not shown again.
    const shown = { stdout: output.shown('stdout'), stderr: output.shown('stderr') }
    const follow = <Answer>(ask: () => Promise<Answer>): Promise<Answer> =>
      this.#persist(ask, signal).catch((error: unknown) => {
        throw refused(error) ? this.#mayRun(error) : error
      })
    let seen = -1
    let cursor: string | null = null
    for (;;) {
      let ended = false
      for (let more = true; more; ) {
        const after: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`
        const page = await follow(() =>
          this.#api.call<EventPage>('GET', `executions/${execution}/events?limit=100${after}`, {
            signal,
          }),
        )
        for (const { sequence, kind, message } of page.data) {
          if (sequence <= seen) continue
          seen = sequence
          if (kind === 'stdout' || kind === 'stderr')
            output.add(kind, shown[kind].rest(Buffer.from(message)))
          else ended ||= ['completed', 'failed', 'cancelled'].includes(kind)
        }
        more = page.nextCursor !== null
        cursor = page.nextCursor ?? cursor
      }
      if (ended) break
      // Asking for the command is also what moves its bookkeeping on.
      await follow(() => this.#api.call('GET', `executions/${execution}`, { signal }))
      await sleep(POLL_MS, undefined, { signal })
    }
    const result = await this.#persist(
      () => this.#api.call<Result>('GET', `executions/${execution}/result`, { signal }),
      signal,
    )
    return this.#finish(result, output, true)
  }

  async #cancel(execution: string): Promise<void> {
    try {
      await this.#api.call('POST', `executions/${execution}/cancel`, { timeoutMs: 5_000 })
    } catch (error) {
      // Already over is what was wanted.
      if (!(error instanceof ApiError)) throw error
    }
  }

  /** `shown`: the output was already passed on while the command ran. */
  #finish(result: Result, output: Output, shown: boolean): RunOutcome {
    if (result.kind === 'infrastructure') throw new TargetError(result.error.message)
    if (result.kind === 'cancelled') throw new TargetError('The command was cancelled.')
    if (!shown) {
      output.add('stdout', Buffer.from(result.stdout))
      output.add('stderr', Buffer.from(result.stderr))
    }
    const outcome = output.finish(result.exitCode)
    if (result.truncated && outcome.kind === 'finished')
      output.note('the output was longer; only part of it was kept')
    return outcome
  }

  /** A box stops by itself when it is not used; asking for it starts it again. */
  async #awake<Answer>(action: () => Promise<Answer>, signal: AbortSignal): Promise<Answer> {
    try {
      return await action()
    } catch (error) {
      if (!stopped(error)) throw error
      await startBox(this.#api, this.#box, signal)
      return action()
    }
  }

  async #overSsh<Answer>(
    action: (machine: ShellMachine) => Promise<Answer>,
    signal: AbortSignal,
  ): Promise<Answer> {
    const access = await this.#awake(() => sshAccess(this.#api, this.#box, signal), signal)
    const settings = mkdtempSync(join(tmpdir(), 'ocbox-ssh-'))
    this.#settings.push(settings)
    const config = join(settings, 'config')
    writeFileSync(config, sshConfig(access), { mode: 0o600 })
    return action(
      new ShellMachine({
        id: this.id,
        label: 'The box',
        folder: FOLDER,
        start: (shellLine, terminal) => ({
          program: 'ssh',
          args: ['-F', config, terminal ? '-tt' : '-T', 'box', shellLine],
        }),
      }),
    )
  }
}

/**
 * How much of a stream came live, as it counts in the text the service keeps of it. That text has
 * a mark of its own length for every byte that is no text, so the bytes themselves do not tell.
 */
class Shown {
  #length = 0
  /** The start of a character whose other bytes did not come yet. */
  #begun = Buffer.alloc(0)

  copy(): Shown {
    const same = new Shown()
    same.#length = this.#length
    same.#begun = this.#begun
    return same
  }

  add(piece: Buffer): void {
    const all = this.#begun.length === 0 ? piece : Buffer.concat([this.#begun, piece])
    let whole = all.length
    for (let back = 1; back <= Math.min(3, all.length); back += 1) {
      const byte = all[all.length - back] as number
      if ((byte & 0xc0) === 0x80) continue
      const size = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1
      if (size > back) whole -= back
      break
    }
    this.#length += Buffer.byteLength(all.toString('utf8', 0, whole))
    this.#begun = Buffer.from(all.subarray(whole))
  }

  /** What of the next piece of the kept text did not come live. */
  rest(text: Buffer): Buffer {
    const skip = Math.min(this.#length, text.length)
    this.#length -= skip
    const next = text.subarray(skip)
    if (next.length === 0 || this.#begun.length === 0) return next
    const begun = this.#begun
    this.#begun = Buffer.alloc(0)
    if (next.subarray(0, begun.length).equals(begun)) return next.subarray(begun.length)
    // It never became a character, so the text has marks for it.
    this.#length = Buffer.byteLength(begun.toString())
    return this.rest(next)
  }
}

/**
 * What a command printed, on its way to the caller. A box that refuses the files says so in place
 * of the command's own words, so words that may still be a refusal wait until that is known.
 */
class Output {
  readonly #received = { stdout: new Shown(), stderr: new Shown() }
  readonly #request: RunRequest
  #applied = false
  #mayRefuse: boolean
  #held = Buffer.alloc(0)

  /** `files`: some go with the command, so the box may refuse them. */
  constructor(request: RunRequest, files: boolean) {
    this.#request = request
    this.#mayRefuse = files
  }

  add(stream: 'stdout' | 'stderr', piece: Buffer): void {
    if (piece.length === 0) return
    this.#received[stream].add(piece)
    if (stream === 'stderr' && this.#mayRefuse) {
      this.#held = Buffer.concat([this.#held, piece])
      const said = this.#held.toString()
      if (said.startsWith(REFUSED) || REFUSED.startsWith(said)) return
      this.#ran()
      return
    }
    this.#ran()
    this.#request[stream](piece)
  }

  /** What came of a stream so far, shown or held. */
  shown(stream: 'stdout' | 'stderr'): Shown {
    return this.#received[stream].copy()
  }

  gap(): void {
    this.note('the command printed faster than it could be sent; some output is missing here')
  }

  note(text: string): void {
    this.#request.stderr(Buffer.from(`ocbox: ${text}\n`))
  }

  finish(exitCode: number): RunOutcome {
    if (exitCode === REFUSED_EXIT && this.#held.toString().startsWith(REFUSED))
      return refusal(this.#held.toString())
    this.#ran()
    return { kind: 'finished', exitCode }
  }

  /** The files are in place and the command runs, so nothing has to wait any more. */
  #ran(): void {
    this.#mayRefuse = false
    if (!this.#applied) {
      this.#applied = true
      this.#request.applied()
    }
    if (this.#held.length === 0) return
    this.#request.stderr(this.#held)
    this.#held = Buffer.alloc(0)
  }
}

/** The start was sent, and no answer said what became of it. */
class Unanswered extends TargetError {}

/** The service said no, or this computer cannot ask: trying again would change nothing. */
function refused(error: unknown): boolean {
  if (error instanceof ApiError) return error.status < 500 && ![408, 429].includes(error.status)
  return error instanceof AccountError && !(error instanceof NotReached)
}

/** The service reports a file it did not write, and the paths as JSON. */
function refusal(message: string): RunOutcome {
  const [, reason = '', list = ''] =
    /^([a-z_]+): (\[.*\])/su.exec(message.slice(REFUSED.length).trim()) ?? []
  let paths: readonly string[] = []
  try {
    paths = JSON.parse(list) as readonly string[]
  } catch {
    // Said another way; the whole message is shown instead.
  }
  if (paths.length === 0 || (reason !== 'box_edited' && reason !== 'path_conflict'))
    throw new TargetError(`The box did not take the files: ${message.slice(REFUSED.length).trim()}`)
  return { kind: 'refused', paths }
}

type Start = (live: boolean, signal?: AbortSignal) => Promise<Started>

/**
 * Starts the command, to be shown live or answered once it ended; when neither comes soon, repeats
 * the start without waiting. Both carry one key, so it is one command, and whichever answers first
 * is used.
 */
async function sooner(start: Start, signal: AbortSignal): Promise<Started> {
  const other = new AbortController()
  const waiting = start(true, AbortSignal.any([signal, other.signal]))
  const timer = new AbortController()
  try {
    const first = await Promise.race([
      waiting,
      sleep(PATIENCE_MS, undefined, { signal: timer.signal }),
    ])
    if (first !== undefined) return first
  } finally {
    timer.abort()
  }
  try {
    const first = await Promise.any([waiting, start(false, signal)])
    // A live answer that comes now would stay open with nobody to read it.
    if ('answer' in first) other.abort()
    return first
  } catch (error) {
    if (!(error instanceof AggregateError)) throw error
    throw error.errors.find((one) => one instanceof Unanswered) ?? error.errors[0]
  }
}

/** Bytes as a person reads them: whole MB, one decimal of a GB. */
function sizeInBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

export function sshAccess(api: Api, box: string, signal?: AbortSignal): Promise<SshAccess> {
  return api.call('POST', `sessions/${box}/ssh-access`, { body: { ttlSeconds: 3600 }, signal })
}

/** Kept in a file only this user can read: arguments are visible to every process here. */
export function sshConfig({ host, port, user, token }: SshAccess): string {
  const unsafe = [host, user, token].some((value) => !/^[\x21-\x7e]+$/u.test(value))
  if (unsafe || !Number.isInteger(port)) throw new TargetError('The box gave no usable SSH access.')
  return [
    'Host box',
    `  HostName ${host}`,
    `  Port ${port}`,
    `  User ${user}#${token}`,
    '  StrictHostKeyChecking accept-new',
    // An error would name the user, and the user holds the token.
    '  LogLevel QUIET',
    '  NumberOfPasswordPrompts 0',
    '  ServerAliveInterval 30',
    '  ControlMaster no',
    '  ControlPath none',
    '',
  ].join('\n')
}

export const openBox: OpenTarget = async (address, { environment }) => {
  if (!/^[A-Za-z0-9_-]+$/u.test(address))
    throw new TargetError('Name the box by its id, for example `box:ses_…`.')
  return new Box(new Api(environment), address)
}
