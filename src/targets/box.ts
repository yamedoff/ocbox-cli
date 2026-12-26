import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { deflateSync } from 'node:zlib'
import { Api, ApiError } from '../account/api.js'
import { startBox, stopped } from '../account/boxes.js'
import { closeConnections } from '../account/http.js'
import { AccountError } from '../account/sign-in.js'
import { shellQuote } from '../platform/shell-quote.js'
import {
  type Changes,
  type ConnectOptions,
  type FileWrite,
  type Machine,
  type MachineFile,
  type OpenTarget,
  type Program,
  type RunOutcome,
  type RunRequest,
  TargetError,
  UnclearError,
} from './contract.js'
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

const REFUSED = 'ocb: the command did not run: '
const REFUSED_EXIT = 97
/** Most commands end sooner; after this the output is shown while the command runs. */
const PATIENCE_MS = 2_000
const POLL_MS = 400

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

function sendable(files: readonly FileWrite[]) {
  return files.map(({ path, content, executable, base }) => ({
    path,
    content: content.toString('base64'),
    mode: executable ? 0o755 : 0o644,
    ...(base === 'any' ? {} : { base }),
  }))
}
/** The same for files that go with a command, which may also be text there. */
const withCommand = (files: readonly FileWrite[]) =>
  sendable(files).map((file) => ({ ...file, encoding: 'base64' }))

/** Whether the files and the command fit in one web request. */
function fitsOneRequest({ changes }: RunRequest, command: string): boolean {
  const { write, remove } = changes
  // The request can write files but not remove them.
  if (remove.length > 0 || write.length > MAX_FILES) return false
  const size = Buffer.byteLength(command)
  if (size > MAX_COMMAND) return false
  if (write.length === 0) return true
  if (write.reduce((sum, { content }) => sum + content.length, 0) > 1024 * 1024) return false
  const packed = Math.ceil(deflateSync(JSON.stringify(withCommand(write))).length / 3) * 4
  return packed <= MAX_PACKED && packed + size <= MAX_PACKED_AND_COMMAND
}

/** Whether the service takes these changes in one request of their own, before the command. */
function fitsOnePush({ write, remove }: Changes): boolean {
  const count = write.length + remove.length
  const size = write.reduce((sum, { content }) => sum + content.length, 0)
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
    if (!fitsOneRequest(request, command)) {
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
    const start = (wait: boolean, signal?: AbortSignal): Promise<Execution> =>
      this.#api.call('POST', `sessions/${this.#box}/executions`, {
        body: {
          command,
          ...(wait ? { wait } : {}),
          ...(write.length === 0 ? {} : { files: withCommand(write) }),
        },
        key,
        signal,
      })
    let execution: Execution
    try {
      execution = await this.#awake(
        () => sooner((wait) => start(wait, request.signal)),
        request.signal,
      )
    } catch (error) {
      // Stopped before the answer came: the same key says which command to stop.
      if (request.signal.aborted) await this.#cancel((await start(false)).id)
      throw error
    }
    if (execution.result === undefined) return this.#follow(execution.id, request)
    return this.#finish(execution.result, request, false)
  }

  /**
   * Sends the changes alone. The box takes all of them or none. `elsewhere`: it took none and SSH
   * has to do it, because they are too large, or the box or the service does not offer this.
   */
  async #push({ changes, signal }: RunRequest): Promise<RunOutcome | 'applied' | 'elsewhere'> {
    if (!fitsOnePush(changes)) return 'elsewhere'
    const key = randomUUID()
    const push = () =>
      // Not stopped halfway: whether the files arrived must be known, or the next run would take
      // them for files that somebody changed in the box.
      this.#api.call<{ readonly state: string; readonly reason?: string }>(
        'POST',
        `sessions/${this.#box}/source/files`,
        {
          body: {
            files: sendable(changes.write),
            remove: changes.remove.map(({ path, base }) => ({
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
    throw new UnclearError(
      'The box did not confirm that it took the files, so the command did not run. Run it again: ocbox then finds out what arrived.',
    )
  }

  read(
    choose: (files: readonly MachineFile[]) => readonly string[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, Buffer>> {
    return this.#overSsh((machine) => machine.read(choose, signal), signal)
  }

  connect(command: string | undefined, how: ConnectOptions): Promise<Program> {
    return this.#overSsh((machine) => machine.connect(command, how), how.signal)
  }

  async close(): Promise<void> {
    for (const settings of this.#settings) rmSync(settings, { recursive: true, force: true })
    closeConnections()
  }

  /** Shows a longer command's output while it runs. */
  async #follow(execution: string, request: RunRequest): Promise<RunOutcome> {
    const { signal } = request
    let applied = false
    let seen = -1
    let cursor: string | null = null
    try {
      for (;;) {
        let ended = false
        for (let more = true; more; ) {
          const page: EventPage = await this.#api.call(
            'GET',
            `executions/${execution}/events?limit=100${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`,
            { signal },
          )
          for (const { sequence, kind, message } of page.data) {
            if (sequence <= seen) continue
            seen = sequence
            if (kind === 'stderr' && !applied && message.startsWith(REFUSED))
              return refusal(message)
            if (!applied && kind !== 'progress') {
              applied = true
              request.applied()
            }
            if (kind === 'stdout') request.stdout(Buffer.from(message))
            else if (kind === 'stderr') request.stderr(Buffer.from(message))
            else ended ||= ['completed', 'failed', 'cancelled'].includes(kind)
          }
          more = page.nextCursor !== null
          cursor = page.nextCursor ?? cursor
        }
        if (ended) break
        // Asking for the command is also what moves its bookkeeping on.
        await this.#api.call('GET', `executions/${execution}`, { signal })
        await sleep(POLL_MS, undefined, { signal })
      }
      const result: Result = await this.#api.call('GET', `executions/${execution}/result`, {
        signal,
      })
      return this.#finish(result, request, applied)
    } catch (error) {
      if (signal.aborted) await this.#cancel(execution)
      throw error
    }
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
  #finish(result: Result, request: RunRequest, shown: boolean): RunOutcome {
    if (result.kind === 'infrastructure') throw new TargetError(result.error.message)
    if (result.kind === 'cancelled') throw new TargetError('The command was cancelled.')
    if (!shown) {
      if (result.exitCode === REFUSED_EXIT && result.stderr.startsWith(REFUSED))
        return refusal(result.stderr)
      request.applied()
      if (result.stdout !== '') request.stdout(Buffer.from(result.stdout))
      if (result.stderr !== '') request.stderr(Buffer.from(result.stderr))
    }
    if (result.truncated)
      request.stderr(Buffer.from('ocbox: the output was longer; only part of it was kept\n'))
    return { kind: 'finished', exitCode: result.exitCode }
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

/**
 * Starts the command and waits for its end; when that takes long, repeats the start without the
 * wait. Both carry one key, so it is one command, and whichever answers first is used.
 */
async function sooner(start: (wait: boolean) => Promise<Execution>): Promise<Execution> {
  const waiting = start(true)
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
    return await Promise.any([waiting, start(false)])
  } catch (error) {
    throw error instanceof AggregateError ? error.errors[0] : error
  }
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
