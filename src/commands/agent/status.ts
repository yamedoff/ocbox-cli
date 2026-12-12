import { resolveAgentProxyPaths } from '../../agent-proxy/config.js'
import {
  agentSignInStatus,
  AgentProxyProcess,
  type AgentSignInStatus,
} from '../../agent-proxy/process.js'
import { agentProxyInstallation, pinnedAgentProxyAsset } from '../../agent-proxy/release.js'
import { OcboxCommand, runtimeFlags } from '../../cli/base-command.js'
import { resolveStateDirectory } from '../../cli/runtime.js'

interface AgentStatusResult {
  readonly claude: AgentSignInStatus
  readonly codex: AgentSignInStatus
  readonly proxy: {
    readonly installed: boolean
    readonly running: boolean
    readonly endpoint: string | null
    readonly releaseVersion: string | null
  }
}

function statusLine(result: AgentStatusResult): string {
  return [
    `claude: ${result.claude}`,
    `codex: ${result.codex}`,
    `proxy: ${result.proxy.running ? `running at ${result.proxy.endpoint ?? '127.0.0.1'}` : result.proxy.installed ? 'stopped' : 'not-installed'}`,
  ].join('\n')
}

export default class AgentStatus extends OcboxCommand {
  static override description =
    'Report local CLIProxy and subscription sign-in state without secrets'
  static override flags = { ...runtimeFlags }

  async run(): Promise<void> {
    const { flags } = await this.parse(AgentStatus)
    await this.emitResult(
      flags,
      'agent.status',
      statusLine,
      async (): Promise<AgentStatusResult> => {
        const paths = resolveAgentProxyPaths(resolveStateDirectory(flags))
        let executablePath: string | undefined
        try {
          executablePath = agentProxyInstallation(paths, pinnedAgentProxyAsset()).binaryPath
        } catch {
          // Status remains useful on unsupported hosts; only connect needs a release.
          executablePath = undefined
        }
        const process = new AgentProxyProcess(paths, {
          ...(executablePath === undefined ? {} : { executablePath }),
        })
        const [claude, codex, proxy] = await Promise.all([
          agentSignInStatus(paths, 'claude'),
          agentSignInStatus(paths, 'codex'),
          process.status(),
        ])
        return { claude, codex, proxy }
      },
    )
  }
}
