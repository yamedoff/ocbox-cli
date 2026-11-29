import { OcboxCommand } from '../../cli/base-command.js'
import { hostedFeatureUnavailable } from '../../hosted/unavailable.js'
import { hostedFlags } from '../../metadata/command.js'

/** The derived hosted billing wallet. */
export default class WalletGet extends OcboxCommand {
  /** Hidden until the hosted service serves it (see hostedFeatureUnavailable). */
  static override hidden = true
  static override description = 'Show the derived hosted billing wallet'
  static override flags = hostedFlags

  async run(): Promise<void> {
    const { flags } = await this.parse(WalletGet)
    await this.emitResult(
      flags,
      'wallet.inspected',
      () => '',
      async () => hostedFeatureUnavailable('The billing wallet'),
    )
  }
}
