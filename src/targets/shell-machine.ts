import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { shellQuote } from '../platform/shell-quote.js'
import {
  type Changes,
  type ConnectOptions,
  type Machine,
  type MachineFile,
  type Program,
  type RunOutcome,
  type RunRequest,
  TargetError,
} from './contract.js'
import { CONNECT_SCRIPT, READ_SCRIPT, RUN_SCRIPT } from './remote-script.js'
import { readTar, writeTar } from './tar.js'

/**
 * How to start one shell line on the machine: a program and its arguments, no local shell. The
 * line must get a process group of its own there, as `sshd` and `docker exec` give it, because
 * stopping the command stops that whole group.
 */
export type ShellStart = (
  shellLine: string,
  terminal: boolean,
) => Program & {
  /** For a program that runs the line on this computer: gives it the group of its own. */
  readonly detached?: boolean
}

export interface ShellMachineOptions {
  readonly id: string
  /** The machine as the user knows it, for messages. */
  readonly label: string
  /** Folder on the machine; `~/…` starts at the user's home there. */
  readonly folder: string
  readonly start: ShellStart
  /** Names never looked into when files are listed. */
  readonly skipNames?: readonly string[]
}

export const SKIPPED = ['.git', 'node_modules', '.venv', '__pycache__', '.cache']
/** The archive is held in memory, so a file above this is refused before anything is sent. */
const MAX_ARCHIVE_FILE_BYTES = 256 * 1024 * 1024

function line(script: string, args: readonly string[]): string {
  return ['sh', '-c', script, 'ocbox', ...args].map(shellQuote).join(' ')
}

/** Two archives in one: the instructions, then the files. */
export async function packRequest(
  request: Pick<RunRequest, 'changes' | 'command' | 'folder'>,
): Promise<{
  readonly first: number
  readonly payload: Buffer
}> {
  const { write, remove } = request.changes
  for (const { path, size } of write)
    if (size > MAX_ARCHIVE_FILE_BYTES)
      throw new TargetError(
        `${path} is larger than 256 MB, which this machine cannot take. Add it to .gitignore or .ocboxignore.`,
      )
  const text = (path: string, lines: readonly string[]) => ({
    path,
    content: Buffer.from(lines.map((entry) => `${entry}\n`).join('')),
  })
  const instructions = gzipSync(
    Buffer.concat([
      ...writeTar([
        { path: 'command', content: Buffer.from(request.command) },
        { path: 'folder', content: Buffer.from(request.folder) },
        text('files', [
          ...write.map(({ base, hash, path }) => `${base ?? '-'} ${hash} ./${path}`),
          ...remove.map(({ base, path }) => `${base} - ./${path}`),
        ]),
        text('folders', foldersOf(request.changes)),
        text(
          'remove',
          remove.map(({ path }) => `./${path}`),
        ),
      ]),
    ]),
  )
  // Read one after the other, so the files are asked for one at a time.
  const entries: { path: string; content: Buffer; executable: boolean }[] = []
  for (const { path, executable, read } of write)
    entries.push({ path, executable, content: await read() })
  const files =
    write.length === 0
      ? Buffer.alloc(0)
      : gzipSync(Buffer.concat([...writeTar(entries)]), { level: 1 })
  return { first: instructions.length, payload: Buffer.concat([instructions, files]) }
}

function foldersOf({ write, remove }: Changes): readonly string[] {
  const folders = new Set<string>()
  for (const { path } of [...write, ...remove])
    for (let at = path.indexOf('/'); at !== -1; at = path.indexOf('/', at + 1))
      folders.add(`./${path.slice(0, at)}`)
  return [...folders]
}

/** Splits what the machine prints into its own `<marker> word` lines and everything else. */
class Reply {
  readonly #marker: Buffer
  #held: Buffer = Buffer.alloc(0)

  constructor(marker: string) {
    this.#marker = Buffer.from(`${marker} `)
  }

  add(chunk: Buffer): void {
    this.#held = this.#held.length === 0 ? chunk : Buffer.concat([this.#held, chunk])
  }

  /** The next marker word with the text before it, or `undefined` until it has arrived. */
  next(): { readonly word: string; readonly before: Buffer } | undefined {
    const at = this.#held.indexOf(this.#marker)
    const end = at === -1 ? -1 : this.#held.indexOf(0x0a, at)
    if (end === -1) return undefined
    const word = this.#held.toString('utf8', at + this.#marker.length, end).trim()
    const before = this.#held.subarray(0, at)
    this.#held = this.#held.subarray(end + 1)
    return { word, before }
  }

  rest(): Buffer {
    const held = this.#held
    this.#held = Buffer.alloc(0)
    return held
  }
}

function lines(text: Buffer): readonly string[] {
  return text
    .toString('utf8')
    .split('\n')
    .filter((entry) => entry !== '')
}

function plain(path: string): string {
  return path.startsWith('./') ? path.slice(2) : path
}

/**
 * Any machine that can start a shell: SSH and Docker differ only in the program that does it.
 * One run is one process and one connection.
 */
export class ShellMachine implements Machine {
  readonly id: string
  readonly #options: ShellMachineOptions

  constructor(options: ShellMachineOptions) {
    this.id = options.id
    this.#options = options
  }

  async run(request: RunRequest): Promise<RunOutcome> {
    const marker = `ocbox-${randomBytes(9).toString('hex')}`
    const { first, payload } = await packRequest(request)
    const reply = new Reply(marker)
    let ready = false
    let outcome: RunOutcome | undefined
    let failed = false
    // What the machine says before it is ready explains a failure, and only then is shown.
    const early: Buffer[] = []

    const exitCode = await this.#start(
      line(RUN_SCRIPT, [
        marker,
        this.#options.folder,
        String(payload.length),
        String(first),
        request.known ? '1' : '0',
      ]),
      request.signal,
      {
        begin: (stdin) => {
          // The pipe stays open: when it closes, the machine stops the command.
          stdin.write(payload)
        },
        stdout: (chunk) => {
          if (ready) return request.stdout(chunk)
          reply.add(chunk)
          for (let part = reply.next(); part !== undefined; part = reply.next()) {
            if (part.word === 'ready') {
              ready = true
              request.applied()
              for (const said of early) request.stderr(said)
              const rest = reply.rest()
              if (rest.length > 0) request.stdout(rest)
              return
            }
            if (part.word === 'failed') failed = true
            else if (part.word === 'gone') outcome = { kind: 'gone' }
            else if (part.word === 'end')
              outcome = { kind: 'refused', paths: lines(part.before).map(plain) }
          }
        },
        stderr: (chunk) => {
          if (ready) request.stderr(chunk)
          else early.push(chunk)
        },
      },
    )
    if (ready) return { kind: 'finished', exitCode }
    if (outcome !== undefined) return outcome
    throw this.#failure(failed ? 'could not put the files in place' : 'did not answer', early)
  }

  async read(
    choose: (files: readonly MachineFile[]) => readonly string[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, Buffer>> {
    const marker = `ocbox-${randomBytes(9).toString('hex')}`
    const reply = new Reply(marker)
    const early: Buffer[] = []
    let hashes: readonly string[] = []
    let stage: 'listing' | 'archive' | 'done' = 'listing'
    let input: NodeJS.WritableStream | undefined
    const archive: Buffer[] = []
    let refusal: unknown

    const exitCode = await this.#start(
      line(READ_SCRIPT, [marker, this.#options.folder, ...(this.#options.skipNames ?? SKIPPED)]),
      signal,
      {
        begin: (stdin) => {
          input = stdin
        },
        stdout: (chunk) => {
          if (stage === 'archive') return void archive.push(chunk)
          reply.add(chunk)
          for (let part = reply.next(); part !== undefined; part = reply.next()) {
            if (part.word === 'executable') hashes = lines(part.before)
            else if (part.word === 'end') {
              const executable = new Set(lines(part.before))
              try {
                const wanted = choose(
                  hashes
                    // `sha256sum` marks a name it had to escape; no project file has one.
                    .filter((entry) => /^[0-9a-f]{64} [ *]\.\//u.test(entry))
                    .map((entry) => ({
                      path: entry.slice(68),
                      hash: entry.slice(0, 64),
                      executable: executable.has(entry.slice(66)),
                    })),
                )
                input?.write(`${wanted.map((path) => `./${path}\n`).join('')}.\n`)
              } catch (error) {
                refusal = error
                input?.write('.\n')
              }
            } else if (part.word === 'archive') {
              stage = 'archive'
              const rest = reply.rest()
              if (rest.length > 0) archive.push(rest)
              return
            } else if (part.word === 'failed') return
          }
        },
        stderr: (chunk) => void early.push(chunk),
      },
    )
    if (refusal !== undefined) throw refusal
    if (exitCode !== 0) throw this.#failure('could not send its files', early)
    const packed = Buffer.concat(archive)
    if (packed.length === 0) return new Map()
    return new Map([...readTar(gunzipSync(packed))].map(([path, data]) => [plain(path), data]))
  }

  async connect(command: string | undefined, { terminal }: ConnectOptions): Promise<Program> {
    return this.#options.start(
      line(CONNECT_SCRIPT, [this.#options.folder, command ?? '']),
      terminal,
    )
  }

  async close(): Promise<void> {}

  #failure(what: string, said: readonly Buffer[]): TargetError {
    const detail = Buffer.concat(said).toString('utf8').trim()
    return new TargetError(`${this.#options.label} ${what}${detail === '' ? '.' : `:\n${detail}`}`)
  }

  #start(
    shellLine: string,
    signal: AbortSignal,
    on: {
      begin(stdin: NodeJS.WritableStream): void
      stdout(chunk: Buffer): void
      stderr(chunk: Buffer): void
    },
  ): Promise<number> {
    signal.throwIfAborted()
    const { program, args, environment, detached = false } = this.#options.start(shellLine, false)
    return new Promise((resolve, reject) => {
      const child = spawn(program, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached,
        ...(environment === undefined ? {} : { env: environment }),
      })
      const stop = (): void => {
        child.stdin.end()
        // The machine gets a moment to stop the command before the connection goes.
        setTimeout(() => child.kill(), 2_000).unref()
      }
      signal.addEventListener('abort', stop, { once: true })
      child.stdin.on('error', () => {})
      child.stdout.on('data', on.stdout)
      child.stderr.on('data', on.stderr)
      child.once('error', (error: NodeJS.ErrnoException) => {
        signal.removeEventListener('abort', stop)
        reject(
          error.code === 'ENOENT'
            ? new TargetError(`\`${program}\` was not found on this computer.`)
            : error,
        )
      })
      child.once('close', (code) => {
        signal.removeEventListener('abort', stop)
        if (signal.aborted) reject(signal.reason)
        else resolve(code ?? 255)
      })
      on.begin(child.stdin)
    })
  }
}
