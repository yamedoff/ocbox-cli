import { signInWithBrowser, signOut } from '../account/browser-sign-in.js'
import { closeConnections } from '../account/http.js'
import { parseOptions } from './options.js'
import { note } from './project.js'

export const LOGIN_HELP = `Sign in to OpenCloudBox, for hosted boxes only

Usage: ocbox login [--no-browser]

  --no-browser   print the address instead of opening it

On a machine without a browser, set OCBOX_TOKEN instead.
`

export const LOGOUT_HELP = `Sign out of OpenCloudBox

Usage: ocbox logout
`

export async function login(args: readonly string[], signal: AbortSignal): Promise<number> {
  const open = !parseOptions(args, { switches: ['no-browser'] }).switches.has('no-browser')
  try {
    await signInWithBrowser(process.env, {
      signal,
      open,
      show: (url) => note(`${open ? 'opening your browser at' : 'open this address'}\n${url}`),
    })
  } finally {
    closeConnections()
  }
  note('you are signed in')
  return 0
}

export async function logout(args: readonly string[]): Promise<number> {
  parseOptions(args, {})
  try {
    note((await signOut(process.env)) ? 'you are signed out' : 'you were not signed in')
  } finally {
    closeConnections()
  }
  return 0
}
