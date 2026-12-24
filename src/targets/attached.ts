import { spawn } from 'node:child_process'
import { constants } from 'node:os'
import { type Program, TargetError } from './contract.js'

/** Runs a program on this terminal and returns its exit code. */
export function runAttached(
  { program, args, environment }: Program,
  signal: AbortSignal,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      stdio: 'inherit',
      ...(environment === undefined ? {} : { env: environment }),
    })
    const stop = (): void => void child.kill()
    signal.addEventListener('abort', stop, { once: true })
    child.once('error', (error: NodeJS.ErrnoException) =>
      reject(
        error.code === 'ENOENT'
          ? new TargetError(`\`${program}\` was not found on this computer.`)
          : error,
      ),
    )
    child.once('close', (code, by) => {
      signal.removeEventListener('abort', stop)
      resolve(code ?? 128 + (by === null ? 0 : constants.signals[by]))
    })
  })
}

/** Whether a person is at both ends of this process. */
export function hasTerminal(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true
}
