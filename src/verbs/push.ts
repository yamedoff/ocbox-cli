import { Api, ApiError } from '../account/api.js'
import { closeConnections } from '../account/http.js'
import { AccountError, NotReached } from '../account/sign-in.js'
import { changesToSend } from '../project/changes.js'
import { FileRecords } from '../project/record.js'
import { scanProject } from '../project/scan.js'
import { TargetError } from '../targets/contract.js'
import { sendWhole, wholeLimit } from '../targets/whole.js'
import { parseOptions, UsageError } from './options.js'
import { progressLine } from './progress.js'
import { count, currentProject, NOT_RUN, note } from './project.js'

export const HELP = `Send the project of this folder to a box, with a push right from the service

Usage: ocbox push [--force] <right>

  --force   replace files that also changed in the box

The right is given by the service's agent tool and lasts an hour. No sign-in is needed.
What is left out is the same as for ocbox run: files your .gitignore names, node_modules, and
secrets such as .env files and keys stay on this computer.

The exit code is 0 when the box has every file, 125 when it does not.
`

/** A right: text that allows sending files to one box for one hour. */
interface Right {
  readonly box: string
  readonly exp: number
}

const PREFIX = 'ocbpush_'
const BASE64URL = /^[A-Za-z0-9_-]+$/u
/** The box a right names, as a box's id is written. */
const BOX_ID = /^[A-Za-z0-9_-]+$/u
const NOT_RIGHT = 'That is not a push right. Copy the whole command you were given.'
const EXPIRED = 'This push right has expired. Ask for a new one.'
const REFUSED_RIGHT = 'The service refused this push right. Ask for a new one.'
const ELSEWHERE =
  'This box cannot take the files this way now. Try again in a minute, or clone the project inside the box.'
/** What `accessToken` says when it sent the token it was given and the service refused it. */
const TOKEN_REFUSED = 'The service refused OCBOX_TOKEN.'

/**
 * Reads a right. Only its box and its end are used; the signature cannot be checked here and
 * travels to the service as it came. Never names the right in an error.
 */
export function parseRight(text: string): Right {
  if (!text.startsWith(PREFIX)) throw new UsageError(NOT_RIGHT)
  const [payload = '', signature = '', ...more] = text.slice(PREFIX.length).split('.')
  if (more.length > 0 || !BASE64URL.test(payload) || !BASE64URL.test(signature))
    throw new UsageError(NOT_RIGHT)
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    throw new UsageError(NOT_RIGHT)
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new UsageError(NOT_RIGHT)
  const { v, owner, box, exp } = value as Record<string, unknown>
  if (
    v !== 1 ||
    typeof owner !== 'string' ||
    owner === '' ||
    typeof box !== 'string' ||
    !BOX_ID.test(box) ||
    typeof exp !== 'number' ||
    !Number.isSafeInteger(exp)
  )
    throw new UsageError(NOT_RIGHT)
  if (exp < Math.floor(Date.now() / 1000)) throw new TargetError(EXPIRED)
  return { box, exp }
}

export async function push(args: readonly string[], signal: AbortSignal): Promise<number> {
  const { switches, rest } = parseOptions(args, { switches: ['force'] })
  if (rest.length === 0) throw new UsageError('Say what to push, for example `ocbox push <right>`')
  if (rest.length > 1) throw new UsageError(NOT_RIGHT)
  const right = rest[0] ?? ''
  const { box } = parseRight(right)
  const force = switches.has('force')
  const project = currentProject()
  // Nothing is known of what was sent before; the read record of the project is used so files
  // whose stamps did not move since the last push or run are not read again.
  const records = new FileRecords(project.state, project.root)
  const scan = await scanProject(project.root, new Map(), { records })
  for (const { path, reason } of scan.skipped) note(`left out ${path}: ${reason}`)
  const whole = changesToSend(scan, new Map(), false, project.root).whole
  if (whole === undefined) throw new TargetError('The project could not be read.')
  const limit = wholeLimit(whole)
  if (limit !== undefined) throw new TargetError(`The project cannot be sent: ${limit}.`)
  const api = new Api({ ...process.env, OCBOX_TOKEN: right })
  api.prepare()
  const progress = progressLine()
  try {
    const outcome = await sendWhole({
      api,
      box,
      whole,
      ...(force ? { mayReplace: () => true } : {}),
      signal,
      progress,
    })
    if (outcome.kind === 'applied') {
      note(`sent ${count(whole.files.length)} to the box`)
      return 0
    }
    if (outcome.kind === 'refused') {
      note(
        [
          'nothing was replaced. These files were changed in the box:',
          ...outcome.paths.map((path) => `  ${path}`),
          'To replace them with yours, run the same command with --force after `push`.',
        ].join('\n'),
      )
      return NOT_RUN
    }
    throw new TargetError(ELSEWHERE)
  } catch (error) {
    if (refusedRight(error)) throw new TargetError(REFUSED_RIGHT)
    throw error
  } finally {
    progress(undefined)
    closeConnections()
  }
}

/** The service's answer to the right it was given, and not to a dropped connection. */
function refusedRight(error: unknown): boolean {
  if (error instanceof ApiError && error.status === 401) return true
  return (
    error instanceof AccountError &&
    !(error instanceof NotReached) &&
    !(error instanceof ApiError) &&
    error.message === TOKEN_REFUSED
  )
}
