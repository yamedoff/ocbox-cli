import { type Changes, type Machine, type RunOutcome, UnclearError } from '../targets/contract.js'
import { changesInDoubt } from './changes.js'
import { type LocalFile, type Scan, scanProject } from './scan.js'
import { SentFiles } from './sent.js'

export interface RunOptions {
  readonly root: string
  readonly machine: Machine
  /** Folder of this computer's memory of the project. */
  readonly state: string
  readonly command: string
  readonly folder: string
  /** Replace files that also changed on the machine. */
  readonly replace: boolean
  readonly signal: AbortSignal
  stdout(chunk: Uint8Array): void
  stderr(chunk: Uint8Array): void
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
  for (;;) {
    const first = record.files.size === 0
    const { unclear } = record
    const known = new Map(record.files)
    for (const push of unclear) for (const path of push.keys()) known.delete(path)
    const scan = await scanProject(root, known)
    if (first) options.skipped?.(scan.skipped)
    let outcome: RunOutcome | undefined
    for (const changes of changesInDoubt(scan, record.files, unclear, options.replace)) {
      const next = await send(changes, scan, first)
      // Of several guesses the one with the fewest conflicts names what was really edited there.
      if (outcome?.kind !== 'refused' || next.kind !== 'refused') outcome = next
      else if (next.paths.length < outcome.paths.length) outcome = next
      if (next.kind !== 'refused') break
    }
    if (outcome === undefined) throw new Error('Nothing was tried')
    if (outcome.kind !== 'gone') return outcome
    // The folder was deleted there, so everything goes again, once.
    if (first) throw new Error('The machine lost the project while it was being sent')
    record.forget()
  }

  async function send(changes: Changes, scan: Scan, first: boolean): Promise<RunOutcome> {
    const run = machine.run({
      changes,
      command: options.command,
      folder: options.folder,
      known: !first,
      signal: options.signal,
      stdout: options.stdout,
      stderr: options.stderr,
      applied: () => {
        const removed = changes.remove.map(({ path }) => path)
        const updated = newerThan(record.files, scan.files)
        if (updated.size > 0 || removed.length > 0 || record.unclear.length > 0)
          record.save(updated, removed, true)
        options.sent?.({ written: changes.write.length, removed: removed.length, first })
      },
    })
    return run.catch((error: unknown) => {
      if (error instanceof UnclearError)
        record.doubt(
          new Map([
            ...changes.write.map(({ path, hash }): [string, string] => [path, hash]),
            ...changes.remove.map(({ path }): [string, null] => [path, null]),
          ]),
        )
      throw error
    })
  }
}

/** Entries to save: files sent now, and files whose time changed while their bytes did not. */
function newerThan(
  sent: SentFiles['files'],
  files: ReadonlyMap<string, LocalFile>,
): Map<string, LocalFile> {
  return new Map([...files].filter(([path, file]) => sent.get(path) !== file))
}
