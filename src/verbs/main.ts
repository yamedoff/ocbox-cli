import { constants } from 'node:os'
import { AccountError } from '../account/sign-in.js'
import { ProjectError } from '../project/scan.js'
import { TargetError } from '../targets/contract.js'
import type { VerbName } from './names.js'
import { UsageError } from './options.js'
import { NOT_RUN, note, run } from './run.js'

type Verb = (args: readonly string[], signal: AbortSignal) => Promise<number>

const VERBS: Readonly<Record<VerbName, Verb>> = { run }

/** Runs one verb and returns the exit code. Ctrl+C stops the command on the machine too. */
export async function runVerb(name: VerbName, args: readonly string[]): Promise<number> {
  const stop = new AbortController()
  let received: 'SIGINT' | 'SIGTERM' | undefined
  const onSignal = (signal: 'SIGINT' | 'SIGTERM'): void => {
    // The second one does not wait.
    if (received !== undefined) process.exit(128 + constants.signals[signal])
    received = signal
    stop.abort()
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  try {
    return await VERBS[name](args, stop.signal)
  } catch (error) {
    if (received !== undefined) return 128 + constants.signals[received]
    const known =
      error instanceof UsageError ||
      error instanceof TargetError ||
      error instanceof ProjectError ||
      error instanceof AccountError
    note(
      known
        ? error.message
        : error instanceof Error
          ? (error.stack ?? error.message)
          : String(error),
    )
    return error instanceof UsageError ? 2 : NOT_RUN
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}
