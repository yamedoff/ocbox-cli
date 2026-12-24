import { type OpenTarget, TargetError } from './contract.js'
import { ownFolder } from './own-folder.js'
import { ShellMachine } from './shell-machine.js'

/** A container on this computer (or wherever `docker` points): `container` or `container:/folder`. */
export const openDocker: OpenTarget = async (address, { root }) => {
  const [, container, folder] = /^([A-Za-z0-9][\w.-]*)(?::([/~].*))?$/u.exec(address) ?? []
  if (container === undefined)
    throw new TargetError('Name a running container, for example `docker:my-app`.')
  return containerMachine(`docker:${container}`, container, folder ?? ownFolder(root))
}

export function containerMachine(id: string, container: string, folder: string): ShellMachine {
  return new ShellMachine({
    id: `${id}:${folder}`,
    label: `Container ${container}`,
    folder,
    start: (shellLine, terminal) => ({
      program: 'docker',
      args: ['exec', terminal ? '-it' : '-i', container, 'sh', '-c', shellLine],
    }),
  })
}
