import { Command, Flags } from '@oclif/core'
import { runRemoteAgent } from '../agent-remote/session.js'
import { resolveStateDirectory } from '../cli/runtime.js'

export default class ClaudeRemote extends Command {
  static override description = 'Open Claude Code on an SSH host using the laptop subscription'
  static override flags = {
    host: Flags.string({
      required: true,
      description: 'SSH destination, for example user@machine',
    }),
    'state-dir': Flags.string({ description: 'Override the laptop state directory' }),
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(ClaudeRemote)
    // Ctrl-C belongs to the attached remote agent. OpenSSH receives and forwards it;
    // terminating this parent would tear down the bridge instead.
    const ignoreInterrupt = (): void => {}
    process.on('SIGINT', ignoreInterrupt)
    try {
      await runRemoteAgent({
        agent: 'claude',
        destination: flags.host,
        stateDirectory: resolveStateDirectory(flags),
      })
    } finally {
      process.removeListener('SIGINT', ignoreInterrupt)
    }
  }
}
