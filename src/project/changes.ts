import type { Changes, FileRemoval, FileWrite, Hash } from '../targets/contract.js'
import type { Scan, SentFile } from './scan.js'

/** What the machine needs to match this computer. `replace` skips the check on what it holds. */
export function changesToSend(
  scan: Scan,
  sent: ReadonlyMap<string, SentFile>,
  replace = false,
): Changes {
  const write: FileWrite[] = []
  const remove: FileRemoval[] = []
  for (const [path, file] of scan.files) {
    const before = sent.get(path)
    if (before?.hash === file.hash && before.executable === file.executable) continue
    // The scan reads every file it does not recognise, so a changed one always has its bytes.
    if (file.content === undefined) throw new Error(`No content was read for ${path}`)
    write.push({
      path,
      content: file.content,
      hash: file.hash,
      executable: file.executable,
      base: replace ? 'any' : (before?.hash ?? null),
    })
  }
  for (const [path, before] of sent)
    if (!scan.files.has(path)) remove.push({ path, base: replace ? 'any' : before.hash })
  return { write, remove }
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
): readonly Changes[] {
  const doubted = new Set(doubts.flatMap((left) => [...left.keys()]))
  const certain = new Map([...sent].filter(([path]) => !doubted.has(path)))
  const { write, remove } = changesToSend(scan, certain, replace)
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
      },
    ]
  })
  return replace ? guesses.slice(0, 1) : guesses
}
