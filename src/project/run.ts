import type { Machine } from '../targets/contract.js'
import { changesToSend } from './changes.js'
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
    const scan = await scanProject(root, record.files)
    if (first) options.skipped?.(scan.skipped)
    const changes = changesToSend(scan, record.files, options.replace)
    const outcome = await machine.run({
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
        if (updated.size > 0 || removed.length > 0) record.save(updated, removed)
        options.sent?.({ written: changes.write.length, removed: removed.length, first })
      },
    })
    if (outcome.kind !== 'gone') return outcome
    // The folder was deleted there, so everything goes again, once.
    if (first) throw new Error('The machine lost the project while it was being sent')
    record.forget()
  }
}

/** Entries to save: files sent now, and files whose time changed while their bytes did not. */
function newerThan(
  sent: SentFiles['files'],
  files: ReadonlyMap<string, LocalFile>,
): Map<string, LocalFile> {
  return new Map([...files].filter(([path, file]) => sent.get(path) !== file))
}
