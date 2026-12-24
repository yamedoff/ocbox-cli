import { chosenMachine } from '../project/chosen.js'
import { projectRoot } from '../project/scan.js'
import { projectStateFolder } from '../project/sent.js'
import type { Machine } from '../targets/contract.js'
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

export function note(message: string): void {
  process.stderr.write(`ocbox: ${message}\n`)
}

export function count(files: number): string {
  return files === 1 ? '1 file' : `${files} files`
}
