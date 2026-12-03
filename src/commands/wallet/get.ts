import { OcboxCommand } from '../../cli/base-command.js'
import { billingLine, getBillingState } from '../../hosted/billing.js'
import { createMetadataClient } from '../../metadata/client.js'
import { hostedFlags } from '../../metadata/command.js'

/** The account's billing: plan, credit and box-hours this month. */
export default class WalletGet extends OcboxCommand {
  static override description =
    'Show the account billing state: plan, credit and box-hours this month'
  static override flags = hostedFlags

  async run(): Promise<void> {
    const { flags } = await this.parse(WalletGet)
    const interrupt = this.abortOnInterrupt()
    try {
      await this.emitResult(
        flags,
        'wallet.inspected',
        (result) => billingLine(result.billing),
        () => getBillingState(createMetadataClient(flags), interrupt.signal),
      )
    } finally {
      interrupt.dispose()
    }
  }
}
