import type { Changes, Hash, Machine, RunOutcome } from '../targets/contract.js'
import { changesInDoubt } from './changes.js'
import { FileRecords } from './record.js'
import { type Scan, scanProject } from './scan.js'
import { SentFiles, type Unclear } from './sent.js'

export interface RunOptions {
  readonly root: string
  readonly machine: Machine
  /** Folder of this computer's memory of the project. */
  readonly state: string
  readonly command: string
  readonly folder: string
  /** Longest time the command may take, in seconds. Only a box honors it. */
  readonly timeoutSeconds?: number
  /** Replace files that also changed on the machine. */
  readonly replace: boolean
  readonly signal: AbortSignal
  stdout(chunk: Uint8Array): void
  stderr(chunk: Uint8Array): void
  /** A line to show while the files are sent, or `undefined` when it is over. */
  progress?(text: string | undefined): void
  /** Called when the files are in place. */
  sent?(count: {
    readonly written: number
    readonly removed: number
    readonly first: boolean
  }): void
  skipped?(files: Scan['skipped']): void
}

export type RunResult =
  | { readonly kind: 'finished'; readonly exitCode: number }
  | { readonly kind: 'refused'; readonly paths: readonly string[] }

/** One edit-and-test step: send what changed, run, return the output and the exit code. */
export async function runOnMachine(options: RunOptions): Promise<RunResult> {
  const { root, machine } = options
  const record = new SentFiles(options.state, root, machine.id)
  const records = new FileRecords(options.state, root)
  for (;;) {
    const { files, unclear } = record
    const first = files.size === 0
    const doubts = unclear.map(({ left }) => left)
    const doubted = doubts.flatMap((left) => [...left.keys()])
    const known = new Map(files)
    for (const path of doubted) known.delete(path)
    const scan = await scanProject(root, known, { records })
    if (first) options.skipped?.(scan.skipped)
    const guesses = changesInDoubt(scan, files, doubts, options.replace, root, record)
    // Every guess leaves the same, so they are one push: what is written, and no file at the rest.
    const left = new Map<string, Hash | null>()
    for (const path of doubted) if (!scan.files.has(path)) left.set(path, null)
    for (const { write, remove } of guesses.slice(0, 1)) {
      for (const { path } of remove) left.set(path, null)
      for (const { path, hash } of write) left.set(path, hash)
    }
    const push = left.size === 0 ? undefined : record.doubt(left)
    let outcome: RunOutcome | undefined
    for (const changes of guesses) {
      const next = await send(changes, scan, first, push)
      // Of several guesses the one with the fewest conflicts names what was really edited there.
      if (outcome?.kind !== 'refused' || next.kind !== 'refused') outcome = next
      else if (next.paths.length < outcome.paths.length) outcome = next
      if (next.kind !== 'refused') break
    }
    if (outcome === undefined) throw new Error('Nothing was tried')
    if (outcome.kind === 'refused' && push !== undefined) record.withdraw(push)
    if (outcome.kind !== 'gone') return outcome
    // The folder was deleted there, so everything goes again, once.
    if (first) throw new Error('The machine lost the project while it was being sent')
    record.forget()
  }

  function send(
    changes: Changes,
    scan: Scan,
    first: boolean,
    push: Unclear | undefined,
  ): Promise<RunOutcome> {
    return machine.run({
      changes,
      command: options.command,
      folder: options.folder,
      known: !first,
      signal: options.signal,
      stdout: options.stdout,
      stderr: options.stderr,
      ...(options.timeoutSeconds === undefined ? {} : { timeoutSeconds: options.timeoutSeconds }),
      ...(options.progress === undefined ? {} : { progress: options.progress }),
      applied: () => {
        const newTime = [...scan.files].some(([path, file]) => {
          const old = record.files.get(path)
          return (
            old?.modified !== file.modified ||
            old.size !== file.size ||
            old.hash !== file.hash ||
            old.executable !== file.executable
          )
        })
        if (push !== undefined || newTime) record.answered(push, scan.files)
        if (scan.rows !== undefined) records.rememberScan(scan.rows, scan.files.keys())
        const { write, remove } = changes
        options.sent?.({ written: write.length, removed: remove.length, first })
      },
    })
  }
}
