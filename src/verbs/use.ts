import { chooseMachine, chosenMachine } from '../project/chosen.js'
import { openTarget } from '../targets/open.js'
import { parseOptions, UsageError } from './options.js'
import { currentProject } from './project.js'

export const HELP = `Choose the machine this project runs on

Usage: ocbox use [<machine>]

  ocbox use ssh:me@example.com
  ocbox use docker:my-app
  ocbox use box:ses_1234

Without a machine it prints the current one. The choice is kept on this computer, not in the
project.
`

export async function use(args: readonly string[]): Promise<number> {
  const [name, ...more] = parseOptions(args, {}).rest
  if (more.length > 0) throw new UsageError('Name one machine')
  const { root, state } = currentProject()
  if (name === undefined) {
    process.stdout.write(`${chosenMachine(state) ?? 'none'}\n`)
    return 0
  }
  // Opening does not reach the machine; it only refuses an address that cannot be right.
  await (await openTarget(name, { root, environment: process.env })).close()
  chooseMachine(state, name)
  return 0
}
