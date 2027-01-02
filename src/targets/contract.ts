import type { PiecesCutEvent } from './pieces.js'

/**
 * What a place to run code must do. SSH machines, Docker containers and
 * OpenCloudBox boxes are implementations of it; `docs/targets.md` shows how to add one.
 *
 * The core finds what changed in the project, a target carries it. A target never reads the
 * project folder and never decides what to send.
 */

/** Lowercase hex SHA-256 of a file's bytes. */
export type Hash = string

export interface FileWrite {
  /** Relative to the project, with forward slashes. */
  readonly path: string
  /** The file's size; a target may weigh it without reading the bytes. */
  readonly size: number
  /** The file's bytes. Fails with a TargetError when the file is not the one with `hash` any more. */
  read(): Promise<Buffer>
  readonly hash: Hash
  readonly executable: boolean
  /**
   * The version this replaces: its hash, `null` when the machine should not have the file yet,
   * or `'any'` to replace whatever is there.
   */
  readonly base: Hash | null | 'any'
}

export interface FileRemoval {
  readonly path: string
  readonly base: Hash | 'any'
}

export interface WholeProject {
  readonly files: readonly {
    readonly path: string
    readonly size: number
    readonly hash: Hash
    readonly executable: boolean
    open(): NodeJS.ReadableStream
  }[]
  /** Paths left out here; the machine leaves them as they are. */
  readonly keep: readonly string[]
  /** Whether the machine may hold `hash` of `path` from a push of this computer. */
  sentBefore(path: string, hash: Hash | null): boolean
  /**
   * Cuts the project, rebuilding unchanged pieces from the read record when there is one. With
   * `only`, just the pieces named are read and cut again and given with their bytes. Absent:
   * the files are read and cut in full.
   */
  cut?(options: {
    readonly signal?: AbortSignal
    readonly only?: ReadonlySet<string>
  }): AsyncIterable<PiecesCutEvent>
}

export interface Changes {
  readonly write: readonly FileWrite[]
  readonly remove: readonly FileRemoval[]
  /** The whole project, for a machine that takes it at once instead of the changes. */
  readonly whole?: WholeProject
}

export interface RunRequest {
  readonly changes: Changes
  /** One shell line. */
  readonly command: string
  /** Folder inside the project to run in; `''` is the project itself. */
  readonly folder: string
  /** Longest time the command may take, in seconds. Only a box honors it. */
  readonly timeoutSeconds?: number
  /** True when earlier runs already put this project on the machine. */
  readonly known: boolean
  readonly signal: AbortSignal
  /** Called once, when the files are in place and before the command's first output. */
  applied(): void
  stdout(chunk: Uint8Array): void
  stderr(chunk: Uint8Array): void
  /**
   * What is happening while the files are sent, as a line for a person watching, or `undefined`
   * when it is over. Shown only on a terminal, and only after it has taken a while.
   */
  progress?(text: string | undefined): void
}

/** What a box prints when its time limit ended the command. */
export const TIMEOUT_NOTE =
  'the command was ended because it took too long; give it more time with --timeout-seconds'

/** A time limit only works where a box runs the command itself. */
export const TIMEOUT_BOX_ONLY = '--timeout-seconds works only on an OpenCloudBox box.'

export type RunOutcome =
  | { readonly kind: 'finished'; readonly exitCode: number }
  /** A file holds something else than its `base`. Nothing was written and nothing ran. */
  | { readonly kind: 'refused'; readonly paths: readonly string[] }
  /** The machine no longer has the project (`known` was true). Nothing was written or ran. */
  | { readonly kind: 'gone' }

export interface MachineFile {
  readonly path: string
  readonly hash: Hash
  readonly executable: boolean
}

export interface Machine {
  /** Stable name of this machine and folder. What was sent is remembered under it. */
  readonly id: string
  /** Puts the changes in place and runs the command, in one trip where the target can. */
  run(request: RunRequest): Promise<RunOutcome>
  /** Lists the project's files on the machine, lets the core choose, returns the chosen ones. */
  read(
    choose: (files: readonly MachineFile[]) => readonly string[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, Buffer>>
  /**
   * Optional: how to start a shell line in the project's folder there, on whatever input and
   * output it is given. Without a line it is a login shell. `ocbox ssh`, `claude` and `codex`
   * need it.
   */
  readonly connect?: (command: string | undefined, how: ConnectOptions) => Promise<Program>
  close(): Promise<void>
}

export interface ConnectOptions {
  /** A person is typing: ask the machine for a terminal. */
  readonly terminal: boolean
  readonly signal: AbortSignal
}

/** A program on this computer. It is started as it is, without a shell. */
export interface Program {
  readonly program: string
  readonly args: readonly string[]
  readonly environment?: NodeJS.ProcessEnv
}

export interface OpenContext {
  /** Absolute path of the project on this computer. */
  readonly root: string
  readonly environment: Readonly<Record<string, string | undefined>>
}

/** Opens the machine an address names. It should not wait for the network. */
export type OpenTarget = (address: string, context: OpenContext) => Promise<Machine>

/** A failure the user can act on. The message is printed as it is. */
export class TargetError extends Error {
  override readonly name = 'TargetError'
}
