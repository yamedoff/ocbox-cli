import { Args, Flags } from '@oclif/core'
import { OcboxCommand } from '../../cli/base-command.js'
import { idempotencyKey } from '../../hosted/idempotency.js'
import { createMetadataClient } from '../../metadata/client.js'
import { mutationFlags } from '../../metadata/command.js'
import {
  appearedSnapshotIds,
  createSnapshotOperation,
  listSnapshots,
  resolveSnapshotSession,
  type SavedSnapshot,
  savedSnapshotText,
  snapshotFlags,
  waitForSnapshotOperation,
} from './index.js'

/**
 * Reads the box's snapshot list as a set of ids, tolerating a failed read: a
 * save must still run when the pre-list is unavailable, only the new id is
 * then reported as undetermined.
 */
async function snapshotIds(
  api: ReturnType<typeof createMetadataClient>,
  sessionId: string,
  signal: AbortSignal | undefined,
): Promise<readonly string[] | null> {
  try {
    const { snapshots } = await listSnapshots(api, sessionId, signal)
    return snapshots.map((snapshot) => snapshot.id)
  } catch {
    return null
  }
}

/**
 * The one snapshot that appeared between the two reads. A failed pre-list
 * and a list that still holds no new id both leave the id undetermined; two
 * new ids are ambiguous. `id` is null in every such case.
 */
function identifySaved(
  before: readonly string[] | null,
  after: readonly string[] | null,
): SavedSnapshot {
  if (before === null || after === null) return { id: null, undetermined: 'unverified' }
  const appeared = appearedSnapshotIds(before, after)
  if (appeared.length === 1) return { id: appeared[0] as string }
  return { id: null, undetermined: appeared.length === 0 ? 'unverified' : 'ambiguous' }
}

export default class SnapshotSave extends OcboxCommand {
  static override description = 'Take a snapshot of a Session and wait for it'
  static override args = {
    box: Args.string({
      required: false,
      description: 'Session ID, hosted ses_ ID or bnd_ box ID; defaults to the selected Session',
    }),
  }
  static override flags = {
    ...snapshotFlags,
    ...mutationFlags,
    'no-wait': Flags.boolean({
      description: 'Print the operation ID and return without waiting',
    }),
  }

  async run(): Promise<void> {
    const { args, flags } = await this.parse(SnapshotSave)
    const interrupt = this.abortOnInterrupt()
    try {
      const noWait = flags['no-wait'] === true
      const name = noWait ? 'snapshot.accepted' : 'snapshot.saved'
      await this.emitResult(
        flags,
        name,
        (result) =>
          noWait
            ? `Snapshot creation accepted (operation ${result.operation.id})`
            : `Snapshot saved (${savedSnapshotText(result.snapshot)}; operation ${result.operation.id})`,
        async () => {
          const api = createMetadataClient(flags)
          const sessionId = await resolveSnapshotSession(flags, args.box, interrupt.signal)
          // The published create answers with the Operation and the Operation
          // carries no snapshot id (openapi.yaml:504-521, 3085-3132), so record
          // the box's list first and diff it against the list after the wait.
          // The id is a set difference, never the first row: a save can finish
          // after another save started later but written first.
          const before = noWait ? null : await snapshotIds(api, sessionId, interrupt.signal)
          const operation = await createSnapshotOperation(
            api,
            sessionId,
            idempotencyKey(flags['idempotency-key']),
            interrupt.signal,
          )
          if (noWait) {
            return {
              operation,
              snapshot: { id: null, undetermined: 'unverified' } as SavedSnapshot,
              snapshotId: null,
            }
          }
          const completed = await waitForSnapshotOperation(api, operation.id, interrupt.signal)
          const after = await snapshotIds(api, sessionId, interrupt.signal)
          const snapshot = identifySaved(before, after)
          // Structured output names the new snapshot in one field; null means it
          // could not be determined, and the human message says why.
          return { operation: completed, snapshot, snapshotId: snapshot.id }
        },
      )
    } finally {
      interrupt.dispose()
    }
  }
}
