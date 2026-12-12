import { Args, Flags } from '@oclif/core'
import { resolveAgentProxyPaths, type AgentName } from '../../agent-proxy/config.js'
import { AgentProxyClientKeyStore } from '../../agent-proxy/keys.js'
import { AgentProxyProcess } from '../../agent-proxy/process.js'
import { ensureAgentProxyInstalled } from '../../agent-proxy/release.js'
import { OcboxCommand, runtimeFlags } from '../../cli/base-command.js'
import { resolveStateDirectory } from '../../cli/runtime.js'

export function parseAgentName(value: unknown): AgentName {
  if (value === 'claude' || value === 'codex') return value
  throw new Error('Unknown agent; use "claude" or "codex"')
}

export default class AgentConnect extends OcboxCommand {
  static override description = 'Sign in to Claude or Codex through the managed local CLIProxy'
  static override args = {
    agent: Args.string({ required: true, description: 'Agent subscription: claude or codex' }),
  }
  static override flags = {
    ...runtimeFlags,
    'no-browser': Flags.boolean({
      description: 'Print the vendor authorization URL instead of opening a browser',
    }),
  }

  async run(): Promise<void> {
    const { args, flags } = await this.parse(AgentConnect)
    const agent = parseAgentName(args.agent)
    const interrupt = this.abortOnInterrupt()
    try {
      await this.emitResult(
        flags,
        'agent.connect',
        (result: { agent: AgentName; proxy: { endpoint: string | null } }) =>
          `${result.agent}: signed-in through the local CLIProxy at ${result.proxy.endpoint ?? '127.0.0.1'}`,
        async () => {
          const stateDirectory = resolveStateDirectory(flags)
          const paths = resolveAgentProxyPaths(stateDirectory)
          const installation = await ensureAgentProxyInstalled({
            stateDirectory,
            signal: interrupt.signal,
          })
          const clientKey = await new AgentProxyClientKeyStore(paths).getOrCreate(interrupt.signal)
          const proxy = new AgentProxyProcess(paths, { executablePath: installation.binaryPath })
          const started = await proxy.start({
            binaryPath: installation.binaryPath,
            clientKey,
            releaseVersion: installation.asset.version,
            signal: interrupt.signal,
          })
          // Structured stdout remains a single final envelope. Interactive URL
          // and prompt progress goes to stderr in JSON/JSONL mode instead.
          const progress =
            flags.json === true || flags.jsonl === true ? process.stderr : process.stdout
          const status = await proxy.login({
            agent,
            binaryPath: installation.binaryPath,
            noBrowser: flags['no-browser'] === true,
            signal: interrupt.signal,
            onAuthorizationUrl: (url) => {
              progress.write(`Open this URL to sign in:\n${url}\n`)
            },
            onPrompt: (prompt) => progress.write(prompt),
          })
          return { agent, status, proxy: started }
        },
      )
    } finally {
      interrupt.dispose()
    }
  }
}
