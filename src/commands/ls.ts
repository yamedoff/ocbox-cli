import { Flags } from '@oclif/core'
import { OcboxCommand, runtimeFlags } from '../cli/base-command.js'
import { createLifecycleService } from '../cli/runtime.js'
import { sessionViewLine } from '../cli/views.js'
import type { SessionView } from '../lifecycle/index.js'

/**
 * Structured `ls` output. The local Operation ID names nothing on the hosted
 * API, so `operation` becomes the hosted Operation ID `ocbox operation get`
 * accepts (null when the provider recorded none), and the local ID, when one
 * exists, is printed under `localOperationId`. The rest of the view is
 * unchanged. Human output still renders the raw view.
 */
function structuredView(view: SessionView): Record<string, unknown> {
  const { operation, hostedOperationId, ...rest } = view
  return {
    ...rest,
    operation: hostedOperationId ?? null,
    ...(operation === null ? {} : { localOperationId: operation.id }),
  }
}

export default class ListSessions extends OcboxCommand {
  static override description = 'List Sessions and their primary Sandbox bindings'
  static override flags = {
    ...runtimeFlags,
    all: Flags.boolean({ description: 'Include destroyed Sessions' }),
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(ListSessions)
    const structured = flags.json === true || flags.jsonl === true
    await this.emitResult(
      flags,
      'sessions.listed',
      // Structured mode replaces the local Operation record with its hosted ID,
      // so the view reaching this renderer is always the raw one.
      (views) => (views.length === 0 ? 'No Sessions' : views.map(sessionViewLine).join('\n')),
      async () => {
        const views = await (await createLifecycleService(flags)).list(flags.all === true)
        return structured ? (views.map(structuredView) as unknown as readonly SessionView[]) : views
      },
    )
  }
}
