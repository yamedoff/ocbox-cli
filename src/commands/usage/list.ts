import { Flags } from '@oclif/core'
import { OcboxCommand } from '../../cli/base-command.js'
import { hostedFeatureUnavailable } from '../../hosted/unavailable.js'
import { hostedFlags, paginationFlags } from '../../metadata/command.js'

/** One page of hosted billing usage events. */
export default class UsageList extends OcboxCommand {
  /** Hidden until the hosted service serves it (see hostedFeatureUnavailable). */
  static override hidden = true
  static override description = 'List hosted billing usage events'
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
      async () => hostedFeatureUnavailable('Billing usage'),
    )
  }
}
