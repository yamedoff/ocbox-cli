import { Api } from '../account/api.js'
import { createLink } from '../account/boxes.js'
import { tryOpenBrowser } from '../platform/browser.js'
import { TargetError } from '../targets/contract.js'
import { parseOptions, UsageError } from './options.js'
import { currentProject, note, openPlace } from './project.js'

export const HELP = `Open a port of a box as a link in your browser

Usage: ocbox open [--on <machine>] [--print] <port>

  --on <machine>   the box to open, for example box:ses_1234
  --print          print the address only, and do not open a browser

Links need an OpenCloudBox box for now.
`

const KEPT = new Set([2280, 2281, 22_220])
export const PORT_HELP = 'A port goes from 1 to 65535, except 2280, 2281 and 22220.'

/** The port to open; `1` to `65535`, except the few OpenCloudBox keeps for itself. */
function parsePort(value: string): number {
  if (!/^\d+$/u.test(value)) throw new UsageError(PORT_HELP)
  return checkedPort(Number(value))
}

export function checkedPort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || KEPT.has(port))
    throw new UsageError(PORT_HELP)
  return port
}

/** Creates a link to the port on the box the project runs on, and returns its address. */
export async function linkUrl(name: string, port: number, signal?: AbortSignal): Promise<string> {
  const wanted = checkedPort(port)
  if (!name.startsWith('box:')) throw new TargetError('Links need an OpenCloudBox box for now.')
  const { url } = await createLink(new Api(process.env), name.slice('box:'.length), wanted, signal)
  return url
}

export async function open(args: readonly string[], signal: AbortSignal): Promise<number> {
  const { values, switches, rest } = parseOptions(args, {
    values: ['on'],
    switches: ['print'],
  })
  const [portText, ...more] = rest
  if (portText === undefined || more.length > 0)
    throw new UsageError('Say one port to open, for example `ocbox open 3000`')
  const port = parsePort(portText)
  const { name, machine } = await openPlace(currentProject(), values['on'])
  try {
    const url = await linkUrl(name, port, signal)
    process.stdout.write(`${url}\n`)
    if (switches.has('print')) return 0
    if (!(await tryOpenBrowser(url))) note('no browser could be opened')
    return 0
  } finally {
    await machine.close()
  }
}
