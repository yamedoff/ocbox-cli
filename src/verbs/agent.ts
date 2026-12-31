import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { resolveCurrentPlatformPaths } from '../platform/paths.js'
import { runOnMachine } from '../project/run.js'
import { AGENTS, type AgentName, agentLine, prepareLine } from '../remote-agent/agents.js'
import { openSubscription } from '../remote-agent/subscription.js'
import { keepTunnel, listenerLine } from '../remote-agent/tunnel.js'
import { hasTerminal, runAttached } from '../targets/attached.js'
import { parseOptions } from './options.js'
import { connector, currentProject, note, openPlace, refused } from './project.js'
import { progressLine } from './progress.js'

export const help = (
  name: AgentName,
): string => `Work with ${AGENTS[name].title} on the machine, with your own subscription

Usage: ocbox ${name} [--on <machine>] [--force] [--sign-in] [<arguments for ${name}>]

  --on <machine>   where to work
  --force          replace files that also changed on the machine
  --sign-in        sign in to your subscription again

Your edits are sent first, and \`ocbox pull\` brings back what ${name} changed. It is installed on
the machine when it is missing. Your sign-in stays on this computer: the requests of ${name} come
back here and leave from here. With tmux on the machine, a lost connection does not end ${name}.
`

/** What \`ssh\` returns when the connection was lost, not when the program ended. */
const LOST = 255
const SETTLED_MS = 5_000

export async function agent(
  name: AgentName,
  args: readonly string[],
  signal: AbortSignal,
): Promise<number> {
  const { values, switches, rest } = parseOptions(args, {
    values: ['on'],
    switches: ['force', 'sign-in'],
    others: 'rest',
  })
  const project = currentProject()
  const { machine } = await openPlace(project, values['on'])
  const connect = connector(machine)
  const over = new AbortController()
  const ends = AbortSignal.any([signal, over.signal])
  let subscription: Awaited<ReturnType<typeof openSubscription>> | undefined
  try {
    subscription = await openSubscription(
      join(resolveCurrentPlatformPaths(process.env).stateDirectory, 'agent-proxy'),
      name,
      { again: switches.has('sign-in'), signal },
    )
    let there = ''
    const sent = await runOnMachine({
      ...project,
      machine,
      command: prepareLine(name),
      folder: '',
      replace: switches.has('force'),
      signal,
      stdout: (chunk) => {
        there += Buffer.from(chunk).toString()
      },
      stderr: (chunk) => void process.stderr.write(chunk),
      progress: progressLine(),
    })
    if (sent.kind === 'refused') return refused(sent.paths)
    if (sent.exitCode !== 0) return sent.exitCode

    const terminal = hasTerminal()
    const tmux = terminal && there.includes('tmux')
    if (terminal && !tmux)
      note(`there is no tmux on the machine, so a lost connection ends ${name}`)
    // One name for each project and agent finds the same session again; without tmux there is
    // none to find, and two at a time must not share one.
    const id = tmux
      ? createHash('sha256').update(machine.id).digest('hex').slice(0, 12)
      : randomBytes(6).toString('hex')
    const file = `${name}-${id}`
    await keepTunnel(
      () => connect(listenerLine(file, tmux), { terminal: false, signal: ends }),
      subscription,
      ends,
    )
    for (let wait = 1_000, worked = false; ; wait = Math.min(wait * 2, 30_000)) {
      const started = Date.now()
      const exitCode = await runAttached(
        await connect(agentLine(name, rest, file, tmux), { terminal, signal }),
        signal,
      )
      if (Date.now() - started > SETTLED_MS) {
        worked = true
        wait = 1_000
      }
      // One that never worked is not lost: trying again would only hide the reason.
      if (!tmux || exitCode !== LOST || !worked) return exitCode
      note('the connection was lost; connecting again')
      await sleep(wait, undefined, { signal })
    }
  } finally {
    over.abort()
    await subscription?.close()
    await machine.close()
  }
}
