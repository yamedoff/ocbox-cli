import type { Changes, FileRemoval, FileWrite } from '../targets/contract.js'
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
