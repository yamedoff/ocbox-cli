/**
 * Waits until everything already written to the stream has reached its
 * consumer. With bytes still queued, a zero-length write goes behind them and
 * its callback fires once libuv has handed them all to the OS; on a pipe that
 * means the bytes are in the kernel buffer and a process exit cannot lose
 * them. A stream that reports nothing queued (a TTY or file, where writes are
 * synchronous) has nothing to wait for and resolves immediately.
 */
export interface FlushableStream {
  readonly writableLength?: number
  write(chunk: string, callback: (error?: Error | null) => void): unknown
}

export async function flushStream(stream: FlushableStream): Promise<void> {
  if ((stream.writableLength ?? 0) === 0) return
  await new Promise<void>((resolve, reject) => {
    stream.write('', (error) => (error ? reject(error) : resolve()))
  })
}

/**
 * Flushes without surfacing a failure. `ocbox update` calls this just before
 * handing back a deferred signal: a reader that already hung up loses the
 * line either way, and the run's result must not turn into a flush error.
 */
export async function flushStdoutBestEffort(): Promise<void> {
  try {
    await flushStdout()
  } catch {
    /* Nothing left to deliver to; the signal still has to be handed back. */
  }
}

/** Flushes `process.stdout`, the stream a deferred signal would otherwise cut off. */
export async function flushStdout(): Promise<void> {
  await flushStream(process.stdout)
}
