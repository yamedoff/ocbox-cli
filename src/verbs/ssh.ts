import { shellJoinArgv } from '../platform/shell-quote.js'
import { hasTerminal, runAttached } from '../targets/attached.js'
import { parseOptions } from './options.js'
import { connector, currentProject, openPlace } from './project.js'

export const HELP = `Open a shell on the machine, in the project's folder there

Usage: ocbox ssh [--on <machine>] [<command>]

With a command it runs that instead. No files are sent; \`ocbox run\` does that.
`

export async function ssh(args: readonly string[], signal: AbortSignal): Promise<number> {
  const { values, rest } = parseOptions(args, { values: ['on'] })
  const { machine } = await openPlace(currentProject(), values['on'])
  try {
    const command = rest.length > 1 ? shellJoinArgv(rest) : rest[0]
    return await runAttached(
      await connector(machine)(command, { terminal: hasTerminal(), signal }),
      signal,
    )
  } finally {
    await machine.close()
  }
}
