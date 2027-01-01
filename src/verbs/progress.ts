/** How long a push may take before a line about it is shown. */
const DELAY_MS = 2_000

/**
 * Draws a push's progress as one line rewritten in place on stderr, and clears it at the end.
 * Nothing is shown for a push that takes under two seconds, nor when stderr is not a terminal.
 */
export function progressLine(
  stderr: NodeJS.WriteStream = process.stderr,
): (text: string | undefined) => void {
  const terminal = stderr.isTTY === true
  let timer: NodeJS.Timeout | undefined
  let latest: string | undefined
  let shown = false
  const draw = (): void => {
    if (latest === undefined) return
    shown = true
    stderr.write(`\r${latest}\x1b[K`)
  }
  return (text) => {
    if (text === undefined) {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      latest = undefined
      if (shown) stderr.write('\r\x1b[K')
      shown = false
      return
    }
    latest = text
    if (!terminal) return
    if (shown) {
      draw()
    } else if (timer === undefined) {
      timer = setTimeout(() => {
        timer = undefined
        draw()
      }, DELAY_MS)
      timer.unref()
    }
  }
}
