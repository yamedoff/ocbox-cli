import { Flags, ux } from '@oclif/core'
import { OcboxCommand, runtimeFlags } from '../cli/base-command.js'
import { createLifecycleService, loadProjectConfig, resolveStateDirectory } from '../cli/runtime.js'
import { sessionViewLine } from '../cli/views.js'
import { createMetadataClient } from '../metadata/client.js'
import { listSizes } from '../metadata/sizes.js'
import { assertLifetimeWithinSize } from '../providers/ocbox/requested-spec.js'
import { hasSyncedSource } from '../sync/status.js'

/** Flags that shape a new box; they mean nothing for a box that already exists. */
const CREATE_ONLY_FLAGS = [
  'size',
  'cpu',
  'memory',
  'image',
  'region',
  'runtime',
  'lifetime',
] as const

export default class Start extends OcboxCommand {
  static override description = 'Create, resume, start, or reconcile the selected Session'
  static override flags = {
    ...runtimeFlags,
    new: Flags.boolean({ description: 'Always create and select a new Session' }),
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(Start)
    const interrupt = this.abortOnInterrupt()
    let spinning = false
    let nextStep: string | undefined
    try {
      await this.emitResult(
        flags,
        'session.started',
        (view) => {
          const line = sessionViewLine(view)
          const notice =
            view.startedNewAfterDestroy === true
              ? 'The selected box was destroyed; started a new one\n'
              : ''
          return nextStep === undefined ? `${notice}${line}` : `${notice}${line}\nNext: ${nextStep}`
        },
        async () => {
          const config = await loadProjectConfig(flags)
          if (
            config.provider.name === 'ocbox' &&
            flags.size !== undefined &&
            flags.lifetime !== undefined
          ) {
            const { sizes } = await listSizes(createMetadataClient(flags), interrupt.signal)
            assertLifetimeWithinSize(flags.size, flags.lifetime, sizes)
          }
          if (!flags.json && !flags.jsonl && config.provider.name === 'ocbox') {
            if (process.stderr.isTTY) {
              ux.action.start('Waiting for hosted sandbox to be ready')
              spinning = true
            } else {
              process.stderr.write('Waiting for hosted sandbox to be ready...\n')
            }
          }
          const service = await createLifecycleService(flags, interrupt.signal)
          const createOnly = CREATE_ONLY_FLAGS.filter((name) => flags[name] !== undefined)
          const view = await service.start(flags.new, createOnly)
          if (
            !(await hasSyncedSource(
              resolveStateDirectory(flags),
              view.session.projectId,
              view.session.id,
            ))
          ) {
            nextStep = 'ocbox sync push'
          }
          return view
        },
      )
    } finally {
      if (spinning) ux.action.stop()
      interrupt.dispose()
    }
  }
}
