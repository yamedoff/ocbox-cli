import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The machine `ocbox use` chose for a project. It is kept outside the project on purpose: a
 * file in a repository must not decide where your code is sent.
 */
export function chosenMachine(state: string): string | undefined {
  try {
    return readFileSync(join(state, 'machine'), 'utf8').trim() || undefined
  } catch {
    return undefined
  }
}

export function chooseMachine(state: string, machine: string | undefined): void {
  const path = join(state, 'machine')
  if (machine === undefined) rmSync(path, { force: true })
  else {
    mkdirSync(state, { recursive: true, mode: 0o700 })
    writeFileSync(path, `${machine}\n`, { mode: 0o600 })
  }
}
