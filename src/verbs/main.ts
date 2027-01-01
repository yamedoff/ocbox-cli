import { constants } from 'node:os'
import { AccountError } from '../account/sign-in.js'
import { ProjectError } from '../project/scan.js'
import { TargetError } from '../targets/contract.js'
import type { VerbName } from './names.js'
import { UsageError } from './options.js'
import { note } from './project.js'

interface Verb {
  readonly help: string
  readonly run: (args: readonly string[], signal: AbortSignal) => Promise<number>
}

/** Each verb is loaded only when it is the one asked for. */
const VERBS: Readonly<Record<VerbName, () => Promise<Verb>>> = {
  run: async () => {
    const { HELP, run } = await import('./run.js')
    return { help: HELP, run }
  },
  push: async () => {
    const { HELP, push } = await import('./push.js')
    return { help: HELP, run: push }
  },
  pull: async () => {
    const { HELP, pull } = await import('./pull.js')
    return { help: HELP, run: pull }
  },
  use: async () => {
    const { HELP, use } = await import('./use.js')
    return { help: HELP, run: use }
  },
  create: async () => {
    const { CREATE_HELP, create } = await import('./boxes.js')
    return { help: CREATE_HELP, run: create }
  },
  ls: async () => {
    const { LS_HELP, ls } = await import('./boxes.js')
    return { help: LS_HELP, run: ls }
  },
  stop: async () => {
    const { STOP_HELP, rest } = await import('./boxes.js')
    return { help: STOP_HELP, run: (args, signal) => rest('stop', args, signal) }
  },
  pause: async () => {
    const { PAUSE_HELP, rest } = await import('./boxes.js')
    return { help: PAUSE_HELP, run: (args, signal) => rest('pause', args, signal) }
  },
  rm: async () => {
    const { RM_HELP, rm } = await import('./boxes.js')
    return { help: RM_HELP, run: rm }
  },
  login: async () => {
    const { LOGIN_HELP, login } = await import('./account.js')
    return { help: LOGIN_HELP, run: login }
  },
  logout: async () => {
    const { LOGOUT_HELP, logout } = await import('./account.js')
    return { help: LOGOUT_HELP, run: logout }
  },
  mcp: async () => {
    const { HELP, mcp } = await import('./mcp.js')
    return { help: HELP, run: mcp }
  },
  ssh: async () => {
    const { HELP, ssh } = await import('./ssh.js')
    return { help: HELP, run: ssh }
  },
  open: async () => {
    const { HELP, open } = await import('./open.js')
    return { help: HELP, run: open }
  },
  claude: () => agentVerb('claude'),
  codex: () => agentVerb('codex'),
}

async function agentVerb(name: 'claude' | 'codex'): Promise<Verb> {
  const { agent, help } = await import('./agent.js')
  return { help: help(name), run: (args, signal) => agent(name, args, signal) }
}

/** `ocbox`'s own failure, apart from every exit code a command is likely to have. */
const FAILED = 125
const USAGE = 2
/** Not a name every system knows. */
const SIGPIPE = 13
/** What a write to a closed pipe fails with; Windows has other names for one that already waited. */
const UNREAD = process.platform === 'win32' ? ['EPIPE', 'EOF', 'EAGAIN'] : ['EPIPE']

/** Runs one verb and returns the exit code. Ctrl+C stops the command on the machine too. */
export async function runVerb(name: VerbName, args: readonly string[]): Promise<number> {
  const stop = new AbortController()
  let received: 'SIGINT' | 'SIGTERM' | undefined
  const onSignal = (signal: 'SIGINT' | 'SIGTERM'): void => {
    // The second one does not wait.
    if (received !== undefined) process.exit(128 + constants.signals[signal])
    received = signal
    stop.abort()
  }
  // Nobody reads the output any more, as after `| head -1`. That ends a command like a signal does.
  let unread = false
  const onOutputError = (error: NodeJS.ErrnoException): void => {
    if (!UNREAD.includes(error.code ?? '')) throw error
    unread = true
    stop.abort()
  }
  process.stdout.on('error', onOutputError)
  process.stderr.on('error', onOutputError)
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  try {
    const { help, run } = await VERBS[name]()
    if (args[0] === '--help' || args[0] === '-h') {
      process.stdout.write(help)
      return 0
    }
    return await run(args, stop.signal)
  } catch (error) {
    if (received !== undefined) return 128 + constants.signals[received]
    if (unread) return 128 + SIGPIPE
    const known =
      error instanceof UsageError ||
      error instanceof TargetError ||
      error instanceof ProjectError ||
      error instanceof AccountError
    note(
      known ? error.message : error instanceof Error ? (error.stack ?? error.message) : `${error}`,
    )
    return error instanceof UsageError ? USAGE : FAILED
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}
