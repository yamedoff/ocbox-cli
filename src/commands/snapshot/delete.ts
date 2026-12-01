import { randomUUID } from 'node:crypto'
import { Args, Flags } from '@oclif/core'
import { mapApiFailureToOcboxError } from '../../api/client/errors.js'
import { confirmOnTty, OcboxCommand } from '../../cli/base-command.js'
import { RequestIdSchema } from '../../contracts.js'
import { OcboxError } from '../../errors/index.js'
import { idempotencyKey } from '../../hosted/idempotency.js'
import { createMetadataClient } from '../../metadata/client.js'
import { mutationFlags } from '../../metadata/command.js'
import {
  deleteSnapshotOperation,
  listSnapshots,
  resolveSnapshotSession,
  snapshotFlags,
  waitForSnapshotOperation,
} from './index.js'

/**
 * Deleting a snapshot cannot be undone, so it needs the same confirmation as
 * `ocbox destroy`: `--yes` on any terminal, a y/N prompt on a TTY, and a
 * refusal naming `--yes` everywhere else.
 */
export default class SnapshotDelete extends OcboxCommand {
  static override description = 'Delete one of a Session snapshots and wait for it'
  static override args = {
    'snapshot-id': Args.string({
      required: true,
      description: 'Snapshot ID from `ocbox snapshot list`',
    }),
    box: Args.string({
      required: false,
      description: 'Session ID, hosted ses_ ID or bnd_ box ID; defaults to the selected Session',
    }),
  }
  static override flags = {
    ...snapshotFlags,
    ...mutationFlags,
    yes: Flags.boolean({ char: 'y', description: 'Confirm snapshot deletion' }),
  }

  async run(): Promise<void> {
    const { args, flags } = await this.parse(SnapshotDelete)
    const interrupt = this.abortOnInterrupt()
    try {
      await this.emitResult(
        flags,
        'snapshot.deleted',
        (result) => `Snapshot ${args['snapshot-id']} deleted (operation ${result.operation.id})`,
        async () => {
          // Refuse before touching the API, so a streamed prompt never starts
          // a delete the user did not confirm.
          if (
            flags.yes !== true &&
            !(await confirmOnTty(`Delete snapshot ${args['snapshot-id']}? [y/N] `))
          ) {
            throw new OcboxError({
              code: 'INVALID_STATE',
              message: 'Snapshot deletion requires confirmation; rerun with --yes',
              requestId: RequestIdSchema.parse(randomUUID()),
            })
          }
          const api = createMetadataClient(flags)
          const sessionId = await resolveSnapshotSession(flags, args.box, interrupt.signal)
          // The id must name a snapshot this box lists. Deleting an unknown id
          // only ever produces the API's not-found reason, and "deleted" for
          // an id that was never listed would tell the user something false.
          const { snapshots } = await listSnapshots(api, sessionId, interrupt.signal)
          if (!snapshots.some((snapshot) => snapshot.id === args['snapshot-id'])) {
            // Same code, reason and next step a direct 404 refusal produces, so
            // `snapshot delete`, `restore` and the MCP tools agree.
            throw mapApiFailureToOcboxError({
              operation: 'snapshot.delete',
              requestId: null,
              responseRequestId: null,
              retryAfterSeconds: null,
              serverCode: 'NOT_FOUND',
              serverMessage: `Snapshot ${args['snapshot-id']} was not found`,
              reasonCode: 'snapshot_not_found',
              nextStep: 'Run `ocbox snapshot list` to see the snapshots this box keeps.',
              notFoundCode: 'SANDBOX_NOT_FOUND',
              status: 404,
            })
          }
          const operation = await deleteSnapshotOperation(
            api,
            sessionId,
            args['snapshot-id'],
            idempotencyKey(flags['idempotency-key']),
            interrupt.signal,
          )
          return { operation: await waitForSnapshotOperation(api, operation.id, interrupt.signal) }
        },
      )
    } finally {
      interrupt.dispose()
    }
  }
}
