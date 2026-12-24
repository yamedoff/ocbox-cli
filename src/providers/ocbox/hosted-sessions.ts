import { randomUUID } from 'node:crypto'
import type { OcboxApiClient } from '../../api/client/client.js'
import type { ApiResult } from '../../api/generated/client.js'
import { envelopeOf, mapApiFailureToOcboxError, toRequestId } from '../../api/client/errors.js'
import { type Sandbox, SandboxSchema } from '../../domain/entities.js'
import {
  type ProjectId,
  ProjectIdSchema,
  ProviderSandboxIdSchema,
  type RequestId,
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
import type { SandboxSpec } from '../../domain/spec.js'
import { UtcTimestampSchema } from '../../domain/timestamps.js'
import { OcboxError } from '../../errors/index.js'
import type { LifecycleStore } from '../../lifecycle/store.js'
import type {
  CreateSandboxRequest,
  GetSandboxRequest,
  ListSandboxesRequest,
} from '../contract/provider.js'
import { casScope, createCasTransport } from './cas.js'
import { hostedSpecification, recordFor, type SandboxRecord } from './hosted-specification.js'
import { assertOwnedSession, resolvePrimaryBinding } from './mapping.js'
import {
  DEFAULT_CREATE_POLL_MAX_MILLISECONDS,
  DEFAULT_CREATE_POLL_MILLISECONDS,
  MemoryOperationCheckpointStore,
  type OperationCheckpointDurability,
  type OperationCheckpointStore,
  type WaitOperationOptions,
} from './operations.js'
import { requestedSpecMatches, type HostedRequestedSpec } from './requested-spec.js'
import { parseRetryAfterSeconds } from './retry.js'
import type { HostedSessionCache } from './session-cache.js'
import { type HostedSession, HostedSessionSchema } from './wire.js'

export interface OcboxProviderOptions {
  readonly requestedSpec?: HostedRequestedSpec | undefined
  readonly mappingScope?: (() => Promise<string>) | undefined
  readonly api: OcboxApiClient
  readonly hostedProjectId: string
  readonly now?: (() => string) | undefined
  readonly createId?: (() => string) | undefined
  /** Durable lifecycle checkpoints; callers must explicitly claim durability. */
  readonly checkpointStore?: OperationCheckpointStore | undefined
  readonly checkpointDurability?: OperationCheckpointDurability | undefined
  readonly waitOptions?: WaitOperationOptions | undefined
  /** Warm execution reads; lifecycle mutations still read live hosted Sessions. */
  readonly sessionCache?: HostedSessionCache | undefined
}

/** Short same-command execution Session reuse; the warm daemon has its own lifetime. */
const EXECUTION_SESSION_CACHE_MILLISECONDS = 30_000

export class HostedSessions {
  readonly name = 'ocbox'
  readonly waitOptions: WaitOperationOptions
  readonly requestedSpec: HostedRequestedSpec | undefined
  readonly api: OcboxApiClient
  readonly hostedProjectId: string
  readonly now: () => string
  readonly createId: () => string
  readonly checkpointStore: OperationCheckpointStore
  readonly checkpointDurability: OperationCheckpointDurability
  readonly mappingScope: (() => Promise<string>) | undefined
  #pinnedMappingScope: string | undefined
  #lifecycleStore: LifecycleStore | undefined
  readonly sessionCache: HostedSessionCache | undefined
  readonly sandboxes = new Map<string, SandboxRecord>()
  readonly executionSessions = new Map<
    string,
    { readonly observedAt: number; readonly session: HostedSession }
  >()
  readonly sessionReads = new Map<string, Promise<HostedSession>>()

  constructor(options: OcboxProviderOptions) {
    if (options.hostedProjectId.trim().length === 0) {
      throw new TypeError('The hosted project ID must be a non-empty string')
    }
    const checkpointDurability = options.checkpointDurability ?? 'ephemeral'
    if (checkpointDurability === 'durable' && options.checkpointStore === undefined) {
      throw new TypeError('A durable operation checkpoint policy requires a checkpoint store')
    }
    this.waitOptions = {
      ...options.waitOptions,
      healthyPollMilliseconds:
        options.waitOptions?.healthyPollMilliseconds ?? DEFAULT_CREATE_POLL_MILLISECONDS,
      healthyPollMaxMilliseconds:
        options.waitOptions?.healthyPollMaxMilliseconds ?? DEFAULT_CREATE_POLL_MAX_MILLISECONDS,
    }
    this.requestedSpec = options.requestedSpec
    this.mappingScope = options.mappingScope
    this.api = options.api
    this.hostedProjectId = options.hostedProjectId
    this.now = options.now ?? (() => new Date().toISOString())
    this.createId = options.createId ?? randomUUID
    this.checkpointStore = options.checkpointStore ?? new MemoryOperationCheckpointStore()
    this.checkpointDurability = checkpointDurability
    this.sessionCache = options.sessionCache
  }

  /** The lifecycle composition root supplies its existing project repository. */
  bindLifecycleStore(store: LifecycleStore): void {
    this.#lifecycleStore = store
  }

  async scope(): Promise<string> {
    if (this.mappingScope === undefined) throw new TypeError('Hosted mapping scope is missing')
    const scope = await this.mappingScope()
    if (this.#pinnedMappingScope !== undefined && scope !== this.#pinnedMappingScope) {
      throw new OcboxError({
        code: 'PROVIDER_AUTH',
        message: 'The hosted login changed during this operation; rerun the command',
        requestId: toRequestId(null),
      })
    }
    this.#pinnedMappingScope = scope
    return scope
  }

  async records(): Promise<Map<string, SandboxRecord>> {
    if (this.mappingScope === undefined) return this.sandboxes
    if (this.#lifecycleStore === undefined)
      throw new TypeError('Hosted mapping requires a lifecycle store')
    const scope = await this.scope()
    const state = await this.#lifecycleStore.load()
    // Re-prove the account boundary after awaiting the scoped state load.
    await this.assertScopeUnchanged(scope)
    return new Map(Object.entries(state.hostedMappings[scope] ?? {}))
  }

  /** Reads the caller's live account scope without pinning it. */
  async liveScope(): Promise<string> {
    if (this.mappingScope === undefined) throw new TypeError('Hosted mapping scope is missing')
    return this.mappingScope()
  }

  /** Prevents a login switch after an awaited read from using the pinned scope. */
  async assertScopeUnchanged(scope: string): Promise<void> {
    if (this.mappingScope === undefined) return
    const current = await this.liveScope()
    if (current !== scope) {
      throw new OcboxError({
        code: 'PROVIDER_AUTH',
        message: 'The hosted login changed during this operation; rerun the command',
        requestId: toRequestId(null),
      })
    }
  }

  /** Selects the current login's newest live mapping for a local Session. */
  async newestMappingForLocalSession(localSessionId: string): Promise<SandboxRecord | undefined> {
    const records = await this.records()
    let newest: SandboxRecord | undefined
    for (const record of records.values()) {
      if (record.deleted || record.localSessionId !== localSessionId) continue
      if (newest === undefined || record.updatedAt > newest.updatedAt) newest = record
    }
    return newest
  }

  /** The hosted Session ID the current login maps a local Session to. */
  async hostedSessionIdForLocalSession(localSessionId: string): Promise<string | undefined> {
    return (await this.newestMappingForLocalSession(localSessionId))?.hostedSessionId
  }

  async saveRecord(record: SandboxRecord): Promise<void> {
    if (this.mappingScope === undefined) {
      this.sandboxes.set(record.localId, record)
      return
    }
    if (this.#lifecycleStore === undefined)
      throw new TypeError('Hosted mapping requires a lifecycle store')
    const scope = await this.scope()
    await this.#lifecycleStore.update((state) => ({
      ...state,
      hostedMappings: {
        ...state.hostedMappings,
        [scope]: { ...state.hostedMappings[scope], [record.localId]: record },
      },
    }))
  }

  /** Claims one local record per create/replay, keeping local ids unique under the state lock. */
  async claimRecord(input: {
    readonly hostedSessionId: string
    readonly localId: string
    readonly request: CreateSandboxRequest
    readonly now: string
    readonly replay: boolean
    readonly hostedSandboxId?: string | undefined
  }): Promise<SandboxRecord> {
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
    if (this.mappingScope === undefined) {
      const existing = newestForSession(this.sandboxes.values())
      if (existing !== undefined) return existing
      const claimed = this.sandboxes.get(input.localId)
      const record = build(
        claimed === undefined || claimed.hostedSessionId === input.hostedSessionId
          ? input.localId
          : this.createId(),
      )
      this.sandboxes.set(record.localId, record)
      return record
    }
    if (this.#lifecycleStore === undefined)
      throw new TypeError('Hosted mapping requires a lifecycle store')
    const scope = await this.scope()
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
          : SandboxIdSchema.parse(this.createId()),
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

  staleMapping(requestId: RequestId): OcboxError {
    return new OcboxError({
      code: 'SANDBOX_NOT_FOUND',
      providerCode: 'HOSTED_MAPPING_STALE',
      message:
        'The hosted sandbox mapping is stale: its hosted session no longer exists. No replacement was created.',
      requestId,
    })
  }

  async record(localId: string, requestId: RequestId): Promise<SandboxRecord | undefined> {
    const record = (await this.records()).get(localId)
    if (record?.stale === true) throw this.staleMapping(requestId)
    return record
  }

  async mappedSession(record: SandboxRecord): Promise<HostedSession> {
    try {
      return await this.getOwnedSession(record.hostedSessionId)
    } catch (error) {
      if (!(error instanceof OcboxError) || error.code !== 'SANDBOX_NOT_FOUND') throw error
      await this.saveRecord({ ...record, stale: true, updatedAt: this.now() })
      throw this.staleMapping(error.requestId)
    }
  }

  /** Uses execution caches, falling back to the owned hosted Session. */
  async executionSession(record: SandboxRecord): Promise<HostedSession> {
    const now = Date.parse(this.now())
    const cached = this.executionSessions.get(record.hostedSessionId)
    if (cached !== undefined && now - cached.observedAt < EXECUTION_SESSION_CACHE_MILLISECONDS) {
      return cached.session
    }
    if (this.sessionCache !== undefined) {
      const warm = await this.sessionCache.get(record.hostedSessionId).catch(() => null)
      if (warm !== null) {
        try {
          assertOwnedSession(warm, this.hostedProjectId)
          this.executionSessions.set(record.hostedSessionId, { observedAt: now, session: warm })
          return warm
        } catch {
          // A foreign or malformed cached Session is ignored; read directly.
        }
      }
    }
    const inflight = this.sessionReads.get(record.hostedSessionId)
    if (inflight !== undefined) return inflight
    const read = this.mappedSession(record)
      .then((session) => {
        this.executionSessions.set(record.hostedSessionId, {
          observedAt: Date.parse(this.now()),
          session,
        })
        if (this.sessionCache !== undefined) {
          void Promise.resolve(this.sessionCache.remember(record.hostedSessionId, session)).catch(
            () => undefined,
          )
        }
        return session
      })
      .finally(() => {
        this.sessionReads.delete(record.hostedSessionId)
      })
    this.sessionReads.set(record.hostedSessionId, read)
    return read
  }

  /** Reads the owned hosted Session directly for the warm-session daemon. */
  readHostedSession(hostedSessionId: string): Promise<HostedSession> {
    return this.getOwnedSession(hostedSessionId)
  }

  /** Reads an owned hosted Session without creating local state. */
  async resolveHostedSession(hostedSessionId: string): Promise<HostedSession> {
    return this.getOwnedSession(hostedSessionId)
  }

  /** Resolves a hosted box id through its newest owned primary binding; never creates state. */
  async resolveHostedBox(boxId: string): Promise<HostedSession> {
    const listed = await this.api.generated.listSessions({
      path: { projectId: this.hostedProjectId },
    })
    const page = this.api.assertSuccess('listSessions', listed, [200])
    const sessions = (page.body as { data: readonly HostedSession[] }).data
    const owners = sessions.filter(
      (session) =>
        session.projectId === this.hostedProjectId &&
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

  /** Reports whether an unmapped create exists, is absent, or cannot be proved. */
  async hostedCreateEvidence(): Promise<'session-exists' | 'none' | 'unknown'> {
    try {
      const listed = await this.api.generated.listSessions({
        path: { projectId: this.hostedProjectId },
      })
      if (listed.status !== 200) return 'unknown'
      const sessions = (listed.body as { data?: readonly HostedSession[] }).data
      if (!Array.isArray(sessions)) return 'unknown'
      const records = await this.records()
      const mapped = new Set(
        [...records.values()]
          .filter((record) => !record.deleted)
          .map((record) => record.hostedSessionId),
      )
      const requested = this.requestedSpec ?? {}
      return sessions.some(
        (session) =>
          session.projectId === this.hostedProjectId &&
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

  /** Links an owned hosted Session unless this login already maps it. */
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
    const existing = [...(await this.records()).values()].find(
      (record) =>
        !record.deleted && !record.stale && record.hostedSessionId === input.hostedSessionId,
    )
    if (existing !== undefined) {
      return { kind: 'existing', localSessionId: existing.localSessionId }
    }
    const session = await this.getOwnedSession(input.hostedSessionId)
    const primary = resolvePrimaryBinding(session)
    if (primary === null || primary.state === 'destroyed') {
      throw new OcboxError({
        code: 'INVALID_STATE',
        message: `Box ${input.hostedSessionId} has no machine to use (it may be destroyed); run \`ocbox start --new\` for a new box`,
        providerCode: 'MISSING_PRIMARY_BINDING',
        requestId: input.requestId,
      })
    }
    const now = this.now()
    const record: SandboxRecord = {
      deleted: false,
      stale: false,
      createdAt: now,
      hostedSandboxId: primary.sandboxId,
      hostedSessionId: session.id,
      localId: SandboxIdSchema.parse(this.createId()),
      localProjectId: input.localProjectId,
      localSessionId: input.localSessionId,
      spec: input.specification,
      updatedAt: now,
    }
    await this.saveRecord(record)
    return {
      kind: 'adopted',
      sandbox: this.sandboxOf(record, primary.state, now, input.specification, session),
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
    const now = this.now()
    this.sandboxes.set(record.localId, {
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
  /** The sync state key from the local mapping alone; `sourceCasTransport` checks the Session. */
  async sourceCasScope(sandboxId: string): Promise<string> {
    const requestId = toRequestId(null)
    const record = await this.record(sandboxId, requestId)
    if (record === undefined || record.deleted) throw notFoundSandbox(requestId)
    return casScope(this.api, record.hostedSessionId)
  }

  async sourceCasTransport(sandboxId: string, signal?: AbortSignal) {
    const requestId = toRequestId(null)
    const record = await this.record(sandboxId, requestId)
    if (record === undefined || record.deleted) throw notFoundSandbox(requestId)
    const owned = await this.mappedSession(record)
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
    return createCasTransport(this.api, record.hostedSessionId, signal)
  }

  async get(context: RequestContext, request: GetSandboxRequest): Promise<Sandbox | null> {
    const record = await this.record(request.sandboxId, context.requestId)
    if (record === undefined || record.deleted) return null
    const session = await this.executionSession(record)
    const primary = resolvePrimaryBinding(session)
    if (primary === null || primary.sandboxId !== record.hostedSandboxId) {
      throw new OcboxError({
        code: 'INVALID_STATE',
        message: 'The hosted primary binding changed for this sandbox',
        providerCode: 'PRIMARY_BINDING_CHANGED',
        requestId: context.requestId,
      })
    }
    const now = this.now()
    record.updatedAt = now
    return this.sandboxOf(record, primary.state, now, record.spec, session)
  }

  async list(context: RequestContext, request: ListSandboxesRequest): Promise<readonly Sandbox[]> {
    const page = await this.api.generated.listSessions({
      path: { projectId: this.hostedProjectId },
    })
    const listed = this.api.assertSuccess('listSessions', page, [200])
    const sessions = (listed.body as { data: readonly HostedSession[] }).data
    const out: Sandbox[] = []
    const records = await this.records()
    for (const session of sessions) {
      if (session.projectId !== this.hostedProjectId) continue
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
      const now = this.now()
      if (existing !== undefined) {
        existing.updatedAt = now
        out.push(this.sandboxOf(existing, primary.state, now, existing.spec, session))
      } else {
        void context
      }
    }
    return out
  }

  async assertProject(requestId: string): Promise<void> {
    const result = await this.api.generated.getProject({
      path: { projectId: this.hostedProjectId },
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
    this.api.assertSuccess('getProject', result, [200])
  }

  async getOwnedSession(hostedSessionId: string): Promise<HostedSession> {
    const result = await this.api.generated.getSession({ path: { sessionId: hostedSessionId } })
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
    const { body } = this.assertSuccess('getSession', result, [200])
    const session = HostedSessionSchema.parse(body) as HostedSession
    assertOwnedSession(session, this.hostedProjectId)
    return session
  }

  assertSuccess<T>(operation: string, result: ApiResult<T>, expected: readonly number[]) {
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
    return this.api.assertSuccess(operation, result, expected)
  }

  operationOf(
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

  sandboxOf(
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
        this.requestedSpec,
        hostedSession?.requestedSpec ?? null,
      ),
      updatedAt: observedAt,
    })
  }

  /** Persists the hosted Operation ID alongside the local lifecycle operation. */
  async lastHostedOperation(
    record: SandboxRecord,
    localOperationId: OperationContext['operationId'],
    hostedOperationId: string,
  ): Promise<void> {
    const current = (await this.records()).get(record.localId)
    if (current === undefined) return
    await this.saveRecord({
      ...current,
      lastHostedOperation: { hostedOperationId, localOperationId },
    })
  }

  async lastExecution(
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
    if (this.mappingScope === undefined) {
      this.sandboxes.set(record.localId, mutate(this.sandboxes.get(record.localId) ?? record))
      return
    }
    const scope = await this.scope()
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

  notFoundSandbox(requestId: RequestId): OcboxError {
    return notFoundSandbox(requestId)
  }
}

function notFoundSandbox(requestId: RequestId): OcboxError {
  return new OcboxError({
    code: 'SANDBOX_NOT_FOUND',
    message: 'The requested sandbox was not found',
    requestId,
  })
}
