import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { deflateSync } from 'node:zlib'
import { Api, ApiError } from '../account/api.js'
import { startBox, stopped } from '../account/boxes.js'
import { closeConnections } from '../account/http.js'
import { shellQuote } from '../platform/shell-quote.js'
import {
  type ConnectOptions,
  type FileWrite,
  type Machine,
  type MachineFile,
  type OpenTarget,
  type Program,
  type RunOutcome,
  type RunRequest,
  TargetError,
} from './contract.js'
import { ShellMachine } from './shell-machine.js'

const FOLDER = '~/workspace'
/** The service's own limits for files that travel with a command. */
const MAX_FILES = 50
const MAX_PACKED = 40 * 1024
const MAX_PACKED_AND_COMMAND = 48 * 1024
const MAX_COMMAND = 8192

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

function sendable(files: readonly FileWrite[]): readonly object[] {
  return files.map(({ path, content, executable, base }) => ({
    path,
    content: content.toString('base64'),
    encoding: 'base64',
    mode: executable ? 0o755 : 0o644,
    ...(base === 'any' ? {} : { base }),
  }))
}

/** Whether the files and the command fit in one web request. */
function fitsOneRequest({ changes }: RunRequest, command: string): boolean {
  const { write, remove } = changes
  // The request can write files but not remove them.
  if (remove.length > 0 || write.length > MAX_FILES) return false
  const size = Buffer.byteLength(command)
  if (size > MAX_COMMAND) return false
  if (write.length === 0) return true
  if (write.reduce((sum, { content }) => sum + content.length, 0) > 1024 * 1024) return false
  const packed = Math.ceil(deflateSync(JSON.stringify(sendable(write))).length / 3) * 4
  return packed <= MAX_PACKED && packed + size <= MAX_PACKED_AND_COMMAND
}

/** An OpenCloudBox box. Small edits go with the command in one request; the rest over SSH. */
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
    if (!fitsOneRequest(request, command))
      return this.#overSsh((machine) => machine.run(request), request.signal)

    const { write } = request.changes
    const key = randomUUID()
    const start = (wait: boolean, signal?: AbortSignal): Promise<Execution> =>
      this.#api.call('POST', `sessions/${this.#box}/executions`, {
        body: {
          command,
          ...(wait ? { wait } : {}),
          ...(write.length === 0 ? {} : { files: sendable(write) }),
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
