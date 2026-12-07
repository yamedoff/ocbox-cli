import { randomUUID } from 'node:crypto'
import type { OcboxApiClient } from '../../api/client/client.js'
import type { ApiResult, CreateSessionRequest } from '../../api/generated/client.js'
import {
  envelopeOf,
  mapApiFailureToOcboxError,
  toRequestId,
  withRefusalEnvelope,
} from '../../api/client/errors.js'
import type { Operation as HostedOperation } from '../../api/generated/client.js'
import { type Sandbox, SandboxSchema } from '../../domain/entities.js'
import type {
  ExecEvent,
  ExecHandle,
  ExecRequest,
  ExecResult,
  Execution,
} from '../../domain/execution.js'
import {
  type ExecutionId,
  ExecutionIdSchema,
  type ProjectId,
  ProjectIdSchema,
  ProviderSandboxIdSchema,
  type RequestId,
  RequestIdSchema,
  type SandboxId,
  SandboxIdSchema,
  type SessionId,
  SessionIdSchema,
} from '../../domain/ids.js'
import { ProviderLifecycleObservationSchema } from '../../domain/lifecycle.js'
import {
  type Operation,
  type OperationAction,
  type OperationContext,
  OperationSchema,
  type RequestContext,
} from '../../domain/operation.js'
import type { RequestedEffectiveSpec, SandboxSpec } from '../../domain/spec.js'
import { SandboxSpecSchema } from '../../domain/spec.js'
import { UtcTimestampSchema } from '../../domain/timestamps.js'
import { OcboxError } from '../../errors/index.js'
import {
  type CancellationResult,
  executionError,
  waitForCancellation,
} from '../../lifecycle/cancellation.js'
import type { HostedCreateBody, HostedSandboxMapping } from '../../lifecycle/schema.js'
import { HostedCreateBodySchema } from '../../lifecycle/schema.js'
import type { LifecycleStore } from '../../lifecycle/store.js'
import { shellJoinArgv } from '../../platform/shell-quote.js'
import type { ProviderCapabilities } from '../contract/capabilities.js'
import type { ProviderFiles } from '../contract/files.js'
import type {
  CreatePreviewRequest,
  Preview,
  ProviderPreviews,
  RevokePreviewRequest,
} from '../contract/preview.js'
import type {
  CancelExecutionRequest,
  CreateSandboxRequest,
  GetSandboxRequest,
  HostedCreateReplay,
  LifecycleMutationRequest,
  ListSandboxesRequest,
  ProviderExecution,
  SandboxMutationResult,
  SandboxProvider,
} from '../contract/provider.js'
import type { ApplySourceRequest, ApplySourceResult, ProviderSource } from '../contract/source.js'
import { collectExecutionEvents, ExecEventRenumberer, toExecResult } from './executions.js'
import { assertOwnedSession, resolvePrimaryBinding } from './mapping.js'
import type { HostedSessionCache } from './session-cache.js'
import { createCasTransport } from './cas.js'
import {
  DEFAULT_CREATE_POLL_MAX_MILLISECONDS,
  DEFAULT_CREATE_POLL_MILLISECONDS,
  nextHealthyPollMilliseconds,
  MemoryOperationCheckpointStore,
  type OperationCheckpointDurability,
  type OperationCheckpointStore,
  waitForHostedOperation,
  type WaitOperationOptions,
} from './operations.js'
import {
  admissionError,
  assertHostedMemoryMib,
  friendlyAdmissionFailure,
  hostedField,
  hostedSpecFields,
  requestedSpecMatches,
  sizeRefusalError,
  type HostedRequestedSpec,
} from './requested-spec.js'
import {
  Deadline,
  parseRetryAfterSeconds,
  resolvePollDelayMilliseconds,
  sleepWithSignal,
} from './retry.js'
import {
  type HostedExecutionEvent,
  type HostedSession,
  HostedExecutionSchema,
  HostedSessionSchema,
  isTerminalExecutionState,
} from './wire.js'

const HOSTED_CAPABILITIES: ProviderCapabilities = {
  runtimeClasses: ['container'],
  lifecycle: {
    preservesFilesystemOnStop: true,
    supportsMemoryPause: false,
    supportsArchive: false,
  },
  execution: { streaming: true, cancellation: true },
  files: {
    read: false,
    write: false,
    list: false,
    stat: false,
    makeDirectory: false,
    remove: false,
    move: false,
    checksum: false,
  },
  previews: { supported: false, authenticated: false, http: false, websocket: false },
  egressModes: ['open', 'restricted', 'blocked'],
  metadataSearch: true,
  secretExposureModes: ['unsupported'],
  limits: {
    maxCpuMillicores: null,
    maxMemoryBytes: null,
    maxDiskBytes: null,
    maxExecutionMilliseconds: 3_600_000,
    maxFileBytes: null,
    maxConcurrentExecutions: null,
    maxSandboxes: null,
    maxSandboxesPerSession: 1,
  },
}

/**
 * The agent adapters route their own calls through `ocbox exec` with these
 * recursion markers. They are not user options, and the hosted API cannot carry
 * an execution environment, so they are dropped instead of refusing every
 * adapter-routed command.
 */
const ADAPTER_OWNED_ENVIRONMENT = new Set([
  'OCBOX_AGENT_ADAPTER',
  'OCBOX_AGENT_ROUTED',
  'OCBOX_CODEX_ADAPTER',
  'OCBOX_CODEX_ADAPTER_ACTIVE',
  'OCBOX_CODEX_SESSION_ID',
])

const DEFAULT_EXECUTION_WAIT_MILLISECONDS = 5 * 60_000
const EXECUTION_DEADLINE_GRACE_MILLISECONDS = 30_000

/**
 * Binds the local event-collection deadline to the caller's requested timeout
 * (plus a bounded grace) instead of a fixed ceiling, falling back to the
 * provider's advertised maximum when no timeout was requested. The grace
 * covers provider-side scheduling and result propagation so a legitimately
 * long command is never cut off while it is still running.
 */
export function executionWaitDeadlineMilliseconds(
  requestedTimeoutMilliseconds: number | null,
  advertisedMaximumMilliseconds: number | null,
): number {
  const base =
    requestedTimeoutMilliseconds ??
    advertisedMaximumMilliseconds ??
    DEFAULT_EXECUTION_WAIT_MILLISECONDS
  return base + EXECUTION_DEADLINE_GRACE_MILLISECONDS
}

type SandboxRecord = HostedSandboxMapping

/**
 * Whether two snapshots are the same record, not merely the same local id.
 * The migration compares the exact value it verified against the one it is
 * about to move, so a replacement written while the hosted read was in flight
 * is never imported or deleted in place of the record that was proved.
 */
function sameRecord(left: SandboxRecord, right: SandboxRecord): boolean {
  return (
    left.localId === right.localId &&
    left.localSessionId === right.localSessionId &&
    left.localProjectId === right.localProjectId &&
    left.hostedSessionId === right.hostedSessionId &&
    left.hostedSandboxId === right.hostedSandboxId &&
    left.createdAt === right.createdAt &&
    left.updatedAt === right.updatedAt &&
    left.deleted === right.deleted &&
    left.stale === right.stale
  )
}

/** Builds a live mapping record, so every write has the same shape. */
function recordFor(input: {
  readonly createdAt: string
  readonly hostedSandboxId?: string | undefined
  readonly hostedSessionId: string
  readonly localId: string
  readonly localProjectId: ProjectId
  readonly localSessionId: string
  readonly spec: SandboxSpec
  readonly updatedAt: string
}): SandboxRecord {
  return {
    deleted: false,
    stale: false,
    createdAt: input.createdAt,
    hostedSessionId: input.hostedSessionId,
    ...(input.hostedSandboxId === undefined ? {} : { hostedSandboxId: input.hostedSandboxId }),
    localId: SandboxIdSchema.parse(input.localId),
    localProjectId: input.localProjectId,
    localSessionId: SessionIdSchema.parse(input.localSessionId),
    spec: input.spec,
    updatedAt: input.updatedAt,
  }
}

export interface OcboxProviderOptions {
  readonly requestedSpec?: HostedRequestedSpec | undefined
  readonly mappingScope?: (() => Promise<string>) | undefined
  /**
   * The mapping key an earlier CLI version wrote for this same login
   * generation, when it hashed volatile metadata timestamps into the scope.
   * The provider reads it once, before its first mapping read, and moves those
   * records into the current scope so an upgrade never strands a running box.
   * The callback must return a key that names this account and project only.
   */
  readonly legacyMappingScope?: (() => Promise<string | undefined>) | undefined
  readonly api: OcboxApiClient
  readonly hostedProjectId: string
  readonly now?: (() => string) | undefined
  readonly createId?: (() => string) | undefined
  /**
   * Durable operation checkpoint store used by lifecycle waits. Supplying one
   * alone does not claim restart recovery; a caller must also declare
   * `checkpointDurability: 'durable'`. When omitted the provider uses a
   * process-local in-memory store and reports `ephemeral`.
   */
  readonly checkpointStore?: OperationCheckpointStore | undefined
  readonly checkpointDurability?: OperationCheckpointDurability | undefined
  readonly waitOptions?: WaitOperationOptions | undefined
  /**
   * Cross-process warm session cache used only by the execution path. Lifecycle
   * mutations still read the hosted Session directly so a stop/destroy sees the
   * server's current state.
   */
  readonly sessionCache?: HostedSessionCache | undefined
}

/**
 * How long one command may reuse the hosted Session it already read before
 * `ocbox exec` starts. This removes the second `GET /v1/sessions/{id}` that the
 * execution target and the execution start used to make back-to-back. The
 * cross-process daemon has its own, longer lifetime.
 */
const EXECUTION_SESSION_CACHE_MILLISECONDS = 30_000

const REFUSAL_DETAIL_KEYS = ['reason', 'reasonCode', 'nextStep', 'limitName', 'limitValue'] as const

/**
 * Keeps a refusal whose envelope already names the limit and next step; the
 * generic admission rewrite only replaces bare provider codes.
 */
function preserveRefusalEnvelope(error: unknown): never {
  if (error instanceof OcboxError) {
    const details = error.details
    if (details !== undefined && REFUSAL_DETAIL_KEYS.some((key) => key in details)) throw error
  }
  return friendlyAdmissionFailure(error)
}

function notFoundSandbox(requestId: RequestId): OcboxError {
  return new OcboxError({
    code: 'SANDBOX_NOT_FOUND',
    message: 'The requested sandbox was not found',
    requestId,
  })
}

function unsupported(requestId: RequestId, capability: string): OcboxError {
  return new OcboxError({
    code: 'CAPABILITY_UNSUPPORTED',
    message: `The hosted provider does not support ${capability}`,
    requestId,
    details: { capability },
  })
}

const HOSTED_SECRET_REFERENCE_PREFIX = 'ocbox:'

/**
 * The stored create body in the generated request's shape. The body is rebuilt
 * field by field so an absent optional never travels as an explicit
 * `undefined`; every present value is sent exactly as it was stored.
 */
function wireCreateBody(body: HostedCreateBody): CreateSessionRequest {
  const spec = body.requestedSpec
  return {
    ...(spec === undefined
      ? {}
      : {
          requestedSpec: {
            ...(spec.lifetimeSeconds === undefined
              ? {}
              : { lifetimeSeconds: spec.lifetimeSeconds }),
            ...(spec.gpuType === undefined ? {} : { gpuType: spec.gpuType }),
            ...(spec.gpuCount === undefined ? {} : { gpuCount: spec.gpuCount }),
            ...(spec.sizeId === undefined ? {} : { sizeId: spec.sizeId }),
            ...(spec.diskGib === undefined ? {} : { diskGib: spec.diskGib }),
            ...(spec.cpu === undefined ? {} : { cpu: spec.cpu }),
            ...(spec.image === undefined ? {} : { image: spec.image }),
            ...(spec.memory === undefined ? {} : { memory: spec.memory }),
            ...(spec.region === undefined ? {} : { region: spec.region }),
            ...(spec.runtime === undefined ? {} : { runtime: spec.runtime }),
          },
        }),
    ...(body.secretReferenceIds === undefined
      ? {}
      : { secretReferenceIds: body.secretReferenceIds }),
  }
}

/**
 * Hosted session create takes the server's raw secret reference ids. The
 * canonical spec stores them as non-secret `ocbox:` locators, so unwrap only
 * those references and never forward another namespace as a hosted id.
 */
function hostedSecretReferenceIds(specification: SandboxSpec): readonly string[] {
  return specification.environment.secretReferenceIds
    .filter((reference) => reference.startsWith(HOSTED_SECRET_REFERENCE_PREFIX))
    .map((reference) => reference.slice(HOSTED_SECRET_REFERENCE_PREFIX.length))
}

/**
 * The one command string the hosted create route takes. The route carries a
 * shell string, not argv, so a structured argv is joined into one here. The
 * join is the inverse of a POSIX shell's word split: a plain word is emitted
 * bare and anything else is single-quoted, so `['echo', 'hi']` becomes
 * `echo hi` (the literal a deployment allowlist names) rather than
 * `'echo' 'hi'`, while `['echo', 'two words']` stays two arguments. Position
 * zero is the command word, so an assignment-shaped or reserved word there is
 * quoted: `['FOO=bar', 'echo']` must try to execute `FOO=bar`, not assign it
 * and run `echo`. Explicit shell mode is already a command string and passes
 * through unchanged.
 */
function commandString(request: ExecRequest): string {
  if (request.command.mode === 'shell') return request.command.shell
  return shellJoinArgv(request.command.argv)
}

/**
 * Builds the observed specification from the server's Session answer. A
 * complete domain spec is used unchanged. Otherwise the public scalar fields
 * (cpu, memory, region, image when known) from the observed spec, then from
 * the Session's requested spec, are applied over the request to form the full
 * contract; an answer that reports none of them stays unobserved. Fields the
 * host does not report are not presented as observed by the host.
 */
function hostedEffectiveSpec(
  requested: SandboxSpec,
  effectiveSpec: Readonly<Record<string, unknown>> | null,
  requestedSpec: Readonly<Record<string, unknown>> | null,
): SandboxSpec | null {
  if (effectiveSpec !== null) {
    const complete = SandboxSpecSchema.safeParse(effectiveSpec)
    if (complete.success) return complete.data
  }
  const sources =
    effectiveSpec === null
      ? requestedSpec === null
        ? []
        : [requestedSpec]
      : requestedSpec === null
        ? [effectiveSpec]
        : [effectiveSpec, requestedSpec]
  const merged: SandboxSpec = { ...requested }
  let observed = false
  const cpu = hostedField(sources, 'cpu', hostedSpecFields.cpu)
  if (cpu !== null) {
    merged.cpu = { millicores: cpu }
    observed = true
  }
  const memory = hostedField(sources, 'memory', hostedSpecFields.memory)
  if (memory !== null) {
    merged.memory = { bytes: memory }
    observed = true
  }
  const image = hostedField(sources, 'image', hostedSpecFields.image)
  if (image !== null) {
    merged.image = image
    observed = true
  }
  const region = hostedField(sources, 'region', hostedSpecFields.region)
  if (region !== null) {
    merged.region = region
    observed = true
  }
  if (!observed) return null
  const parsed = SandboxSpecSchema.safeParse(merged)
  return parsed.success ? parsed.data : null
}

/**
 * Maps the hosted Session's observed specification onto the domain's
 * requested/effective pair.
 *
 * The Session answer is the only source of hosted truth. The observed
 * `effectiveSpec` is preferred; when it is sparse, the Session's `requestedSpec`
 * (the server's record of the box it provisioned) fills the public scalar
 * fields, so a real box no longer falls back to the CLI's offline defaults. The
 * locally persisted request is never promoted as observed. An answer that
 * reports no public field stays `effective: null` (unknown/unobserved). An
 * omitted image or region is a server default, not a local placeholder, so the
 * server value also replaces the local placeholder in the requested view.
 * Explicit shell execution with an unobserved OS is left to the remote
 * executor; a known non-Linux OS is rejected before dispatch.
 * `effectiveObservedAt` records the host's observation clock (the same clock as
 * the Sandbox lifetime) so the domain timestamp invariant holds without
 * trusting a cross-service clock; provider identity, bindings, and
 * raw/normalized state are untouched.
 */
function hostedSpecification(
  requested: SandboxSpec,
  effectiveSpec: Readonly<Record<string, unknown>> | null,
  observedAt: string,
  requestedSpec: HostedRequestedSpec | undefined,
  sessionRequestedSpec: Readonly<Record<string, unknown>> | null,
): RequestedEffectiveSpec {
  if (effectiveSpec === null && sessionRequestedSpec === null) {
    return { effective: null, effectiveObservedAt: null, requested }
  }
  const effective = hostedEffectiveSpec(requested, effectiveSpec, sessionRequestedSpec)
  if (effective === null) {
    return { effective: null, effectiveObservedAt: null, requested }
  }
  const serverImage = hostedField(
    sessionRequestedSpec === null ? [] : [sessionRequestedSpec],
    'image',
    hostedSpecFields.image,
  )
  const serverRegion = hostedField(
    sessionRequestedSpec === null ? [] : [sessionRequestedSpec],
    'region',
    hostedSpecFields.region,
  )
  const requestedWithDefaults = {
    ...requested,
    ...(serverImage !== null
      ? { image: serverImage }
      : requestedSpec?.image === undefined
        ? { image: effective.image }
        : {}),
    ...(serverRegion !== null
      ? { region: serverRegion }
      : requestedSpec?.region === undefined
        ? { region: effective.region }
        : {}),
  }
  return {
    effective,
    effectiveObservedAt: UtcTimestampSchema.parse(observedAt),
    requested: requestedWithDefaults,
  }
}

/**
 * Minimal single-consumer async channel. The hosted provider returns an
 * `ExecHandle` before the command completes, so event collection runs in the
 * background and streams each renumbered event to the awaiting consumer. A
 * cancellation or collection failure is surfaced to the consumer as a throw.
 */
class ExecEventQueue {
  readonly #items: ExecEvent[] = []
  readonly #waiters: Array<() => void> = []
  #closed = false
  #failed = false
  #failure: unknown

  push(event: ExecEvent): void {
    if (this.#closed) return
    this.#items.push(event)
    this.#wake()
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#wake()
  }

  fail(error: unknown): void {
    if (this.#closed) return
    this.#failed = true
    this.#failure = error
    this.#closed = true
    this.#wake()
  }

  async *drain(): AsyncGenerator<ExecEvent> {
    for (;;) {
      while (this.#items.length > 0) {
        yield this.#items.shift() as ExecEvent
      }
      if (this.#closed) {
        if (this.#failed) throw this.#failure
        return
      }
      await new Promise<void>((resolve) => {
        this.#waiters.push(resolve)
      })
    }
  }

  #wake(): void {
    while (this.#waiters.length > 0) {
      this.#waiters.shift()?.()
    }
  }
}

/** Hosted `ocbox` provider over the pinned `/v1` contract. */
export class OcboxSandboxProvider implements SandboxProvider {
  readonly name = 'ocbox'
  readonly #waitOptions: WaitOperationOptions
  readonly #requestedSpec: HostedRequestedSpec | undefined
  readonly #api: OcboxApiClient
  readonly #hostedProjectId: string
  readonly #now: () => string
  readonly #createId: () => string
  readonly #checkpointStore: OperationCheckpointStore
  readonly checkpointDurability: OperationCheckpointDurability
  #pinnedMappingScope: string | undefined
  #lifecycleStore: LifecycleStore | undefined
  readonly #mappingScope: (() => Promise<string>) | undefined
  readonly #legacyMappingScope: (() => Promise<string | undefined>) | undefined
  #legacyMigration: Promise<void> | undefined
  readonly #sessionCache: HostedSessionCache | undefined
  readonly #sandboxes = new Map<string, SandboxRecord>()
  readonly #executionSessions = new Map<
    string,
    { readonly observedAt: number; readonly session: HostedSession }
  >()
  readonly #sessionReads = new Map<string, Promise<HostedSession>>()
  readonly #executions = new Map<
    string,
    {
      controller: AbortController
      hostedId: string
      localSessionId: string
      localSandboxId: string
    }
  >()

  constructor(options: OcboxProviderOptions) {
    if (options.hostedProjectId.trim().length === 0) {
      throw new TypeError('The hosted project ID must be a non-empty string')
    }
    const checkpointDurability = options.checkpointDurability ?? 'ephemeral'
    if (checkpointDurability === 'durable' && options.checkpointStore === undefined) {
      throw new TypeError('A durable operation checkpoint policy requires a checkpoint store')
    }
    this.#waitOptions = {
      ...options.waitOptions,
      // Every lifecycle wait asks quickly at first and back to the ceiling:
      // the create path was where the fixed cadence cost the most (about 63
      // serial polls), and the other waits gain the same early answer.
      healthyPollMilliseconds:
        options.waitOptions?.healthyPollMilliseconds ?? DEFAULT_CREATE_POLL_MILLISECONDS,
      healthyPollMaxMilliseconds:
        options.waitOptions?.healthyPollMaxMilliseconds ?? DEFAULT_CREATE_POLL_MAX_MILLISECONDS,
    }
    this.#requestedSpec = options.requestedSpec
    this.#mappingScope = options.mappingScope
    this.#legacyMappingScope = options.legacyMappingScope
    this.#api = options.api
    this.#hostedProjectId = options.hostedProjectId
    this.#now = options.now ?? (() => new Date().toISOString())
    this.#createId = options.createId ?? randomUUID
    this.#checkpointStore = options.checkpointStore ?? new MemoryOperationCheckpointStore()
    this.checkpointDurability = checkpointDurability
    this.#sessionCache = options.sessionCache
  }

  /** The lifecycle composition root supplies its existing project repository. */
  bindLifecycleStore(store: LifecycleStore): void {
    this.#lifecycleStore = store
  }

  async #scope(): Promise<string> {
    if (this.#mappingScope === undefined) throw new TypeError('Hosted mapping scope is missing')
    const scope = await this.#mappingScope()
    if (this.#pinnedMappingScope !== undefined && scope !== this.#pinnedMappingScope) {
      throw new OcboxError({
        code: 'PROVIDER_AUTH',
        message: 'The hosted login changed during this operation; rerun the command',
        requestId: toRequestId(null),
      })
    }
    this.#pinnedMappingScope = scope
    // Every mapping read and write resolves the scope first, so migrating here
    // covers both: a write can never land beside an un-migrated legacy bucket.
    await this.#migrateLegacyMappings(scope)
    return scope
  }

  async #records(): Promise<Map<string, SandboxRecord>> {
    if (this.#mappingScope === undefined) return this.#sandboxes
    if (this.#lifecycleStore === undefined)
      throw new TypeError('Hosted mapping requires a lifecycle store')
    const scope = await this.#scope()
    const state = await this.#lifecycleStore.load()
    // The load is an await after the pinned scope was proved. Re-prove the
    // live account boundary before returning the records: a login switch
    // during the load must not let the old account's mapping satisfy the
    // lookup.
    await this.#assertScopeUnchanged(scope)
    return new Map(Object.entries(state.hostedMappings[scope] ?? {}))
  }

  /**
   * Moves the mappings an earlier CLI version wrote under a scope that hashed
   * volatile metadata timestamps into the current stable scope.
   *
   * The legacy key cannot prove ownership: origin/main hashed the issuer, the
   * fixed credential identity, the timestamps and the project, but never the
   * account, and the persisted record schema carries no owner either. Two
   * accounts on one machine therefore share the legacy key, so copying the
   * bucket on a key match would hand one account another's boxes.
   *
   * Ownership is established per record by the authoritative hosted read: the
   * current token asks for the record's Session, and only a Session this login
   * can read — the requested id, the expected project and the expected primary
   * binding — is imported. A record the server refuses, cannot be reached, or
   * answers with a different id or binding is left untouched in the legacy
   * bucket for its rightful account, and the read fails closed rather than
   * guessing.
   *
   * The commit re-reads the state under the store lock and revalidates the
   * exact record it verified: a concurrent writer that replaced the record
   * (a newer generation, another CLI, another account) wins, and the stale
   * snapshot is neither imported nor deleted. The verified account scope is
   * checked again after the last awaited read and before the commit, so a
   * login switch mid-migration aborts instead of writing one account's boxes
   * into another's scope.
   */
  async #migrateLegacyMappings(scope: string): Promise<void> {
    if (this.#legacyMappingScope === undefined) return
    if (this.#legacyMigration === undefined) {
      this.#legacyMigration = (async () => {
        const legacyScope = await this.#legacyMappingScope?.()
        if (legacyScope === undefined || legacyScope === scope) return
        if (this.#lifecycleStore === undefined)
          throw new TypeError('Hosted mapping requires a lifecycle store')
        const state = await this.#lifecycleStore.load()
        const legacy = state.hostedMappings[legacyScope]
        if (legacy === undefined) return
        const current = state.hostedMappings[scope] ?? {}
        // Each verified record is remembered with the exact snapshot the
        // hosted read proved, so the commit can tell it apart from a
        // replacement written while the read was in flight.
        const verified = new Map<SandboxId, SandboxRecord>()
        for (const record of Object.values(legacy)) {
          // A record already in the stable scope is newer state and wins.
          if (current[record.localId] !== undefined) continue
          if (!(await this.#ownsLegacyRecord(record))) continue
          verified.set(record.localId, record)
        }
        // Nothing verified: leave the bucket exactly as it is. This is the
        // common case for a second account on the same machine, whose legacy
        // key matches but whose token cannot read the first account's boxes.
        if (verified.size === 0) return
        // The commit runs under the lifecycle store's own lock, and the live
        // account boundary is re-proved there — after the lock is acquired and
        // after the file is read, in the same section that compares records
        // and writes. A check made before `update` would leave the lock wait
        // open: another process could switch the login while this one waits,
        // and the stale decision would still be applied.
        const outcome = await this.#lifecycleStore.updateGuarded(
          async () => {
            const current = await this.#liveScope()
            if (current !== scope) return { proceed: false }
            return { proceed: true, value: undefined }
          },
          (latest) => {
            const bucket = latest.hostedMappings[legacyScope]
            if (bucket === undefined) return latest
            const merged = { ...(latest.hostedMappings[scope] ?? {}) }
            const imported = new Set<SandboxId>()
            for (const [localId, snapshot] of verified) {
              const latestRecord = bucket[localId]
              // The record must still be exactly the one the hosted read
              // proved. A replacement (newer generation, another writer) is
              // not ours to import or delete; it stays where it is.
              if (latestRecord === undefined || !sameRecord(latestRecord, snapshot)) continue
              if (merged[localId] !== undefined) continue
              merged[localId] = latestRecord
              imported.add(localId)
            }
            if (imported.size === 0) return latest
            // Keep every record this login could not claim where it is, so the
            // account that owns it can still migrate it later.
            const remaining: Record<SandboxId, SandboxRecord> = {}
            for (const [localId, record] of Object.entries(bucket) as [
              SandboxId,
              SandboxRecord,
            ][]) {
              if (!imported.has(localId)) remaining[localId] = record
            }
            const hostedMappings = { ...latest.hostedMappings, [scope]: merged }
            if (Object.keys(remaining).length === 0) delete hostedMappings[legacyScope]
            else hostedMappings[legacyScope] = remaining
            return { ...latest, hostedMappings }
          },
        )
        if (!outcome.applied) {
          throw new OcboxError({
            code: 'PROVIDER_AUTH',
            message: 'The hosted login changed during this operation; rerun the command',
            requestId: toRequestId(null),
          })
        }
      })()
    }
    await this.#legacyMigration
  }

  /**
   * The live account scope, read from the caller's scope callback. Unlike
   * `#scope()` it does not pin or migrate: it is the raw current answer, used
   * to prove the boundary still holds at commit time and on the return path.
   */
  async #liveScope(): Promise<string> {
    if (this.#mappingScope === undefined) throw new TypeError('Hosted mapping scope is missing')
    return this.#mappingScope()
  }

  /**
   * Re-proves the account boundary after an awaited read. The pinned scope is
   * the one this provider already committed to; asking the caller's scope
   * callback again re-reads the live login metadata, so a switch to another
   * account is refused here instead of being written under the old scope.
   */
  async #assertScopeUnchanged(scope: string): Promise<void> {
    if (this.#mappingScope === undefined) return
    const current = await this.#liveScope()
    if (current !== scope) {
      throw new OcboxError({
        code: 'PROVIDER_AUTH',
        message: 'The hosted login changed during this operation; rerun the command',
        requestId: toRequestId(null),
      })
    }
  }

  /**
   * Whether the current login can read this legacy record's hosted Session with
   * the requested id, the expected project and the expected primary binding.
   *
   * A definitive refusal (`SANDBOX_NOT_FOUND`, `AUTH_FORBIDDEN`) says the
   * record is not this login's: it stays in the legacy bucket for its rightful
   * account. Any other failure — an unreachable service, a 5xx, a timeout —
   * proves nothing about ownership, so it propagates and the caller fails
   * closed instead of guessing. A response that names a different Session, or
   * a Session whose primary binding moved, is not this record's box either, so
   * it is left alone.
   */
  async #ownsLegacyRecord(record: SandboxRecord): Promise<boolean> {
    let session: HostedSession
    try {
      session = await this.#getOwnedSession(record.hostedSessionId)
    } catch (error) {
      if (
        error instanceof OcboxError &&
        (error.code === 'SANDBOX_NOT_FOUND' || error.code === 'AUTH_FORBIDDEN')
      ) {
        return false
      }
      throw error
    }
    // The response must name the Session that was requested. A server that
    // answers a different id proves nothing about this record, so the record
    // stays put rather than being imported on a mismatched body.
    if (session.id !== record.hostedSessionId) return false
    if (record.hostedSandboxId === undefined) return true
    const primary = resolvePrimaryBinding(session)
    return primary !== null && primary.sandboxId === record.hostedSandboxId
  }

  /**
   * The login's newest mapping for a local Session, read from the same scoped
   * records `exec`, `sync push` and `sync pull` use. A record from another
   * login scope is deliberately ignored: that hosted Session is not the one
   * this login owns. A resumed create reuses this record's local id so its
   * replay updates the one local box the earlier attempt persisted instead of
   * writing a second record for the same hosted Session.
   */
  async #newestMappingForLocalSession(localSessionId: string): Promise<SandboxRecord | undefined> {
    const records = await this.#records()
    let newest: SandboxRecord | undefined
    for (const record of records.values()) {
      if (record.deleted || record.localSessionId !== localSessionId) continue
      if (newest === undefined || record.updatedAt > newest.updatedAt) newest = record
    }
    return newest
  }

  /** The hosted Session ID the current login maps a local Session to. */
  async hostedSessionIdForLocalSession(localSessionId: string): Promise<string | undefined> {
    return (await this.#newestMappingForLocalSession(localSessionId))?.hostedSessionId
  }

  async #saveRecord(record: SandboxRecord): Promise<void> {
    if (this.#mappingScope === undefined) {
      this.#sandboxes.set(record.localId, record)
      return
    }
    if (this.#lifecycleStore === undefined)
      throw new TypeError('Hosted mapping requires a lifecycle store')
    const scope = await this.#scope()
    await this.#lifecycleStore.update((state) => ({
      ...state,
      hostedMappings: {
        ...state.hostedMappings,
        [scope]: { ...state.hostedMappings[scope], [record.localId]: record },
      },
    }))
  }

  /**
   * Claims a local record for a create's hosted Session under the state lock.
   * For a resumed create (`replay`), an existing live record for this local
   * Session wins — the earlier attempt's id, or the id a concurrent resume
   * wrote — so one create can never own two local records. Otherwise `localId`
   * is written only when it is still free; a local id another Session already
   * owns forces a fresh one, so two local Sessions never share a record.
   */
  async #claimRecord(input: {
    readonly hostedSessionId: string
    readonly localId: string
    readonly request: CreateSandboxRequest
    readonly now: string
    readonly replay: boolean
    readonly hostedSandboxId?: string | undefined
  }): Promise<SandboxRecord> {
    // Only this create's own Session counts: another local Session mapping
    // the same hosted box keeps its own record, exactly as before.
    const newestForSession = (values: Iterable<SandboxRecord>): SandboxRecord | undefined =>
      [...values]
        .filter(
          (record) =>
            input.replay &&
            !record.deleted &&
            !record.stale &&
            record.hostedSessionId === input.hostedSessionId &&
            record.localSessionId === input.request.sessionId,
        )
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0]
    const build = (localId: string): SandboxRecord =>
      recordFor({
        createdAt: input.now,
        ...(input.hostedSandboxId === undefined ? {} : { hostedSandboxId: input.hostedSandboxId }),
        hostedSessionId: input.hostedSessionId,
        localId,
        localProjectId: input.request.projectId,
        localSessionId: input.request.sessionId,
        spec: input.request.specification,
        updatedAt: input.now,
      })
    if (this.#mappingScope === undefined) {
      const existing = newestForSession(this.#sandboxes.values())
      if (existing !== undefined) return existing
      const claimed = this.#sandboxes.get(input.localId)
      const record = build(
        claimed === undefined || claimed.hostedSessionId === input.hostedSessionId
          ? input.localId
          : this.#createId(),
      )
      this.#sandboxes.set(record.localId, record)
      return record
    }
    if (this.#lifecycleStore === undefined)
      throw new TypeError('Hosted mapping requires a lifecycle store')
    const scope = await this.#scope()
    let claimedRecord: SandboxRecord | undefined
    await this.#lifecycleStore.update((state) => {
      const mappings = { ...state.hostedMappings[scope] }
      const existing = newestForSession(Object.values(mappings))
      if (existing !== undefined) {
        claimedRecord = existing
        return state
      }
      const localId = SandboxIdSchema.parse(input.localId)
      const claimed = mappings[localId]
      const record = build(
        claimed === undefined || claimed.hostedSessionId === input.hostedSessionId
          ? localId
          : SandboxIdSchema.parse(this.#createId()),
      )
      mappings[record.localId] = record
      claimedRecord = record
      return {
        ...state,
        hostedMappings: { ...state.hostedMappings, [scope]: mappings },
      }
    })
    if (claimedRecord === undefined) throw new TypeError('Hosted mapping claim was not written')
    return claimedRecord
  }

  #staleMapping(requestId: RequestId): OcboxError {
    return new OcboxError({
      code: 'SANDBOX_NOT_FOUND',
      providerCode: 'HOSTED_MAPPING_STALE',
      message:
        'The hosted sandbox mapping is stale: its hosted session no longer exists. No replacement was created.',
      requestId,
    })
  }

  async #record(localId: string, requestId: RequestId): Promise<SandboxRecord | undefined> {
    const record = (await this.#records()).get(localId)
    if (record?.stale === true) throw this.#staleMapping(requestId)
    return record
  }

  async #mappedSession(record: SandboxRecord): Promise<HostedSession> {
    try {
      return await this.#getOwnedSession(record.hostedSessionId)
    } catch (error) {
      if (!(error instanceof OcboxError) || error.code !== 'SANDBOX_NOT_FOUND') throw error
      await this.#saveRecord({ ...record, stale: true, updatedAt: this.#now() })
      throw this.#staleMapping(error.requestId)
    }
  }

  /**
   * The execution path's owned Session. Within one command the execution
   * target and the execution start share the first read; across commands an
   * available warm-session daemon serves the observation without another
   * request. A cache miss (or an absent/stale daemon) reads the API directly.
   */
  async #executionSession(record: SandboxRecord): Promise<HostedSession> {
    const now = Date.parse(this.#now())
    const cached = this.#executionSessions.get(record.hostedSessionId)
    if (cached !== undefined && now - cached.observedAt < EXECUTION_SESSION_CACHE_MILLISECONDS) {
      return cached.session
    }
    if (this.#sessionCache !== undefined) {
      const warm = await this.#sessionCache.get(record.hostedSessionId).catch(() => null)
      if (warm !== null) {
        try {
          assertOwnedSession(warm, this.#hostedProjectId)
          this.#executionSessions.set(record.hostedSessionId, { observedAt: now, session: warm })
          return warm
        } catch {
          // A foreign or malformed cached Session is ignored; read directly.
        }
      }
    }
    const inflight = this.#sessionReads.get(record.hostedSessionId)
    if (inflight !== undefined) return inflight
    const read = this.#mappedSession(record)
      .then((session) => {
        this.#executionSessions.set(record.hostedSessionId, {
          observedAt: Date.parse(this.#now()),
          session,
        })
        if (this.#sessionCache !== undefined) {
          void Promise.resolve(this.#sessionCache.remember(record.hostedSessionId, session)).catch(
            () => undefined,
          )
        }
        return session
      })
      .finally(() => {
        this.#sessionReads.delete(record.hostedSessionId)
      })
    this.#sessionReads.set(record.hostedSessionId, read)
    return read
  }

  /**
   * Reads the owned hosted Session for the warm-session daemon. This bypasses
   * the execution-path cache so a daemon refresh observes the API directly.
   */
  readHostedSession(hostedSessionId: string): Promise<HostedSession> {
    return this.#getOwnedSession(hostedSessionId)
  }

  /**
   * Resolves a hosted Session ID (`ses_…`) this login may not have a local
   * record of, such as one started through MCP or the web. The API answer is
   * authoritative: a box of another project is refused, and an unknown ID
   * surfaces the API's own not-found reason. Never creates local state.
   */
  async resolveHostedSession(hostedSessionId: string): Promise<HostedSession> {
    return this.#getOwnedSession(hostedSessionId)
  }

  /**
   * Finds the owned hosted Session whose current primary binding names a
   * hosted box ID (`bnd_…`). Box IDs are not Session IDs, so the answer comes
   * from the project's Session list rather than a guess; the newest matching
   * Session wins when a box was rebound. Never creates a Session.
   */
  async resolveHostedBox(boxId: string): Promise<HostedSession> {
    const listed = await this.#api.generated.listSessions({
      path: { projectId: this.#hostedProjectId },
    })
    const page = this.#api.assertSuccess('listSessions', listed, [200])
    const sessions = (page.body as { data: readonly HostedSession[] }).data
    const owners = sessions.filter(
      (session) =>
        session.projectId === this.#hostedProjectId &&
        session.sandboxes.some(
          (binding) => binding.sandboxId === boxId && binding.releasedAt === null,
        ),
    )
    if (owners.length === 0) {
      throw new OcboxError({
        code: 'SANDBOX_NOT_FOUND',
        message: `Box ${boxId} was not found in the configured hosted project; run \`ocbox ls\` or \`ocbox session list\` to copy an ID.`,
        requestId: toRequestId(listed.requestId),
        details: { boxId },
      })
    }
    return owners.reduce((newest, candidate) =>
      candidate.updatedAt > newest.updatedAt ? candidate : newest,
    )
  }

  /**
   * Before a failed create is deleted from local state, ask the server whether
   * a Session this login does not map exists in the project with the
   * requested spec. That is the only identity a create leaves behind when its
   * mapping was never written (a lost first response followed by a refusal
   * such as `user_active_limit`). `unknown` means the check itself failed;
   * the caller must keep its local record, because only the server can prove
   * that no box exists.
   */
  async hostedCreateEvidence(): Promise<'session-exists' | 'none' | 'unknown'> {
    try {
      const listed = await this.#api.generated.listSessions({
        path: { projectId: this.#hostedProjectId },
      })
      if (listed.status !== 200) return 'unknown'
      const sessions = (listed.body as { data?: readonly HostedSession[] }).data
      if (!Array.isArray(sessions)) return 'unknown'
      const records = await this.#records()
      const mapped = new Set(
        [...records.values()]
          .filter((record) => !record.deleted)
          .map((record) => record.hostedSessionId),
      )
      const requested = this.#requestedSpec ?? {}
      return sessions.some(
        (session) =>
          session.projectId === this.#hostedProjectId &&
          !mapped.has(session.id) &&
          requestedSpecMatches(
            { effectiveSpec: session.effectiveSpec, requestedSpec: session.requestedSpec },
            requested,
          ),
      )
        ? 'session-exists'
        : 'none'
    } catch {
      return 'unknown'
    }
  }

  /**
   * Links a hosted box this CLI has no local record of (started through MCP,
   * the web, or another machine) to a new local Session. The box is read from
   * the API first, so only a box owned by the configured hosted project is
   * adopted; a box already mapped for this login returns its existing local
   * Session instead of a second link.
   */
  async adoptHostedSession(input: {
    readonly requestId: RequestId
    readonly hostedSessionId: string
    readonly localProjectId: ProjectId
    readonly localSessionId: SessionId
    readonly specification: SandboxSpec
  }): Promise<
    | { readonly kind: 'existing'; readonly localSessionId: string }
    | { readonly kind: 'adopted'; readonly sandbox: Sandbox }
  > {
    const existing = [...(await this.#records()).values()].find(
      (record) =>
        !record.deleted && !record.stale && record.hostedSessionId === input.hostedSessionId,
    )
    if (existing !== undefined) {
      return { kind: 'existing', localSessionId: existing.localSessionId }
    }
    const session = await this.#getOwnedSession(input.hostedSessionId)
    const primary = resolvePrimaryBinding(session)
    if (primary === null || primary.state === 'destroyed') {
      throw new OcboxError({
        code: 'INVALID_STATE',
        message: `Box ${input.hostedSessionId} has no machine to use (it may be destroyed); run \`ocbox start --new\` for a new box`,
        providerCode: 'MISSING_PRIMARY_BINDING',
        requestId: input.requestId,
      })
    }
    const now = this.#now()
    const record: SandboxRecord = {
      deleted: false,
      stale: false,
      createdAt: now,
      hostedSandboxId: primary.sandboxId,
      hostedSessionId: session.id,
      localId: SandboxIdSchema.parse(this.#createId()),
      localProjectId: input.localProjectId,
      localSessionId: input.localSessionId,
      spec: input.specification,
      updatedAt: now,
    }
    await this.#saveRecord(record)
    return {
      kind: 'adopted',
      sandbox: this.#sandboxOf(record, primary.state, now, input.specification, session),
    }
  }

  /** Test seam: seed a sandbox mapping without a network round-trip. */
  seedForTests(record: {
    localId: string
    localSessionId: string
    localProjectId: string
    hostedSessionId: string
    hostedSandboxId: string
    spec: SandboxSpec
  }): void {
    const now = this.#now()
    this.#sandboxes.set(record.localId, {
      deleted: false,
      stale: false,
      createdAt: now,
      hostedSandboxId: record.hostedSandboxId,
      hostedSessionId: record.hostedSessionId,
      localId: SandboxIdSchema.parse(record.localId),
      localProjectId: ProjectIdSchema.parse(record.localProjectId),
      localSessionId: SessionIdSchema.parse(record.localSessionId),
      spec: record.spec,
      updatedAt: now,
    })
  }

  /** Resolve source sync v2 through the owned running mapping. */
  async sourceCasTransport(sandboxId: string, signal?: AbortSignal) {
    const requestId = toRequestId(null)
    const record = await this.#record(sandboxId, requestId)
    if (record === undefined || record.deleted) throw notFoundSandbox(requestId)
    const owned = await this.#mappedSession(record)
    const primary = resolvePrimaryBinding(owned)
    if (
      primary === null ||
      primary.sandboxId !== record.hostedSandboxId ||
      primary.state !== 'running'
    ) {
      throw new OcboxError({
        code: 'INVALID_STATE',
        message: 'Source sync requires a running mapped sandbox; run ocbox start',
        requestId,
      })
    }
    return createCasTransport(this.#api, record.hostedSessionId, signal)
  }

  readonly exec: ProviderExecution = {
    execute: (context: OperationContext, request: ExecRequest): Promise<ExecHandle> =>
      this.#execute(context, request),
    cancel: (context: OperationContext, request: CancelExecutionRequest): Promise<Operation> =>
      this.#cancelExecution(context, request),
  }

  readonly files: ProviderFiles = {
    read: (context) => Promise.reject(unsupported(context.requestId, 'files_read')),
    write: (context) => Promise.reject(unsupported(context.requestId, 'files_write')),
    list: (context) => Promise.reject(unsupported(context.requestId, 'files_list')),
    stat: (context) => Promise.reject(unsupported(context.requestId, 'files_stat')),
    checksum: (context) => Promise.reject(unsupported(context.requestId, 'files_checksum')),
    makeDirectory: (context) =>
      Promise.reject(unsupported(context.requestId, 'files_make_directory')),
    remove: (context) => Promise.reject(unsupported(context.requestId, 'files_remove')),
    move: (context) => Promise.reject(unsupported(context.requestId, 'files_move')),
  }

  readonly source: ProviderSource = {
    apply: (context: OperationContext, request: ApplySourceRequest): Promise<ApplySourceResult> =>
      this.#applySource(context, request),
  }

  /** The hosted contract publishes no preview operation; every call is refused locally. */
  readonly previews: ProviderPreviews = {
    create: (context: OperationContext, request: CreatePreviewRequest): Promise<Preview> =>
      this.#unsupportedPreview(context, request),
    revoke: (context: OperationContext, request: RevokePreviewRequest): Promise<Operation> =>
      this.#unsupportedPreview(context, request),
  }

  /** The hosted contract publishes no preview operation; every call is refused locally. */
  #unsupportedPreview(
    context: OperationContext,
    _request: CreatePreviewRequest | RevokePreviewRequest,
  ): Promise<never> {
    return Promise.reject(unsupported(context.requestId, 'preview'))
  }

  capabilities(_context: RequestContext): Promise<ProviderCapabilities> {
    return Promise.resolve(HOSTED_CAPABILITIES)
  }

  /**
   * The hosted create request this provider sends, in the contract's units.
   * `create` sends exactly this object, and the lifecycle persists it so a
   * resumed create can replay the first request byte for byte: the hosted
   * service treats one key with two different bodies as a conflict, so a
   * rebuilt body (after a config or flag change) can never resume a create.
   */
  hostedCreateRequestBody(specification: SandboxSpec): HostedCreateBody {
    // Refused here, before anything is sent or stored, so a local rule can
    // never be mistaken for the service's answer about a create key.
    if (this.#requestedSpec?.memory !== undefined) assertHostedMemoryMib(this.#requestedSpec.memory)
    const secretReferenceIds = hostedSecretReferenceIds(specification)
    const requested =
      this.#requestedSpec === undefined || Object.keys(this.#requestedSpec).length === 0
        ? {}
        : {
            requestedSpec: {
              ...(this.#requestedSpec.cpu === undefined
                ? {}
                : { cpu: String(this.#requestedSpec.cpu) }),
              ...(this.#requestedSpec.memory === undefined
                ? {}
                : { memory: String(this.#requestedSpec.memory) }),
              ...(this.#requestedSpec.image === undefined
                ? {}
                : { image: this.#requestedSpec.image }),
              ...(this.#requestedSpec.region === undefined
                ? {}
                : { region: this.#requestedSpec.region }),
              ...(this.#requestedSpec.runtime === undefined
                ? {}
                : { runtime: this.#requestedSpec.runtime }),
              ...(this.#requestedSpec.sizeId === undefined
                ? {}
                : { sizeId: this.#requestedSpec.sizeId }),
              ...(this.#requestedSpec.lifetimeSeconds === undefined
                ? {}
                : { lifetimeSeconds: this.#requestedSpec.lifetimeSeconds }),
            },
          }
    return HostedCreateBodySchema.parse({
      ...requested,
      ...(secretReferenceIds.length === 0 ? {} : { secretReferenceIds }),
    })
  }

  /**
   * `replay` carries the create body the lifecycle persisted on the first
   * send. Sending those exact fields under the same key lets the hosted
   * service find the journal the first send wrote — or its stored refusal —
   * instead of answering a same-key body mismatch with 409.
   */
  async create(
    context: OperationContext,
    request: CreateSandboxRequest,
    replay?: HostedCreateReplay,
  ): Promise<SandboxMutationResult> {
    await this.#records()
    await this.#assertProject(context.requestId)
    // The memory rule lives in `hostedCreateRequestBody`, which runs only when
    // a body must be built. A replay sends the stored first body, so today's
    // config can never turn a valid key into a local refusal.
    // Every send past the first resumes a create whose box may already exist,
    // so the mapping the earlier attempt wrote is the one this send updates.
    // Without it the replay would write a second local record for the same
    // hosted Session (the `#createId()` below mints one per call), and a later
    // `ls`/`destroy` would see two local boxes for one hosted box.
    const resumed =
      replay !== undefined && replay.attempt > 1
        ? await this.#newestMappingForLocalSession(request.sessionId)
        : undefined
    // A resumed create whose earlier attempt already mapped the key's box
    // adopts that mapping instead of asking again, so a second resume can
    // never map a second box for a key whose first answer was lost after the
    // mapping was written. A mapping the API no longer holds falls through to
    // the replay, which is the authority on what the key answers.
    if (resumed !== undefined) {
      const existing = (await this.#records()).get(resumed.localId)
      if (existing !== undefined && !existing.deleted && !existing.stale) {
        let session: HostedSession | undefined
        try {
          session = await this.#getOwnedSession(existing.hostedSessionId)
        } catch (error) {
          if (!(error instanceof OcboxError) || error.code !== 'SANDBOX_NOT_FOUND') throw error
          await this.#saveRecord({ ...existing, stale: true, updatedAt: this.#now() })
        }
        if (session !== undefined) {
          // The mapped box may still be coming up: a create that lost its
          // answer after the mapping was written resumes before the first
          // primary binding exists. Report that as a pending create the same
          // way a fresh create waits, rather than reading a missing binding
          // as a stopped box (or crashing on it).
          return this.#resumeMappedCreate(context, request, existing, session, replay)
        }
      }
    }
    const body = replay?.body ?? this.hostedCreateRequestBody(request.specification)
    const created = await this.#api.generated.createSession({
      path: { projectId: this.#hostedProjectId },
      body: wireCreateBody(body),
      idempotencyKey: context.idempotencyKey,
    })
    if (created.status >= 400) {
      const envelope = envelopeOf(created.body)
      // The journal entry for this key is still being processed by the server:
      // the first send has not answered yet, so this key looks exactly like one
      // whose answer was lost. Leave it resumable and retry later.
      if (
        created.status === 409 &&
        (envelope.code === 'IDEMPOTENCY_IN_PROGRESS' ||
          envelope.reasonCode === 'api_idempotency_in_progress')
      ) {
        throw new OcboxError({
          code: 'PROVIDER_UNAVAILABLE',
          message:
            'The hosted service is still processing this create; the same create will be retried. ' +
            'Run `ocbox start` again in a moment.',
          providerCode: 'IDEMPOTENCY_IN_PROGRESS',
          requestId: toRequestId(created.requestId),
          details: { nextStep: 'ocbox start' },
        })
      }
      // Same key, different body. The hosted service keeps the first request's
      // identity, so this session can never be resumed under this key: say what
      // diverged and point at the only exact recovery left, adopting the box by
      // its server id.
      if (
        created.status === 409 &&
        (envelope.code === 'IDEMPOTENCY_CONFLICT' ||
          envelope.reasonCode === 'api_idempotency_conflict')
      ) {
        throw new OcboxError({
          code: 'OPERATION_CONFLICT',
          message:
            'The hosted service refused the create replay: this Idempotency-Key was already used ' +
            'with a different request body, so the stored create cannot be replayed. A box may ' +
            'exist for this key; list your boxes with `ocbox ls` and adopt the one this create ' +
            'made with `ocbox use ses_...`.',
          providerCode: 'IDEMPOTENCY_CONFLICT',
          requestId: toRequestId(created.requestId),
          details: { nextStep: 'ocbox use ses_...' },
        })
      }
      // `reasonCode` is the product catalogue's closed cause; `reason` only
      // carries the subset the provider enum shares. A denial the admission
      // table knows is answered from either, so its limit and next step are
      // never lost to the field the server chose.
      const denial = admissionError(
        envelope.reasonCode ?? envelope.reason ?? envelope.code,
        toRequestId(created.requestId),
      )
      if (denial) throw withRefusalEnvelope(denial, envelope)
      const refusal = sizeRefusalError(
        envelope.reasonCode,
        toRequestId(created.requestId),
        envelope,
      )
      if (refusal) throw refusal
    }
    const started = this.#assertSuccess('createSession', created, [200, 201, 202])
    const hostedOp = started.body as HostedOperation & { session?: HostedSession }
    const deadline = this.#lifecycleDeadline()
    let record: SandboxRecord | undefined
    const remember = async (session: HostedSession): Promise<void> => {
      assertOwnedSession(session, this.#hostedProjectId)
      const primary = resolvePrimaryBinding(session)
      const sandboxId = primary?.sandboxId ?? session.primarySandboxId
      const now = this.#now()
      if (record === undefined) {
        // Persist the hosted Session as soon as its ID is known: a create that
        // times out before a primary binding exists must still be destroyable.
        // The local id is claimed under the state lock, so a resume reuses the
        // earlier attempt's mapping (or the id a concurrent resume wrote)
        // instead of writing a second local record for the same hosted box.
        // The claim writes the row itself.
        record = await this.#claimRecord({
          hostedSessionId: session.id,
          ...(sandboxId === null ? {} : { hostedSandboxId: sandboxId }),
          localId: resumed?.hostedSessionId === session.id ? resumed.localId : this.#createId(),
          now,
          replay: replay !== undefined && replay.attempt > 1,
          request,
        })
        return
      }
      let next: SandboxRecord
      if (sandboxId !== null) {
        if (record.hostedSandboxId !== undefined && record.hostedSandboxId !== sandboxId) {
          throw new OcboxError({
            code: 'INVALID_STATE',
            message: 'The hosted primary binding changed during provisioning',
            providerCode: 'PRIMARY_BINDING_CHANGED',
            requestId: context.requestId,
          })
        }
        next = { ...record, hostedSandboxId: sandboxId, updatedAt: now }
      } else {
        next = { ...record, updatedAt: now }
      }
      record = next
      await this.#saveRecord(next)
    }
    const rememberId = async (sessionId: string): Promise<void> => {
      if (record !== undefined) return
      record = await this.#claimRecord({
        hostedSessionId: sessionId,
        localId: resumed?.hostedSessionId === sessionId ? resumed.localId : this.#createId(),
        now: this.#now(),
        replay: replay !== undefined && replay.attempt > 1,
        request,
      })
    }
    if (hostedOp.session !== undefined) await remember(hostedOp.session)
    else if (typeof hostedOp.sessionId === 'string') await rememberId(hostedOp.sessionId)
    if (record !== undefined)
      await this.#lastHostedOperation(record, context.operationId, hostedOp.id)
    const waited = await waitForHostedOperation(this.#api, hostedOp.id, {
      ...this.#waitOptions,
      deadlineMilliseconds: deadline.remainingMilliseconds(),
      store: this.#checkpointStore,
    }).catch(preserveRefusalEnvelope)
    const hostedSessionId = waited.operation.sessionId ?? hostedOp.sessionId
    if (!hostedSessionId || (record !== undefined && record.hostedSessionId !== hostedSessionId)) {
      throw new OcboxError({
        code: 'PROVIDER_UNAVAILABLE',
        message: 'The hosted service did not return the expected session for the created operation',
        requestId: toRequestId(waited.requestId),
      })
    }
    if (record === undefined) await rememberId(hostedSessionId)
    const session = await this.#waitForSession(hostedSessionId, deadline, async (observed) => {
      await remember(observed)
      return (
        observed.normalizedState === 'running' &&
        resolvePrimaryBinding(observed)?.state === 'running'
      )
    }).catch(preserveRefusalEnvelope)
    const primary = session === null ? null : resolvePrimaryBinding(session)
    if (record === undefined || primary === null) {
      throw new OcboxError({
        code: 'INVALID_STATE',
        message: 'The hosted session has no active primary sandbox binding',
        providerCode: 'MISSING_PRIMARY_BINDING',
        requestId: toRequestId(waited.requestId),
      })
    }
    const now = this.#now()
    const localId = record.localId
    const sandbox = this.#sandboxOf(record, primary.state, now, request.specification, session)
    const operation = this.#operationOf(context, {
      action: 'create',
      replay: started.meta.replay,
      sandboxId: localId,
      sessionId: request.sessionId,
      verifiedAt: now,
    })
    return { operation, sandbox }
  }

  /**
   * A resume that already mapped the key's box adopts that mapping instead of
   * sending again. A box still coming up is waited for like a fresh create;
   * one whose wait window closes first is reported as a pending create rather
   * than read as a stopped box.
   */
  async #resumeMappedCreate(
    context: OperationContext,
    request: CreateSandboxRequest,
    record: SandboxRecord,
    observed: HostedSession,
    replay: HostedCreateReplay | undefined,
  ): Promise<SandboxMutationResult> {
    const usable =
      resolvePrimaryBinding(observed) !== null && observed.normalizedState === 'running'
    if (usable) {
      const observedAt = this.#now()
      return {
        operation: this.#operationOf(context, {
          action: 'create',
          replay: true,
          sandboxId: record.localId,
          sessionId: request.sessionId,
          verifiedAt: observedAt,
        }),
        sandbox: this.#sandboxOf(
          record,
          resolvePrimaryBinding(observed)?.state ?? 'stopped',
          observedAt,
          request.specification,
          observed,
        ),
      }
    }
    return this.#finishPendingCreate(context, request, record, observed, replay)
  }

  /**
   * A resumed create whose mapped hosted Session is still coming up: wait for
   * it to reach a usable primary binding, persisting each observation on the
   * existing record (never a second local id). A wait window that closes
   * first is reported as a pending create rather than a timeout or a stopped
   * box, so the next `start` replays the same key and body.
   */
  async #finishPendingCreate(
    context: OperationContext,
    request: CreateSandboxRequest,
    record: SandboxRecord,
    observed: HostedSession,
    replay: HostedCreateReplay | undefined,
  ): Promise<SandboxMutationResult> {
    const deadline = this.#lifecycleDeadline()
    let latest = observed
    let saved = record
    // A wait window that closes first is the one case this resume cannot
    // decide: report the create as pending instead of a timeout, so the next
    // run knows the same key and body will be replayed.
    const session = await this.#waitForSession(record.hostedSessionId, deadline, async (polled) => {
      latest = polled
      saved = {
        ...saved,
        ...(polled.primarySandboxId === null ? {} : { hostedSandboxId: polled.primarySandboxId }),
        updatedAt: this.#now(),
      }
      await this.#saveRecord(saved)
      return (
        polled.normalizedState === 'running' && resolvePrimaryBinding(polled)?.state === 'running'
      )
    }).catch((error: unknown) => {
      if (
        error instanceof OcboxError &&
        (error.code === 'OPERATION_TIMEOUT' || error.code === 'PROVIDER_TIMEOUT')
      ) {
        return null
      }
      throw error
    })
    const primary = session === null ? null : resolvePrimaryBinding(session)
    if (primary === null || session === null) {
      // The Session exists and is named by the record. The local id and the
      // pending intent both survive, so the next `start` replays the same key
      // and body against the same box. Naming the resume count shows how
      // close this create is to the ceiling past which it is no longer
      // resumed, so the user can start fresh before it is cleared.
      const progress =
        replay?.resumeCeiling === undefined || replay.attempt > replay.resumeCeiling
          ? ''
          : `; this is resume ${replay.attempt} of ${replay.resumeCeiling}`
      throw new OcboxError({
        code: 'SANDBOX_NOT_READY',
        message:
          `The box for this create is still starting (${record.hostedSessionId}, ` +
          `${latest.normalizedState})${progress}. Run \`ocbox start\` again to resume the ` +
          'same create.',
        providerCode: 'CREATE_PENDING',
        requestId: context.requestId,
        details: {
          nextStep: 'ocbox start',
          session: record.hostedSessionId.slice(0, 32),
        },
      })
    }
    const observedAt = this.#now()
    const sandbox = this.#sandboxOf(
      saved,
      primary.state,
      observedAt,
      request.specification,
      session,
    )
    return {
      operation: this.#operationOf(context, {
        action: 'create',
        replay: true,
        sandboxId: saved.localId,
        sessionId: request.sessionId,
        verifiedAt: observedAt,
      }),
      sandbox,
    }
  }

  async get(context: RequestContext, request: GetSandboxRequest): Promise<Sandbox | null> {
    const record = await this.#record(request.sandboxId, context.requestId)
    if (record === undefined || record.deleted) return null
    const session = await this.#executionSession(record)
    const primary = resolvePrimaryBinding(session)
    if (primary === null || primary.sandboxId !== record.hostedSandboxId) {
      throw new OcboxError({
        code: 'INVALID_STATE',
        message: 'The hosted primary binding changed for this sandbox',
        providerCode: 'PRIMARY_BINDING_CHANGED',
        requestId: context.requestId,
      })
    }
    const now = this.#now()
    record.updatedAt = now
    return this.#sandboxOf(record, primary.state, now, record.spec, session)
  }

  async list(context: RequestContext, request: ListSandboxesRequest): Promise<readonly Sandbox[]> {
    const page = await this.#api.generated.listSessions({
      path: { projectId: this.#hostedProjectId },
    })
    const listed = this.#api.assertSuccess('listSessions', page, [200])
    const sessions = (listed.body as { data: readonly HostedSession[] }).data
    const out: Sandbox[] = []
    const records = await this.#records()
    for (const session of sessions) {
      if (session.projectId !== this.#hostedProjectId) continue
      const primary = resolvePrimaryBinding(session)
      if (primary === null) continue
      const existing = [...records.values()].find(
        (record) =>
          !record.stale &&
          record.hostedSessionId === session.id &&
          record.hostedSandboxId === primary.sandboxId,
      )
      if (request.sessionId !== null && request.sessionId !== undefined) {
        if (existing === undefined || existing.localSessionId !== request.sessionId) continue
      }
      if (request.projectId !== null && request.projectId !== undefined) {
        if (existing === undefined || existing.localProjectId !== request.projectId) continue
      }
      const now = this.#now()
      if (existing !== undefined) {
        existing.updatedAt = now
        out.push(this.#sandboxOf(existing, primary.state, now, existing.spec, session))
      } else {
        void context
      }
    }
    return out
  }

  async start(
    context: OperationContext,
    request: LifecycleMutationRequest,
  ): Promise<SandboxMutationResult> {
    return this.#mutate(context, request, 'start', 'running')
  }

  async pause(
    context: OperationContext,
    request: LifecycleMutationRequest,
  ): Promise<SandboxMutationResult> {
    // The hosted contract publishes no pauseSession route; stopping keeps the
    // box's filesystem, which is what a pause meant here.
    return this.#mutate(context, request, 'stop', 'stopped')
  }

  async resume(
    context: OperationContext,
    request: LifecycleMutationRequest,
  ): Promise<SandboxMutationResult> {
    return this.#mutate(context, request, 'resume', 'running')
  }

  async stop(
    context: OperationContext,
    request: LifecycleMutationRequest,
  ): Promise<SandboxMutationResult> {
    return this.#mutate(context, request, 'stop', 'stopped')
  }

  async destroy(
    context: OperationContext,
    request: LifecycleMutationRequest,
  ): Promise<SandboxMutationResult> {
    return this.#mutate(context, request, 'destroy', 'deleted')
  }

  async #assertProject(requestId: string): Promise<void> {
    const result = await this.#api.generated.getProject({
      path: { projectId: this.#hostedProjectId },
    })
    if (result.status === 404) {
      const envelope = envelopeOf(result.body)
      throw mapApiFailureToOcboxError({
        operation: 'getProject',
        notFoundCode: 'PROJECT_NOT_FOUND',
        requestId: result.requestId ?? envelope.requestId ?? requestId,
        responseRequestId: envelope.requestId ?? result.requestId ?? null,
        retryAfterSeconds: envelope.retryAfterSeconds ?? null,
        serverCode: envelope.code,
        serverMessage: envelope.message,
        nextStep: envelope.nextStep,
        status: result.status,
      })
    }
    this.#api.assertSuccess('getProject', result, [200])
  }

  async #getOwnedSession(hostedSessionId: string): Promise<HostedSession> {
    const result = await this.#api.generated.getSession({ path: { sessionId: hostedSessionId } })
    if (result.status === 404) {
      const envelope = envelopeOf(result.body)
      throw mapApiFailureToOcboxError({
        operation: 'getSession',
        notFoundCode: 'SANDBOX_NOT_FOUND',
        requestId: result.requestId ?? envelope.requestId ?? null,
        responseRequestId: envelope.requestId ?? result.requestId ?? null,
        retryAfterSeconds: envelope.retryAfterSeconds ?? null,
        serverCode: envelope.code,
        serverMessage: envelope.message,
        nextStep: envelope.nextStep,
        status: result.status,
      })
    }
    const { body } = this.#assertSuccess('getSession', result, [200])
    // Validate the generated contract's shape at runtime before the adapter
    // trusts it. This keeps the wire schema the single proof of the fields the
    // provider consumes; a body that does not match fails as INVALID_STATE
    // instead of drifting silently into the mapping.
    const session = HostedSessionSchema.parse(body) as HostedSession
    assertOwnedSession(session, this.#hostedProjectId)
    return session
  }

  #assertSuccess<T>(operation: string, result: ApiResult<T>, expected: readonly number[]) {
    const retryAfterSeconds = parseRetryAfterSeconds(result.retryAfter)
    if (!expected.includes(result.status) && retryAfterSeconds !== null) {
      const envelope = envelopeOf(result.body)
      const mapped = mapApiFailureToOcboxError({
        operation,
        requestId: result.requestId ?? envelope.requestId,
        responseRequestId: envelope.requestId,
        retryAfterSeconds,
        serverCode: envelope.code,
        serverMessage: envelope.message,
        reason: envelope.reason,
        reasonCode: envelope.reasonCode,
        nextStep: envelope.nextStep,
        limitName: envelope.limitName,
        limitValue: envelope.limitValue,
        status: result.status,
      })
      if (result.status === 429) {
        throw new OcboxError({
          code: mapped.code,
          requestId: mapped.requestId,
          ...(mapped.providerCode === undefined ? {} : { providerCode: mapped.providerCode }),
          ...(mapped.details === undefined ? {} : { details: mapped.details }),
          message: `${mapped.message} Retry after ${retryAfterSeconds} seconds.`,
        })
      }
      throw mapped
    }
    return this.#api.assertSuccess(operation, result, expected)
  }

  #lifecycleDeadline(): Deadline {
    return new Deadline(
      this.#waitOptions.deadlineMilliseconds ?? this.#waitOptions.maxWaitMilliseconds ?? 5 * 60_000,
      this.#waitOptions.now,
    )
  }

  /**
   * Awaits a call made before the mutation's own wait with the remaining
   * lifecycle deadline, so a stalled pre-wait request fails as a typed timeout
   * instead of running past the command's bound. The work itself cannot be
   * cancelled; the caller stops waiting for it.
   */
  async #boundedPreWait<Result>(
    work: Promise<Result>,
    deadline: Deadline,
    requestId: OperationContext['requestId'],
  ): Promise<Result> {
    const remaining = deadline.remainingMilliseconds()
    if (remaining <= 0) {
      throw new OcboxError({
        code: 'OPERATION_TIMEOUT',
        message: 'The hosted sandbox could not be reached in time',
        requestId,
      })
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const expiry = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new OcboxError({
            code: 'OPERATION_TIMEOUT',
            message: 'The hosted sandbox did not answer in time',
            requestId,
          }),
        )
      }, remaining)
      timer.unref?.()
    })
    try {
      return await Promise.race([work, expiry])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      void work.catch(() => undefined)
    }
  }

  async #waitForSession(
    hostedSessionId: string,
    deadline: Deadline,
    complete: (session: HostedSession) => Promise<boolean>,
    allowDeleted = false,
  ): Promise<HostedSession | null> {
    let attempt = 0
    // The same growing cadence the Operation waiter uses: a box that finishes
    // quickly is seen quickly, and the ceiling keeps the poll rate sane.
    let healthyWait: number | undefined
    for (;;) {
      if (deadline.exceeded()) {
        throw new OcboxError({
          code: 'OPERATION_TIMEOUT',
          message: 'The hosted sandbox did not reach the requested state in time',
          requestId: toRequestId(null),
        })
      }
      let retryAfterSeconds: number | null = null
      let healthy = false
      try {
        const session = await this.#getOwnedSession(hostedSessionId)
        if (await complete(session)) return session
        healthy = true
      } catch (error) {
        if (!(error instanceof OcboxError)) throw error
        if (allowDeleted && error.code === 'SANDBOX_NOT_FOUND') return null
        if (!error.retryable) throw error
        // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
        const hint = error.details?.['retryAfterSeconds']
        retryAfterSeconds = typeof hint === 'number' ? hint : null
      }
      attempt += 1
      const healthyPoll = this.#waitOptions.healthyPollMilliseconds
      if (healthy && healthyPoll !== undefined) {
        healthyWait = nextHealthyPollMilliseconds(
          healthyWait,
          healthyPoll,
          this.#waitOptions.healthyPollMaxMilliseconds ?? DEFAULT_CREATE_POLL_MAX_MILLISECONDS,
        )
      }
      await (this.#waitOptions.sleep ?? sleepWithSignal)(
        Math.min(
          healthy && healthyWait !== undefined
            ? healthyWait
            : resolvePollDelayMilliseconds({
                attempt,
                retryAfterSeconds,
                policy: this.#waitOptions.policy,
                random: this.#waitOptions.random,
              }),
          deadline.remainingMilliseconds(),
        ),
      )
    }
  }

  async #confirmDeleted(hostedSessionId: string, deadline: Deadline): Promise<void> {
    await this.#waitForSession(
      hostedSessionId,
      deadline,
      async (session) =>
        resolvePrimaryBinding(session) === null &&
        (session.normalizedState === 'destroyed' ||
          // Admission denied the create before any Sandbox was bound. This is
          // already a terminal record with no running resource to wait for;
          // polling it for `destroyed` would only consume the whole deadline.
          (session.normalizedState === 'failed' && session.rawState === 'admission_denied')),
      true,
    )
  }

  async #mutate(
    context: OperationContext,
    request: LifecycleMutationRequest,
    action: Extract<OperationAction, 'start' | 'resume' | 'stop' | 'destroy'>,
    expected: 'running' | 'paused' | 'stopped' | 'deleted',
  ): Promise<SandboxMutationResult> {
    // The 5-minute bound covers the whole destroy, not only the wait: the two
    // calls before it (the project check and the owned-Session read) may not
    // outlast the deadline, or `ocbox destroy` could hang past its bound.
    const deadline = this.#lifecycleDeadline()
    const record = await this.#record(request.sandboxId, context.requestId)
    if (record === undefined) throw notFoundSandbox(context.requestId)
    await this.#boundedPreWait(this.#assertProject(context.requestId), deadline, context.requestId)
    const invoke = {
      destroy: () =>
        this.#api.generated.destroySession({
          path: { sessionId: record.hostedSessionId },
          idempotencyKey: context.idempotencyKey,
        }),
      start: () =>
        this.#api.generated.startSession({
          path: { sessionId: record.hostedSessionId },
          idempotencyKey: context.idempotencyKey,
        }),
      resume: () =>
        this.#api.generated.startSession({
          path: { sessionId: record.hostedSessionId },
          idempotencyKey: context.idempotencyKey,
        }),
      stop: () =>
        this.#api.generated.stopSession({
          path: { sessionId: record.hostedSessionId },
          idempotencyKey: context.idempotencyKey,
        }),
    }[action]
    if (!(action === 'destroy' && record.deleted)) {
      await this.#boundedPreWait(this.#mappedSession(record), deadline, context.requestId)
    }
    const initiated = await invoke()
    if (initiated.status === 404) {
      await this.#saveRecord({ ...record, stale: true, updatedAt: this.#now() })
      throw this.#staleMapping(context.requestId)
    }
    let replay = initiated.replay
    let waitedRequestId = initiated.requestId
    try {
      const started = this.#assertSuccess(`${action}Session`, initiated, [200, 202])
      replay = started.meta.replay
      const hostedOp = started.body as HostedOperation
      await this.#lastHostedOperation(record, context.operationId, hostedOp.id)
      const waited = await waitForHostedOperation(this.#api, hostedOp.id, {
        ...this.#waitOptions,
        deadlineMilliseconds: deadline.remainingMilliseconds(),
        store: this.#checkpointStore,
      }).catch(preserveRefusalEnvelope)
      waitedRequestId = waited.requestId
    } catch (error) {
      if (
        action !== 'destroy' ||
        !(error instanceof OcboxError) ||
        !error.retryable ||
        initiated.status < 400
      )
        throw error
      const session = await this.#getOwnedSession(record.hostedSessionId)
      if (session.normalizedState !== 'destroying' && session.normalizedState !== 'destroyed')
        throw error
    }
    if (expected === 'deleted') {
      await this.#confirmDeleted(record.hostedSessionId, deadline)
      const now = this.#now()
      record.updatedAt = now
      await this.#saveRecord({ ...record, deleted: true })
      const sandbox = this.#sandboxOf(record, 'stopped', now, record.spec, null, 'deleted')
      const operation = this.#operationOf(context, {
        action,
        replay,
        sandboxId: record.localId,
        sessionId: record.localSessionId,
        verifiedAt: now,
      })
      return { operation, sandbox }
    }
    const session = await this.#mappedSession(record)
    const now = this.#now()
    record.updatedAt = now
    const primary = resolvePrimaryBinding(session)
    if (primary === null || primary.sandboxId !== record.hostedSandboxId) {
      throw new OcboxError({
        code: 'INVALID_STATE',
        message: 'The hosted primary binding changed during the operation',
        providerCode: 'PRIMARY_BINDING_CHANGED',
        requestId: toRequestId(waitedRequestId),
      })
    }
    const sandbox = this.#sandboxOf(record, primary.state, now, record.spec, session, expected)
    const operation = this.#operationOf(context, {
      action,
      replay,
      sandboxId: record.localId,
      sessionId: record.localSessionId,
      verifiedAt: now,
    })
    return { operation, sandbox }
  }

  #operationOf(
    context: OperationContext,
    input: {
      sessionId: string
      sandboxId: string | null
      action: OperationAction
      verifiedAt: string
      replay: boolean
    },
  ): Operation {
    const lifecycle = new Set<OperationAction>([
      'create',
      'start',
      'pause',
      'stop',
      'resume',
      'destroy',
    ])
    const terminal = lifecycle.has(input.action)
    return OperationSchema.parse({
      action: input.action,
      completedAt: terminal ? input.verifiedAt : null,
      createdAt: context.issuedAt,
      id: context.operationId,
      idempotencyKey: context.idempotencyKey,
      idempotencyResolution: input.replay
        ? { kind: 'replayed_result', originalOperationId: context.operationId }
        : { kind: 'created' },
      providerVerifiedAt: lifecycle.has(input.action) ? input.verifiedAt : null,
      requestId: context.requestId,
      sandboxId: input.sandboxId,
      sessionId: input.sessionId,
      startedAt: terminal ? context.issuedAt : null,
      status: 'succeeded',
    })
  }

  #sandboxOf(
    record: SandboxRecord,
    bindingState: 'running' | 'stopped' | 'destroyed',
    observedAt: string,
    spec: SandboxSpec,
    hostedSession: HostedSession | null,
    forceNormalized?: 'running' | 'paused' | 'stopped' | 'deleted',
  ): Sandbox {
    const normalized = forceNormalized ?? (bindingState === 'running' ? 'running' : 'stopped')
    const observation = ProviderLifecycleObservationSchema.parse({
      desiredState: null,
      lifecycleTimestamps: {
        creationStartedAt: null,
        runningAt: null,
        pauseStartedAt: null,
        pausedAt: null,
        stopStartedAt: null,
        stoppedAt: null,
        deletionStartedAt: null,
        deletedAt: normalized === 'deleted' ? UtcTimestampSchema.parse(observedAt) : null,
        errorAt: null,
        lastTransitionAt: null,
      },
      normalizedState: normalized,
      observedAt: UtcTimestampSchema.parse(observedAt),
      rawState: bindingState,
      reason: null,
    })
    return SandboxSchema.parse({
      createdAt: record.createdAt,
      id: record.localId,
      lifecycle: observation,
      projectId: record.localProjectId,
      provider: 'ocbox',
      providerSandboxId: ProviderSandboxIdSchema.parse(
        record.hostedSandboxId ?? record.hostedSessionId,
      ),
      specification: hostedSpecification(
        spec,
        hostedSession?.effectiveSpec ?? null,
        observedAt,
        this.#requestedSpec,
        hostedSession?.requestedSpec ?? null,
      ),
      updatedAt: observedAt,
    })
  }

  /**
   * Remembers the hosted Operation a lifecycle mutation actually ran, so
   * `ocbox ls --json` can print an ID `ocbox operation get` accepts. The local
   * Operation ID never names anything on the server.
   */
  async #lastHostedOperation(
    record: SandboxRecord,
    localOperationId: OperationContext['operationId'],
    hostedOperationId: string,
  ): Promise<void> {
    const current = (await this.#records()).get(record.localId)
    if (current === undefined) return
    await this.#saveRecord({
      ...current,
      lastHostedOperation: { hostedOperationId, localOperationId },
    })
  }

  async #lastExecution(
    record: SandboxRecord,
    executionId: string,
    localExecutionId: string | undefined,
    clear = false,
    signal?: AbortSignal,
  ): Promise<void> {
    const mutate = (current: SandboxRecord): SandboxRecord => {
      if (!clear) {
        return {
          ...current,
          lastExecutionId: executionId,
          ...(localExecutionId === undefined ? {} : { lastLocalExecutionId: localExecutionId }),
        }
      }
      if (current.lastExecutionId !== executionId) return current
      const { lastExecutionId: _last, lastLocalExecutionId: _local, ...rest } = current
      return rest
    }
    if (this.#mappingScope === undefined) {
      this.#sandboxes.set(record.localId, mutate(this.#sandboxes.get(record.localId) ?? record))
      return
    }
    const scope = await this.#scope()
    if (this.#lifecycleStore === undefined)
      throw new TypeError('Hosted mapping requires a lifecycle store')
    await this.#lifecycleStore.update((state) => {
      const mappings = state.hostedMappings[scope]
      const current = mappings?.[record.localId]
      if (mappings !== undefined && current !== undefined)
        mappings[record.localId] = mutate(current)
      return state
    }, signal)
  }

  async cancelSandboxExecution(
    sandboxId: Sandbox['id'],
    executionId: string | undefined,
    waitMilliseconds: number,
    signal?: AbortSignal,
    requestCancellation = true,
  ): Promise<CancellationResult> {
    const requestId = RequestIdSchema.parse(this.#createId())
    const record = await this.#record(sandboxId, requestId)
    if (record === undefined) throw notFoundSandbox(requestId)
    const id = executionId ?? record.lastExecutionId
    if (id === undefined) throw executionError(requestId, 'Nothing running in this Sandbox')
    // `exec` prints the CLI execution ID; map it to the hosted ID for the
    // remote calls and report the same CLI ID back to `cancel`.
    const localId =
      executionId === undefined
        ? record.lastLocalExecutionId
        : executionId === record.lastLocalExecutionId
          ? record.lastLocalExecutionId
          : executionId === record.lastExecutionId
            ? record.lastLocalExecutionId
            : undefined
    const hostedId =
      executionId === undefined ? id : localId === undefined ? id : record.lastExecutionId
    if (hostedId === undefined) throw executionError(requestId, 'Nothing running in this Sandbox')
    return waitForCancellation(
      requestId,
      waitMilliseconds,
      signal,
      async (boundedSignal, pause) => {
        let requested = !requestCancellation
        for (;;) {
          boundedSignal.throwIfAborted()
          const response = await this.#api.generated.getExecution({
            path: { executionId: hostedId },
            signal: boundedSignal,
          })
          if (response.status === 404)
            throw executionError(
              requestId,
              `Unknown execution ID: ${executionId ?? hostedId}`,
              'SANDBOX_NOT_FOUND',
            )
          const execution = HostedExecutionSchema.parse(
            this.#api.assertSuccess('getExecution', response, [200]).body,
          )
          if (
            execution.sessionId !== record.hostedSessionId ||
            (execution.sandboxId !== null && execution.sandboxId !== record.hostedSandboxId)
          ) {
            throw executionError(
              requestId,
              'Execution does not belong to the selected Sandbox in the current scope',
            )
          }
          if (isTerminalExecutionState(execution.state)) {
            await this.#lastExecution(record, hostedId, localId, true, boundedSignal)
            return {
              executionId: localId ?? hostedId,
              sandboxId,
              state: execution.state as CancellationResult['state'],
            }
          }
          if (!requested) {
            const cancelled = await this.#api.generated.cancelExecution({
              path: { executionId: hostedId },
              idempotencyKey: this.#createId(),
              signal: boundedSignal,
            })
            // Completion may race cancellation; re-read the execution on conflict.
            if (cancelled.status !== 409)
              this.#api.assertSuccess('cancelExecution', cancelled, [200, 202])
            requested = true
          }
          await pause()
        }
      },
    )
  }

  async #execute(context: OperationContext, request: ExecRequest): Promise<ExecHandle> {
    const userEnvironment = Object.keys(request.environment).filter(
      (name) => !ADAPTER_OWNED_ENVIRONMENT.has(name),
    )
    const unsupportedOptions = [
      ...(request.workingDirectory === null ? [] : ['--cwd']),
      ...(userEnvironment.length === 0 ? [] : ['--env']),
    ]
    if (unsupportedOptions.length > 0) {
      throw new OcboxError({
        code: 'CAPABILITY_UNSUPPORTED',
        message: `The hosted provider does not support ${unsupportedOptions.join(' or ')} for executions; omit ${unsupportedOptions.length === 1 ? 'it' : 'them'} and use the default workspace.`,
        requestId: context.requestId,
      })
    }
    const record = await this.#record(request.sandboxId, context.requestId)
    if (record === undefined) throw notFoundSandbox(context.requestId)
    const owned = await this.#executionSession(record)
    const primary = resolvePrimaryBinding(owned)
    if (primary === null || primary.sandboxId !== record.hostedSandboxId) {
      throw new OcboxError({
        code: 'INVALID_STATE',
        message: 'The hosted Session primary Sandbox binding does not match the requested Sandbox',
        requestId: context.requestId,
      })
    }
    const timeoutSeconds =
      request.timeoutMilliseconds === null
        ? undefined
        : Math.min(3600, Math.max(1, Math.ceil(request.timeoutMilliseconds / 1000)))
    const started = await this.#api.generated.createExecution({
      path: { sessionId: record.hostedSessionId },
      body: {
        command: commandString(request),
        ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
      },
      idempotencyKey: context.idempotencyKey,
    })
    if (started.status === 404) {
      await this.#saveRecord({ ...record, stale: true, updatedAt: this.#now() })
      throw this.#staleMapping(context.requestId)
    }
    const created = this.#api.assertSuccess('createExecution', started, [200, 202])
    const hosted = created.body as {
      id: string
      createdAt: string
      sessionId?: unknown
      sandboxId?: unknown
    }
    if (
      (typeof hosted.sessionId === 'string' && hosted.sessionId !== record.hostedSessionId) ||
      (typeof hosted.sandboxId === 'string' &&
        hosted.sandboxId !== record.hostedSandboxId &&
        hosted.sandboxId !== null)
    ) {
      throw new OcboxError({
        code: 'INVALID_STATE',
        message: 'The hosted Execution does not belong to the requested Session and Sandbox',
        requestId: context.requestId,
      })
    }
    const localExecutionId: ExecutionId = ExecutionIdSchema.parse(this.#createId())
    await this.#lastExecution(record, hosted.id, localExecutionId)
    const controller = new AbortController()
    this.#executions.set(localExecutionId, {
      controller,
      hostedId: hosted.id,
      localSandboxId: request.sandboxId,
      localSessionId: SessionIdSchema.parse(record.localSessionId),
    })
    const startedAt = UtcTimestampSchema.parse(hosted.createdAt)
    const renumberer = new ExecEventRenumberer(localExecutionId, startedAt)
    const queue = new ExecEventQueue()
    let resolveResult!: (result: ExecResult) => void
    let rejectResult!: (error: unknown) => void
    const resultPromise = new Promise<ExecResult>((resolve, reject) => {
      resolveResult = resolve
      rejectResult = reject
    })
    // Cancellation can reject the result before a consumer awaits it; observe
    // that rejection here so it never surfaces as an unhandled rejection while
    // `handle.result` still rejects for callers that await it.
    void resultPromise.catch(() => undefined)

    void collectExecutionEvents(this.#api, hosted.id, {
      deadlineMilliseconds: executionWaitDeadlineMilliseconds(
        request.timeoutMilliseconds,
        HOSTED_CAPABILITIES.limits.maxExecutionMilliseconds,
      ),
      signal: controller.signal,
      onEvent: (event: HostedExecutionEvent) => {
        for (const mapped of renumberer.push(event)) queue.push(mapped)
      },
    }).then(
      async (collected) => {
        try {
          await this.#lastExecution(record, hosted.id, localExecutionId, true)
          this.#executions.delete(localExecutionId)
          const latest = collected.events[collected.events.length - 1]
          const completedAt = latest?.at ?? this.#now()
          const result = toExecResult(collected.result, {
            completedAt: UtcTimestampSchema.parse(completedAt),
            startedAt,
          })
          for (const mapped of renumberer.finish()) queue.push(mapped)
          resolveResult(result)
          queue.push({
            executionId: localExecutionId,
            result,
            sequence: renumberer.sequence,
            timestamp: result.completedAt,
            type: 'completed',
          })
        } catch (error) {
          rejectResult(error)
          queue.fail(error)
          return
        }
        queue.close()
      },
      (error: unknown) => {
        rejectResult(error)
        queue.fail(error)
      },
    )

    const execution: Execution = {
      command: request.command,
      completedAt: null,
      createdAt: startedAt,
      id: localExecutionId,
      operationId: context.operationId,
      result: null,
      sandboxId: request.sandboxId,
      startedAt,
      status: 'running',
    }
    /**
     * The event stream's one consumer. An async generator parked in `await`
     * does not settle `return()` when its consumer stops reading (verified on
     * Node 24), so a `yield*` wrapper would leave the parked drain and the
     * HTTP poll behind it alive until the command ended. The hand-written
     * iterator instead makes `return()` close the queue — pending and later
     * reads answer `done` — and abort the transport wait at once.
     */
    const drain = queue.drain()
    const events: AsyncIterableIterator<ExecEvent> = {
      next: () => drain.next(),
      return: (value?: ExecEvent) => {
        // A closed queue answers the parked read and every later one with
        // `done`; the abort stops the HTTP wait the collection is parked on.
        queue.close()
        controller.abort()
        return Promise.resolve({ done: true, value })
      },
      [Symbol.asyncIterator]: () => events,
    }
    return { events, execution, result: resultPromise }
  }

  async #cancelExecution(
    context: OperationContext,
    request: CancelExecutionRequest,
  ): Promise<Operation> {
    const tracked = this.#executions.get(request.executionId)
    if (tracked === undefined) {
      throw new OcboxError({
        code: 'SANDBOX_NOT_FOUND',
        message: 'The hosted execution was not found',
        requestId: context.requestId,
      })
    }
    // Stop the local event wait immediately so an in-flight command's polling
    // does not outlive the cancel; the remote request still confirms it.
    tracked.controller.abort()
    const result = await this.#api.generated.cancelExecution({
      path: { executionId: tracked.hostedId },
      idempotencyKey: context.idempotencyKey,
    })
    this.#api.assertSuccess('cancelExecution', result, [200, 202])
    if (this.#mappingScope !== undefined) {
      await this.cancelSandboxExecution(
        SandboxIdSchema.parse(tracked.localSandboxId),
        tracked.hostedId,
        30_000,
        undefined,
        false,
      )
    }
    this.#executions.delete(request.executionId)
    return OperationSchema.parse({
      action: 'exec_cancel',
      completedAt: null,
      createdAt: context.issuedAt,
      id: context.operationId,
      idempotencyKey: context.idempotencyKey,
      idempotencyResolution: null,
      providerVerifiedAt: null,
      requestId: context.requestId,
      sandboxId: tracked.localSandboxId,
      sessionId: tracked.localSessionId,
      startedAt: context.issuedAt,
      status: 'running',
    })
  }

  async #applySource(
    context: OperationContext,
    request: ApplySourceRequest,
  ): Promise<ApplySourceResult> {
    if (request.source.kind === 'none') {
      const record = await this.#record(request.sandboxId, context.requestId)
      if (record === undefined) throw notFoundSandbox(context.requestId)
      const now = this.#now()
      const operation = OperationSchema.parse({
        action: 'source_apply',
        completedAt: now,
        createdAt: context.issuedAt,
        id: context.operationId,
        idempotencyKey: context.idempotencyKey,
        idempotencyResolution: { kind: 'created' },
        providerVerifiedAt: null,
        requestId: context.requestId,
        sandboxId: request.sandboxId,
        sessionId: record.localSessionId,
        startedAt: context.issuedAt,
        status: 'succeeded',
      })
      return {
        contentDigestSha256: '0'.repeat(64),
        operation,
        sandboxId: request.sandboxId,
      }
    }
    throw unsupported(context.requestId, 'source_apply')
  }
}
