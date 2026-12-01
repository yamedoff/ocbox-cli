import { Args } from '@oclif/core'
import { OcboxCommand } from '../../cli/base-command.js'
import { getSession, sessionLine } from '../../hosted/session.js'
import { resolveHostedSessionRef } from '../../hosted/session-ref.js'
import { createMetadataClient } from '../../metadata/client.js'
import { hostedFlags } from '../../metadata/command.js'

/**
 * Read one hosted Session. A hosted `ses_` ID is sent as-is; a local Session
 * ID or a hosted `bnd_` box ID is resolved to the hosted Session through the
 * same resolver `status` and the snapshot commands use, so an ID copied from
 * `ocbox ls` works here too. Only the `ses_` form leaves local state alone.
 */
export default class SessionGet extends OcboxCommand {
  static override description = 'Read one hosted Session, including one created over MCP'
  static override args = {
    'session-id': Args.string({
      required: true,
      description:
        'Hosted Session ID from `ocbox session list`, a bnd_ box ID, or a local Session ID from `ocbox ls`',
    }),
  }
  static override flags = hostedFlags

  async run(): Promise<void> {
    const { args, flags } = await this.parse(SessionGet)
    const interrupt = this.abortOnInterrupt()
    try {
      await this.emitResult(
        flags,
        'session.inspected',
        (result) => sessionLine(result.session),
        async () => {
          const sessionId = await resolveHostedSessionRef(
            flags,
            args['session-id'],
            interrupt.signal,
          )
          return getSession(createMetadataClient(flags), sessionId, interrupt.signal)
        },
      )
    } finally {
      interrupt.dispose()
    }
  }
}
