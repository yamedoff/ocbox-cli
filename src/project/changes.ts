import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { Changes, FileRemoval, FileWrite, Hash, WholeProject } from '../targets/contract.js'
import {
  cutPieces,
  type PiecesCutEvent,
  type PiecesListFile,
  type PiecesPiece,
} from '../targets/pieces.js'
import type { Scan, SentFile } from './scan.js'
import { versionsSent } from './sent.js'

type Known = Parameters<typeof versionsSent>[0]

/** The whole project, built on first use so an ordinary edit reads nothing extra. */
function wholeProject(root: string, scan: Scan, known: Known, replace: boolean): WholeProject {
  return {
    get files() {
      return [...scan.files].map(([path, file]) => ({
        path,
        size: file.size,
        hash: file.hash,
        executable: file.executable,
        // Opening a file again is the slow part, so what the scan kept is not read twice.
        open: () =>
          file.content === undefined
            ? createReadStream(join(root, path))
            : Readable.from([file.content]),
      }))
    },
    get keep() {
      return scan.skipped.map(({ path }) => path).toSorted()
    },
    sentBefore: (path, hash) =>
      replace || hash === null || versionsSent(known, path).some((version) => version === hash),
    /**
     * Cuts the project in pieces, rebuilding unchanged pieces from the read record when there is
     * one; a finished cut saves the record, and a mismatch drops it and cuts in full once.
     */
    cut(options): AsyncIterable<PiecesCutEvent> {
      const records = scan.records
      const rows = scan.rows ?? new Map()
      const sources = [...scan.files].map(([path, file]) => ({
        path,
        size: file.size,
        mode: file.executable ? 493 : 420,
        sha256: file.hash,
        ...(file.fromRecord === true ? { fromRecord: true } : {}),
        open: () =>
          file.content === undefined
            ? createReadStream(join(root, path))
            : Readable.from([file.content]),
      }))
      const recall = records?.recall()
      return cutPieces(sources, {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.only === undefined ? {} : { only: options.only }),
        ...(recall === undefined ? {} : { recall }),
        ...(records === undefined
          ? {}
          : {
              onCut: (entries: readonly PiecesListFile[], pieces: readonly PiecesPiece[]) =>
                records.rememberCut(rows, entries, pieces),
            }),
      })
    },
  }
}

/**
 * What the machine needs to match this computer. `replace` skips the check on what it holds.
 * `root` and `known` fill `whole` lazily; without them there is no whole project to send.
 */
export function changesToSend(
  scan: Scan,
  sent: ReadonlyMap<string, SentFile>,
  replace = false,
  root?: string,
  known: Known = { files: sent, unclear: [] },
): Changes {
  const write: FileWrite[] = []
  const remove: FileRemoval[] = []
  for (const [path, file] of scan.files) {
    const before = sent.get(path)
    if (before?.hash === file.hash && before.executable === file.executable) continue
    write.push({
      path,
      size: file.size,
      read: () => scan.read(path),
      hash: file.hash,
      executable: file.executable,
      base: replace ? 'any' : (before?.hash ?? null),
    })
  }
  for (const [path, before] of sent)
    if (!scan.files.has(path)) remove.push({ path, base: replace ? 'any' : before.hash })
  return {
    write,
    remove,
    ...(root === undefined ? {} : { whole: wholeProject(root, scan, known, replace) }),
  }
}

/**
 * The changes to try, one after the other, when some pushes had no answer; `doubts` is what each of
 * them left. The machine holds what was last sent for certain or what one of those pushes left, all
 * of it, so each guess names its versions as the ones to replace: a wrong guess is refused and
 * changes nothing. `scan` has read every path in doubt. All of them go again, because the machine
 * may have none of them, and whichever guess is taken, it then holds the same.
 */
export function changesInDoubt(
  scan: Scan,
  sent: ReadonlyMap<string, SentFile>,
  doubts: readonly ReadonlyMap<string, Hash | null>[],
  replace = false,
  root?: string,
  known: Known = { files: sent, unclear: doubts.map((left, at) => ({ id: String(at), left })) },
): readonly Changes[] {
  const doubted = new Set(doubts.flatMap((left) => [...left.keys()]))
  const certain = new Map([...sent].filter(([path]) => !doubted.has(path)))
  const { write, remove } = changesToSend(scan, certain, replace)
  const whole = root === undefined ? undefined : wholeProject(root, scan, known, replace)
  const tried = new Set<string>()
  const guesses = [new Map<string, Hash | null>(), ...doubts].flatMap((left): Changes[] => {
    const held = (path: string) => left.get(path) ?? (left.has(path) ? null : sent.get(path)?.hash)
    const guess = JSON.stringify([...doubted].map((path) => held(path) ?? null))
    if (tried.has(guess)) return []
    tried.add(guess)
    const gone = [...doubted].flatMap((path): FileRemoval[] => {
      if (scan.files.has(path)) return []
      // A file that is not there is no conflict, so any version it may have had can be named.
      const base =
        held(path) ?? sent.get(path)?.hash ?? doubts.map((other) => other.get(path)).find(Boolean)
      return base ? [{ path, base: replace ? 'any' : base }] : []
    })
    return [
      {
        write: write.map((file) =>
          replace || !doubted.has(file.path) ? file : { ...file, base: held(file.path) ?? null },
        ),
        remove: [...remove, ...gone],
        ...(whole === undefined ? {} : { whole }),
      },
    ]
  })
  return replace ? guesses.slice(0, 1) : guesses
}
