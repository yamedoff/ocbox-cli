import { type Machine, type OpenContext, type OpenTarget, TargetError } from './contract.js'

/** A target's code is loaded only when it is used. */
const TARGETS: Readonly<Record<string, () => Promise<OpenTarget>>> = {
  box: async () => (await import('./box.js')).openBox,
  docker: async () => (await import('./docker.js')).openDocker,
  ssh: async () => (await import('./ssh.js')).openSsh,
}

export const TARGET_HELP = `Say where to run, once with --on, or for this project with \`ocbox use\`:
  ssh:me@example.com      a machine you can reach with ssh
  docker:my-app           a running container
  box:ses_1234            an OpenCloudBox box`

/** Opens the machine that `kind:address` names. */
export async function openTarget(name: string, context: OpenContext): Promise<Machine> {
  const [, kind = '', address = ''] = /^([a-z]+):(.+)$/su.exec(name) ?? []
  const load = Object.hasOwn(TARGETS, kind) ? TARGETS[kind] : undefined
  if (load !== undefined) return (await load())(address, context)
  throw new TargetError(`\`${name}\` is not a place to run.\n${TARGET_HELP}`)
}
