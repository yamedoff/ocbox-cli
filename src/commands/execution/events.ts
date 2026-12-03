import { Args, Flags } from '@oclif/core'
import { OcboxCommand } from '../../cli/base-command.js'
import { executionEventLine, listExecutionEventPage } from '../../hosted/execution-events.js'
import { createMetadataClient } from '../../metadata/client.js'
import { hostedFlags } from '../../metadata/command.js'

/**
 * One page of an execution's retained output events, oldest first. This is the
 * `execution_events` MCP read: `--after-sequence` is the MCP `afterSequence`
 * cursor (the last sequence already read), and `--limit` the page size.
 */
export default class ExecutionEvents extends OcboxCommand {
  static override description =
    "Read a hosted execution's retained events (started, stdout, stderr, then completed, failed or cancelled) in sequence"
  static override args = {
    'execution-id': Args.string({
      required: true,
      description: 'Hosted execution ID returned by `ocbox exec`',
    }),
  }
  static override flags = {
    ...hostedFlags,
    limit: Flags.integer({
      min: 1,
      max: 100,
      description: 'Maximum events in this page (1–100, default 100)',
    }),
    'after-sequence': Flags.integer({
      min: 0,
      description:
        'The cursor: the last sequence already read; reads events with a higher sequence (default 0, the start)',
    }),
  }

  async run(): Promise<void> {
    const { args, flags } = await this.parse(ExecutionEvents)
    const interrupt = this.abortOnInterrupt()
    try {
      await this.emitResult(
        flags,
        'execution.events',
        (page) => {
          const lines =
            page.events.length === 0 ? ['No events'] : page.events.map(executionEventLine)
          if (page.more) {
            const limit = flags.limit === undefined ? '' : ` --limit ${flags.limit}`
            lines.push(
              `More: ocbox execution events ${args['execution-id']} --after-sequence ${page.nextAfterSequence}${limit}`,
            )
          }
          return lines.join('\n')
        },
        () =>
          listExecutionEventPage(
            createMetadataClient(flags),
            args['execution-id'],
            {
              ...(flags['after-sequence'] === undefined
                ? {}
                : { afterSequence: flags['after-sequence'] }),
              ...(flags.limit === undefined ? {} : { limit: flags.limit }),
            },
            interrupt.signal,
          ),
      )
    } finally {
      interrupt.dispose()
    }
  }
}
