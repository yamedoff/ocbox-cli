import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import { basename } from 'node:path'
import { type OpenTarget, TargetError } from './contract.js'
import { ShellMachine } from './shell-machine.js'

export interface SshAddress {
  /** What `ssh` gets: a host alias, `user@host`, or an `ssh://` address with a port. */
  readonly destination: string
  /** Undefined: a folder of our own in the user's home. */
  readonly folder: string | undefined
}

/** `host`, `user@host:folder` as in `scp`, or `ssh://user@host:port/folder`. */
export function parseSshAddress(address: string): SshAddress {
  let destination: string
  let folder: string | undefined
  if (address.startsWith('//')) {
    let url: URL
    try {
      url = new URL(`ssh:${address}`)
    } catch {
      throw new TargetError(`\`ssh:${address}\` is not an SSH address.`)
    }
    if (url.password !== '')
      throw new TargetError(
        'Leave the password out of the address; `ssh` asks for it or uses a key.',
      )
    destination = `ssh://${url.username === '' ? '' : `${url.username}@`}${url.host}`
    const path = decodeURIComponent(url.pathname)
    folder = path === '' || path === '/' ? undefined : path.startsWith('/~') ? path.slice(1) : path
  } else {
    // An IPv6 address holds colons of its own, inside brackets.
    const at = address.indexOf(':', address.lastIndexOf(']') + 1)
    destination = (at === -1 ? address : address.slice(0, at)).replaceAll(/[[\]]/gu, '')
    folder = at === -1 || at === address.length - 1 ? undefined : address.slice(at + 1)
    if (folder !== undefined && !/^[/~]/u.test(folder)) folder = `~/${folder}`
  }
  // `ssh` would read a leading dash as an option.
  if (destination === '' || /(?:^|[/@])-|[\s\p{Cc}]/u.test(destination))
    throw new TargetError('Name the SSH machine, for example `ssh:me@example.com`.')
  return { destination, folder }
}

/** A folder no other project, and no other computer, uses on that machine. */
export function ownFolder(root: string): string {
  const name = basename(root).replaceAll(/[^A-Za-z0-9._-]+/gu, '-')
  const id = createHash('sha256').update(`${hostname()}\0${root}`).digest('hex').slice(0, 8)
  return `~/ocbox/${name}-${id}`
}

export const openSsh: OpenTarget = async (address, { root }) => {
  const { destination, folder = ownFolder(root) } = parseSshAddress(address)
  return new ShellMachine({
    id: `ssh:${destination}:${folder}`,
    label: destination,
    folder,
    start: (shellLine) => ({
      program: 'ssh',
      args: ['-T', '-o', 'ServerAliveInterval=30', '--', destination, shellLine],
    }),
  })
}
