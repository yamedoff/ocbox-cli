import { chosenMachine } from '../project/chosen.js'
import { projectRoot } from '../project/scan.js'
import { projectStateFolder } from '../project/sent.js'
import { type Machine, TargetError } from '../targets/contract.js'
import { openTarget, TARGET_HELP } from '../targets/open.js'
import { UsageError } from './options.js'

export interface Project {
  readonly root: string
  /** Where this computer remembers what it knows about the project. */
  readonly state: string
}

export function currentProject(): Project {
  const root = projectRoot(process.cwd())
  return { root, state: projectStateFolder(root) }
}

export interface Place {
  readonly name: string
  readonly machine: Machine
}

/** The machine to use: `--on`, else `OCBOX_ON`, else the project's own from `ocbox use`. */
export async function openPlace(project: Project, on: string | undefined): Promise<Place> {
  const name = on ?? (process.env['OCBOX_ON'] || chosenMachine(project.state))
  if (name === undefined) throw new UsageError(TARGET_HELP)
  return { name, machine: await openTarget(name, { ...project, environment: process.env }) }
}

export function connector(machine: Machine): NonNullable<Machine['connect']> {
  if (machine.connect === undefined)
    throw new TargetError('This kind of machine cannot be connected to, only run on.')
  return machine.connect.bind(machine)
}

/** The command did not run; the same number Docker uses. */
export const NOT_RUN = 125

/** Says which files are not as they were sent. */
export function refused(paths: readonly string[]): number {
  note(
    [
      'the command did not run. The machine has other versions of these files than ocbox last sent:',
      ...paths.map((path) => `  ${path}`),
      'Nothing was replaced. If you did not change them there, `ocbox run --force …` sends yours.',
      "To see the machine's version first, use `ocbox ssh`. `ocbox pull --force` would replace yours.",
    ].join('\n'),
  )
  return NOT_RUN
}

export function note(message: string): void {
  process.stderr.write(`ocbox: ${message}\n`)
}

export function count(files: number): string {
  return files === 1 ? '1 file' : `${files} files`
}
