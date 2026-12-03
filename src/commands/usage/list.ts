import { Flags } from '@oclif/core'
import { toRequestId } from '../../api/client/errors.js'
import { OcboxCommand } from '../../cli/base-command.js'
import { OcboxError } from '../../errors/index.js'
import { hostedFlags, paginationFlags } from '../../metadata/command.js'

/**
 * The hosted service no longer publishes billing usage events, so this command
 * cannot be served. It keeps its name and flags rather than disappearing into
 * an unknown-command error, and says where the same numbers are now.
 */
export default class UsageList extends OcboxCommand {
  /** Hidden: the capability is gone, so it does not clutter help. */
  static override hidden = true
  static override description =
    'No longer served: the hosted service publishes no billing usage events'
  static override flags = {
    ...hostedFlags,
    ...paginationFlags,
    'session-id': Flags.string({ description: 'Only usage attributed to this Session ID' }),
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(UsageList)
    await this.emitResult(
      flags,
      'usage.listed',
      () => '',
      async () => {
        throw new OcboxError({
          code: 'CAPABILITY_UNSUPPORTED',
          message:
            'Billing usage events are no longer published by the hosted service. `ocbox wallet get` shows this month’s box-hours. Nothing was sent.',
          requestId: toRequestId(null),
          details: { reasonCode: 'cli_billing_usage_removed' },
        })
      },
    )
  }
}
