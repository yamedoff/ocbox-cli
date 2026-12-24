import { pullFromMachine } from '../project/pull.js'
import { parseOptions, UsageError } from './options.js'
import { count, currentProject, note, openPlace } from './project.js'

export const HELP = `Bring files that changed on the machine back to this computer

Usage: ocbox pull [--on <machine>] [--force]

  --on <machine>   the machine to read from
  --force          take the machine's version of files that changed on both sides

Files your .gitignore names, node_modules and secrets are never brought back.
`

export async function pull(args: readonly string[], signal: AbortSignal): Promise<number> {
  const { values, switches, rest } = parseOptions(args, { values: ['on'], switches: ['force'] })
  if (rest.length > 0) throw new UsageError('ocbox pull takes no file names')
  const project = currentProject()
  const { machine } = await openPlace(project, values['on'])
  try {
    const replace = switches.has('force')
    const { written, removed, conflicts, skipped } = await pullFromMachine({
      ...project,
      machine,
      replace,
      signal,
    })
    for (const path of skipped) note(`left out ${path}: this computer cannot hold it there`)
    if (conflicts.length > 0) {
      note(
        [
          'nothing was brought back. These files changed here and on the machine:',
          ...conflicts.map((path) => `  ${path}`),
          'Use --force to take the version from the machine.',
        ].join('\n'),
      )
      return 1
    }
    for (const path of written) process.stdout.write(`${path}\n`)
    for (const path of removed) process.stdout.write(`${path} (deleted)\n`)
    note(
      written.length + removed.length === 0
        ? 'nothing changed there'
        : `brought back ${count(written.length + removed.length)}`,
    )
    return 0
  } finally {
    await machine.close()
  }
}
