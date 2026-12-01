import { Command } from '@oclif/core'
import { z } from 'zod'
import { envelopeOf, mapApiFailureToOcboxError, toRequestId } from '../../api/client/errors.js'
import type { OcboxApiClient } from '../../api/client/index.js'
import type { ApiResult } from '../../api/generated/client.js'
import { runtimeFlags } from '../../cli/base-command.js'
import type { RuntimeFlags } from '../../cli/runtime.js'
import { OcboxError } from '../../errors/index.js'
import { parseHostedResponse } from '../../hosted/response.js'
import { resolveHostedSessionRef } from '../../hosted/session-ref.js'
import { HostedOperationSchema } from '../../metadata/client.js'
import { hostedFlags } from '../../metadata/command.js'
import { waitForHostedOperation } from '../../providers/ocbox/operations.js'

const USAGE = [
  'Take, list, restore and delete snapshots of a Session.',
  '',
  'USAGE',
  '  $ ocbox snapshot save [<box>] [--no-wait] [--idempotency-key]',
  '  $ ocbox snapshot list [<box>]',
  '  $ ocbox snapshot restore <snapshot-id> [<box>] [--idempotency-key]',
  '  $ ocbox snapshot delete <snapshot-id> [<box>] [--idempotency-key]',
  '',
  'COMMANDS',
  '  save     Take a snapshot and wait for its Operation',
  '  list     List the snapshots a box keeps, newest first',
  '  restore  Restore a box from one of its snapshots and wait',
  '  delete   Delete one snapshot and wait',
  '',
  'NOTES',
  '  <box> is a local Session ID, a hosted ses_ ID or a hosted bnd_ box ID; it',
  '  defaults to the selected Session, the same way ocbox stop and ocbox exec',
  '  pick it. Run ocbox ls or ocbox session list to copy an ID.',
  '  Snapshot delete asks for --yes, or answers y at its prompt, and checks',
  '  the id against the box list before deleting.',
  '  Refusals print the API reason and next step; snapshot_unsupported means',
  '  this box cannot take snapshots, and snapshot_limit_reached means delete',
  '  one with ocbox snapshot delete to free a slot.',
].join('\n')

/** Topic command so `ocbox snapshot` prints usage instead of an unknown-command error. */
export default class SnapshotTopic extends Command {
  static override description = 'Take, list, restore and delete Session snapshots'
  static override flags = {}

  async run(): Promise<void> {
    this.log(USAGE)
  }
}

/** Output, authentication and project flags shared by the snapshot commands. */
export const snapshotFlags = {
  ...hostedFlags,
  project: runtimeFlags.project,
}

/**
 * One user snapshot as the hosted route publishes it. `sizeBytes` is optional
 * because an older or newer service may not know the size yet.
 */
export const SessionSnapshotSchema = z.strictObject({
  id: z.string().min(1).max(256),
  createdAt: z.iso.datetime({ offset: true }),
  sizeBytes: z.number().int().min(0).optional(),
})
export type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>

export const SessionSnapshotListSchema = z.strictObject({
  snapshots: z.array(SessionSnapshotSchema),
})
export type SessionSnapshotList = z.infer<typeof SessionSnapshotListSchema>

/**
 * Names the snapshot a save created. The snapshot routes do not return the new
 * id from the Operation, so the id is learned by diffing the box's list before
 * and after the wait. Two new ids (parallel saves) are ambiguous; none means
 * the list could not be refreshed. `id` stays null in those cases and the
 * printed message says the id could not be determined.
 */
export interface SavedSnapshot {
  readonly id: string | null
  /** Why `id` is null: another save landed too, or the list could not be read. */
  readonly undetermined?: 'ambiguous' | 'unverified' | undefined
}

/** Snapshot ids present in `after` that `before` did not hold, in list order. */
export function appearedSnapshotIds(
  before: readonly string[],
  after: readonly string[],
): readonly string[] {
  const known = new Set(before)
  return after.filter((id) => !known.has(id))
}

/** The human suffix naming the new snapshot, or why it cannot be named. */
export function savedSnapshotText(saved: SavedSnapshot): string {
  if (saved.id !== null) return `snapshot ${saved.id}`
  return saved.undetermined === 'ambiguous'
    ? 'the new snapshot id could not be determined (another snapshot appeared at the same time)'
    : 'the new snapshot id could not be determined'
}

/** The Operation fields the snapshot commands read, from either wire schema. */
export interface SnapshotOperationError {
  readonly code: string
  readonly message: string
  readonly reasonCode?: string | undefined
  readonly nextStep?: string | undefined
  readonly limitName?: string | undefined
  readonly limitValue?: number | undefined
  readonly retryAfterSeconds?: number | undefined
}

export interface SnapshotOperation {
  readonly id: string
  readonly state: 'pending' | 'running' | 'succeeded' | 'cancelled' | 'failed'
  readonly requestId: string
  readonly error: SnapshotOperationError | null
}

function amount(bytes: number): string {
  if (bytes >= 1024 ** 3) {
    const gib = bytes / 1024 ** 3
    return `${Number.isInteger(gib) ? gib : gib.toFixed(1)} GiB`
  }
  if (bytes >= 1024 ** 2) {
    const mib = bytes / 1024 ** 2
    return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB`
  }
  if (bytes >= 1024) {
    const kib = bytes / 1024
    return `${Number.isInteger(kib) ? kib : kib.toFixed(1)} KiB`
  }
  return `${bytes} B`
}

/** One line per snapshot: id, creation time, and size when the service knows it. */
export function snapshotLine(snapshot: SessionSnapshot): string {
  const size = snapshot.sizeBytes === undefined ? '' : `  ${amount(snapshot.sizeBytes)}`
  return `${snapshot.id}  ${snapshot.createdAt}${size}`
}

/** Human list, in the order the hosted route returns it (newest first). */
export function snapshotListLine(snapshots: readonly SessionSnapshot[]): string {
  return snapshots.length === 0 ? 'No snapshots' : snapshots.map(snapshotLine).join('\n')
}

/**
 * Resolves `[<box>]` the same way stop, exec and `session get` resolve the
 * selected Session: through the lifecycle's one resolver, so a local
 * UUID/ULID, a hosted `ses_` ID and a hosted `bnd_` box ID all work. A `ses_`
 * ID passes through untouched (the MCP snapshot tools take exactly that). The
 * resolver adopts an unknown hosted box into local state, then the provider's
 * login-scoped mapping turns the local Session into the hosted ID the snapshot
 * routes take; only a fake-provider Session without a mapping keeps its local
 * ID.
 */
export function resolveSnapshotSession(
  flags: RuntimeFlags,
  box: string | undefined,
  signal?: AbortSignal,
): Promise<string> {
  return resolveHostedSessionRef(flags, box, signal)
}

/**
 * The API's session-not-found reason, whichever spelling a route used. The
 * snapshot routes and the MCP tools name the same cause; the CLI prints the
 * session spelling so save, list, restore and delete agree.
 */
function snapshotReasonCode(reasonCode: string | undefined): string | undefined {
  return reasonCode === 'api_resource_not_found' ? 'api_session_not_found' : reasonCode
}

/**
 * Maps a refused snapshot request with the same reason and next step a direct
 * command prints. The rewrite happens before the message is built, so a
 * `snapshot_limit_reached` refusal names `ocbox snapshot delete` in both the
 * message and the next step, even when the API embedded its next step in the
 * message.
 */
function throwSnapshotFailure(operation: string, response: ApiResult<unknown>): never {
  const envelope = envelopeOf(response.body)
  const reasonCode = snapshotReasonCode(envelope.reasonCode)
  throw mapApiFailureToOcboxError({
    operation,
    requestId: response.requestId ?? envelope.requestId ?? null,
    responseRequestId: envelope.requestId ?? response.requestId ?? null,
    retryAfterSeconds: envelope.retryAfterSeconds ?? null,
    serverCode: envelope.code,
    serverMessage: snapshotText(reasonCode, envelope.message),
    reason: envelope.reason,
    reasonCode,
    nextStep: snapshotText(reasonCode, envelope.nextStep),
    limitName: envelope.limitName,
    limitValue: envelope.limitValue,
    notFoundCode: 'SANDBOX_NOT_FOUND',
    status: response.status,
  })
}

function operationOf(
  api: OcboxApiClient,
  operation: string,
  response: ApiResult<unknown>,
): SnapshotOperation {
  if (response.status !== 202) throwSnapshotFailure(operation, response)
  const { resource } = parseHostedResponse(
    api,
    operation,
    response,
    [202],
    HostedOperationSchema,
    'operation',
  )
  return resource as SnapshotOperation
}

/** Starts snapshot_create and returns its durable Operation. */
export async function createSnapshotOperation(
  api: OcboxApiClient,
  sessionId: string,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<SnapshotOperation> {
  const response = await api.createSnapshot(sessionId, idempotencyKey, signal)
  return operationOf(api, 'snapshot.create', response)
}

/** Starts snapshot_restore and returns its durable Operation. */
export async function restoreSnapshotOperation(
  api: OcboxApiClient,
  sessionId: string,
  snapshotId: string,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<SnapshotOperation> {
  const response = await api.restoreSnapshot(sessionId, snapshotId, idempotencyKey, signal)
  return operationOf(api, 'snapshot.restore', response)
}

/** Starts snapshot_delete and returns its durable Operation. */
export async function deleteSnapshotOperation(
  api: OcboxApiClient,
  sessionId: string,
  snapshotId: string,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<SnapshotOperation> {
  const response = await api.deleteSnapshot(sessionId, snapshotId, idempotencyKey, signal)
  return operationOf(api, 'snapshot.delete', response)
}

/** Reads the snapshots one box keeps. */
export async function listSnapshots(
  api: OcboxApiClient,
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionSnapshotList> {
  const response = await api.listSnapshots(sessionId, signal)
  if (response.status !== 200) throwSnapshotFailure('snapshot.list', response)
  const { resource } = parseHostedResponse(
    api,
    'snapshot.list',
    response,
    [200],
    SessionSnapshotListSchema,
    'snapshot list',
  )
  return resource
}

/** Names the CLI command that frees a slot or lists snapshots in API text. */
function snapshotText(reasonCode: string | undefined, text: string | undefined) {
  if (text === undefined) return undefined
  if (reasonCode === 'snapshot_limit_reached')
    return text.replaceAll('snapshot_delete', '`ocbox snapshot delete`')
  if (reasonCode === 'snapshot_not_found')
    return text.replaceAll('snapshot_list', '`ocbox snapshot list`')
  return text
}

/**
 * Waits for a snapshot Operation and turns a terminal failure into the same
 * mapped error a direct refusal produces, keeping the API reason and next step.
 */
export async function waitForSnapshotOperation(
  api: OcboxApiClient,
  operationId: string,
  signal?: AbortSignal,
): Promise<SnapshotOperation> {
  const { operation } = await waitForHostedOperation(api, operationId, {
    returnTerminalFailure: true,
    ...(signal === undefined ? {} : { signal }),
  })
  if (operation.state === 'succeeded') return operation as SnapshotOperation
  if (operation.state === 'cancelled') {
    throw new OcboxError({
      code: 'OPERATION_CANCELLED',
      message: 'The snapshot operation was cancelled',
      requestId: toRequestId(operation.requestId),
    })
  }
  const failure = operation.error
  const reasonCode = snapshotReasonCode(failure?.reasonCode)
  throw mapApiFailureToOcboxError({
    operation: 'snapshot',
    requestId: operation.requestId,
    responseRequestId: operation.requestId,
    serverCode: failure?.code,
    serverMessage: snapshotText(reasonCode, failure?.message),
    reasonCode,
    nextStep: snapshotText(reasonCode, failure?.nextStep),
    limitName: failure?.limitName,
    limitValue: failure?.limitValue,
    retryAfterSeconds: failure?.retryAfterSeconds ?? null,
    status: 422,
  })
}
