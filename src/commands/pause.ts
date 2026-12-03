import { Flags } from '@oclif/core'
import { OcboxCommand, runtimeFlags } from '../cli/base-command.js'
import { createLifecycleService } from '../cli/runtime.js'
import { sessionViewLine } from '../cli/views.js'

export default class Pause extends OcboxCommand {
  static override description =
    'Stop a Session and keep its filesystem; an alias of `ocbox stop`, because the hosted service has no pause and keeps box state on stop'
  static override flags = {
    ...runtimeFlags,
    session: Flags.string({ description: 'Session ID; defaults to the selected Session' }),
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(Pause)
    const interrupt = this.abortOnInterrupt()
    try {
      await this.emitResult(flags, 'session.stopped', sessionViewLine, async () =>
        (await createLifecycleService(flags, interrupt.signal)).stop(flags.session),
      )
    } finally {
      interrupt.dispose()
    }
  }
}
