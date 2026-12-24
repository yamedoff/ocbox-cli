import { relative, sep } from 'node:path'
import { shellJoinArgv } from '../platform/shell-quote.js'
import { runOnMachine } from '../project/run.js'
import { projectRoot } from '../project/scan.js'
import { projectStateFolder } from '../project/sent.js'
import { openTarget, TARGET_HELP } from '../targets/open.js'
import { parseOptions, UsageError } from './options.js'

export const RUN_HELP = `Send your edits to a machine and run a command there

Usage: ocbox run [--on <machine>] [--force] [--] <command>

  --on <machine>   where to run, for example ssh:me@example.com
  --force          replace files that also changed on the machine

Only what changed since the last run is sent. Files your .gitignore names, node_modules, and
secrets such as .env files and keys stay on this computer.

One argument is taken as a shell line, more are taken as a program and its arguments:
  ocbox run npm test
  ocbox run "npm run build && npm test"

The exit code is the command's. 125 means the command did not run.
`

/** The command did not run; the same number Docker uses. */
export const NOT_RUN = 125

export async function run(args: readonly string[], signal: AbortSignal): Promise<number> {
  const { values, switches, rest } = parseOptions(args, {
    values: ['on'],
    switches: ['force', 'help', 'h'],
  })
  if (switches.has('help') || switches.has('h')) {
    process.stdout.write(RUN_HELP)
    return 0
  }
  if (rest.length === 0) throw new UsageError('Say what to run, for example `ocbox run npm test`')
  const on = values['on'] ?? process.env['OCBOX_ON']
  if (on === undefined || on === '') throw new UsageError(TARGET_HELP)

  const root = projectRoot(process.cwd())
  const machine = await openTarget(on, { root, environment: process.env })
  try {
    const result = await runOnMachine({
      root,
      machine,
      state: projectStateFolder(root),
      command: rest.length === 1 ? (rest[0] ?? '') : shellJoinArgv(rest),
      folder: relative(root, process.cwd()).split(sep).join('/'),
      replace: switches.has('force'),
      signal,
      stdout: (chunk) => void process.stdout.write(chunk),
      stderr: (chunk) => void process.stderr.write(chunk),
      sent: ({ written, first }) => {
        if (first) note(`sent ${written} ${written === 1 ? 'file' : 'files'} to ${on}`)
      },
      skipped: (files) => {
        for (const { path, reason } of files) note(`left out ${path}: ${reason}`)
      },
    })
    if (result.kind === 'finished') return result.exitCode
    note(
      [
        'the command did not run. These files also changed on the machine since they were sent:',
        ...result.paths.map((path) => `  ${path}`),
        'Nothing was replaced. Use --force to replace them with yours.',
      ].join('\n'),
    )
    return NOT_RUN
  } finally {
    await machine.close()
  }
}

export function note(message: string): void {
  process.stderr.write(`ocbox: ${message}\n`)
}
