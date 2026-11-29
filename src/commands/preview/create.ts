import { Flags } from '@oclif/core'
import { OcboxCommand } from '../../cli/base-command.js'
import { hostedFeatureUnavailable } from '../../hosted/unavailable.js'
import { hostedFlags, mutationFlags } from '../../metadata/command.js'

/** Create one hosted preview URL for a session port. */
export default class PreviewCreate extends OcboxCommand {
  /** Hidden until the hosted service serves it (see hostedFeatureUnavailable). */
  static override hidden = true
  static override description = 'Create a preview URL for a port on a hosted Session'
  static override flags = {
    ...hostedFlags,
    ...mutationFlags,
    session: Flags.string({
      required: true,
      description: 'Hosted Session ID',
    }),
    port: Flags.integer({
      required: true,
      min: 1,
      max: 65_535,
      description: 'Port inside the box to expose',
    }),
    'ttl-seconds': Flags.integer({
      min: 60,
      max: 86_400,
      description: 'Preview lifetime in seconds (default 3600)',
    }),
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(PreviewCreate)
    await this.emitResult(
      flags,
      'preview.created',
      () => '',
      async () => hostedFeatureUnavailable('Previews (a public URL for a port in the box)'),
    )
  }
}
