import { relative, sep } from 'node:path'
import { shellJoinArgv } from '../platform/shell-quote.js'
import { runOnMachine } from '../project/run.js'
import { parseOptions, UsageError } from './options.js'
import { count, currentProject, note, openPlace, refused } from './project.js'
import { progressLine } from './progress.js'

export const HELP = `Send your edits to a machine and run a command there

Usage: ocbox run [--on <machine>] [--force] [--] <command>

  --on <machine>   where to run, for example ssh:me@example.com
  --force          replace files that also changed on the machine

Only what changed since the last run is sent. Files your .gitignore names, node_modules, and
secrets such as .env files and keys stay on this computer.

One argument is taken as a shell line, more are taken as a program and its arguments:
  ocbox run npm test
  ocbox run "npm run build && npm test"

The exit code is the command's. 125 means ocbox failed: the command did not run, or the connection
was lost and it may still be running. The message says which.
`

export async function run(args: readonly string[], signal: AbortSignal): Promise<number> {
  const { values, switches, rest } = parseOptions(args, { values: ['on'], switches: ['force'] })
  if (rest.length === 0) throw new UsageError('Say what to run, for example `ocbox run npm test`')
  const project = currentProject()
  const { name, machine } = await openPlace(project, values['on'])
  try {
    const result = await runOnMachine({
      ...project,
      machine,
      command: rest.length === 1 ? (rest[0] ?? '') : shellJoinArgv(rest),
      folder: relative(project.root, process.cwd()).split(sep).join('/'),
      replace: switches.has('force'),
      signal,
      stdout: (chunk) => void process.stdout.write(chunk),
      stderr: (chunk) => void process.stderr.write(chunk),
      progress: progressLine(),
      sent: ({ written, first }) => {
        if (first) note(`sent ${count(written)} to ${name}`)
      },
      skipped: (files) => {
        for (const { path, reason } of files) note(`left out ${path}: ${reason}`)
      },
    })
    return result.kind === 'finished' ? result.exitCode : refused(result.paths)
  } finally {
    await machine.close()
  }
}
