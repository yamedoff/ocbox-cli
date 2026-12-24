import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import { basename } from 'node:path'

/** A folder no other project, and no other computer, uses on that machine. */
export function ownFolder(root: string): string {
  const name = basename(root).replaceAll(/[^A-Za-z0-9._-]+/gu, '-')
  const id = createHash('sha256').update(`${hostname()}\0${root}`).digest('hex').slice(0, 8)
  return `~/ocbox/${name}-${id}`
}
