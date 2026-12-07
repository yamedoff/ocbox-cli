import type { Operation as HostedOperation } from '../../api/generated/client.js'
import { envelopeOf, withRefusalEnvelope } from '../../api/client/errors.js'
import type { SandboxMutationResult } from '../contract/provider.js'
import type {
  CreateSandboxRequest,
  HostedCreateReplay,
  LifecycleMutationRequest,
} from '../contract/provider.js'
import type { OperationAction, OperationContext } from '../../domain/operation.js'
import type { SandboxSpec } from '../../domain/spec.js'
import { OcboxError } from '../../errors/index.js'
import type { HostedCreateBody } from '../../lifecycle/schema.js'
import { HostedCreateBodySchema } from '../../lifecycle/schema.js'
import type { HostedSessions } from './hosted-sessions.js'
import {
  hostedSecretReferenceIds,
  wireCreateBody,
  type SandboxRecord,
} from './hosted-specification.js'
import { assertOwnedSession, resolvePrimaryBinding } from './mapping.js'
import {
  DEFAULT_CREATE_POLL_MAX_MILLISECONDS,
  nextHealthyPollMilliseconds,
  waitForHostedOperation,
} from './operations.js'
import {
  admissionError,
  assertHostedMemoryMib,
  friendlyAdmissionFailure,
  sizeRefusalError,
} from './requested-spec.js'
import { Deadline, resolvePollDelayMilliseconds, sleepWithSignal } from './retry.js'
import type { HostedSession } from './wire.js'
import { toRequestId } from '../../api/client/errors.js'

const REFUSAL_DETAIL_KEYS = ['reason', 'reasonCode', 'nextStep', 'limitName', 'limitValue'] as const

/** Keeps a complete refusal envelope instead of applying the generic rewrite. */
function preserveRefusalEnvelope(error: unknown): never {
  if (error instanceof OcboxError) {
    const details = error.details
    if (details !== undefined && REFUSAL_DETAIL_KEYS.some((key) => key in details)) throw error
  }
  return friendlyAdmissionFailure(error)
}

export class HostedLifecycle {
  readonly #sessions: HostedSessions

  constructor(sessions: HostedSessions) {
    this.#sessions = sessions
  }

  /** Builds the persisted, replayable hosted create body in contract units. */
  hostedCreateRequestBody(specification: SandboxSpec): HostedCreateBody {
    if (this.#sessions.requestedSpec?.memory !== undefined)
      assertHostedMemoryMib(this.#sessions.requestedSpec.memory)
    const secretReferenceIds = hostedSecretReferenceIds(specification)
    const requestedSpec = this.#sessions.requestedSpec
    const requested =
      requestedSpec === undefined || Object.keys(requestedSpec).length === 0
        ? {}
        : {
            requestedSpec: {
              ...(requestedSpec.cpu === undefined ? {} : { cpu: String(requestedSpec.cpu) }),
              ...(requestedSpec.memory === undefined
                ? {}
                : { memory: String(requestedSpec.memory) }),
              ...(requestedSpec.image === undefined ? {} : { image: requestedSpec.image }),
              ...(requestedSpec.region === undefined ? {} : { region: requestedSpec.region }),
              ...(requestedSpec.runtime === undefined ? {} : { runtime: requestedSpec.runtime }),
              ...(requestedSpec.sizeId === undefined ? {} : { sizeId: requestedSpec.sizeId }),
              ...(requestedSpec.lifetimeSeconds === undefined
                ? {}
                : { lifetimeSeconds: requestedSpec.lifetimeSeconds }),
            },
          }
    return HostedCreateBodySchema.parse({
      ...requested,
      ...(secretReferenceIds.length === 0 ? {} : { secretReferenceIds }),
    })
  }

  /** Replays the persisted first create body under its original key. */
  async create(
    context: OperationContext,
    request: CreateSandboxRequest,
    replay?: HostedCreateReplay,
  ): Promise<SandboxMutationResult> {
    const sessions = this.#sessions
    await sessions.records()
    await sessions.assertProject(context.requestId)
    // Every send past the first resumes the mapping the earlier attempt wrote.
    const resumed =
      replay !== undefined && replay.attempt > 1
        ? await sessions.newestMappingForLocalSession(request.sessionId)
        : undefined
    if (resumed !== undefined) {
      const existing = (await sessions.records()).get(resumed.localId)
      if (existing !== undefined && !existing.deleted && !existing.stale) {
        let session: HostedSession | undefined
        try {
          session = await sessions.getOwnedSession(existing.hostedSessionId)
        } catch (error) {
          if (!(error instanceof OcboxError) || error.code !== 'SANDBOX_NOT_FOUND') throw error
          await sessions.saveRecord({ ...existing, stale: true, updatedAt: sessions.now() })
        }
        if (session !== undefined) {
          return this.resumeMappedCreate(context, request, existing, session, replay)
        }
      }
    }
    const body = replay?.body ?? this.hostedCreateRequestBody(request.specification)
    const created = await sessions.api.generated.createSession({
      path: { projectId: sessions.hostedProjectId },
      body: wireCreateBody(body),
      idempotencyKey: context.idempotencyKey,
    })
    if (created.status >= 400) {
      const envelope = envelopeOf(created.body)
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
    const started = sessions.assertSuccess('createSession', created, [200, 201, 202])
    const hostedOp = started.body as HostedOperation & { session?: HostedSession }
    const deadline = this.lifecycleDeadline()
    let record: SandboxRecord | undefined
    const remember = async (session: HostedSession): Promise<void> => {
      assertOwnedSession(session, sessions.hostedProjectId)
      const primary = resolvePrimaryBinding(session)
      const sandboxId = primary?.sandboxId ?? session.primarySandboxId
      const now = sessions.now()
      if (record === undefined) {
        record = await sessions.claimRecord({
          hostedSessionId: session.id,
          ...(sandboxId === null ? {} : { hostedSandboxId: sandboxId }),
          localId: resumed?.hostedSessionId === session.id ? resumed.localId : sessions.createId(),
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
      await sessions.saveRecord(next)
    }
    const rememberId = async (sessionId: string): Promise<void> => {
      if (record !== undefined) return
      record = await sessions.claimRecord({
        hostedSessionId: sessionId,
        localId: resumed?.hostedSessionId === sessionId ? resumed.localId : sessions.createId(),
        now: sessions.now(),
        replay: replay !== undefined && replay.attempt > 1,
        request,
      })
    }
    if (hostedOp.session !== undefined) await remember(hostedOp.session)
    else if (typeof hostedOp.sessionId === 'string') await rememberId(hostedOp.sessionId)
    if (record !== undefined)
      await sessions.lastHostedOperation(record, context.operationId, hostedOp.id)
    const waited = await waitForHostedOperation(sessions.api, hostedOp.id, {
      ...sessions.waitOptions,
      deadlineMilliseconds: deadline.remainingMilliseconds(),
      store: sessions.checkpointStore,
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
    const session = await this.waitForSession(hostedSessionId, deadline, async (observed) => {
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
    const now = sessions.now()
    const localId = record.localId
    const sandbox = sessions.sandboxOf(record, primary.state, now, request.specification, session)
    const operation = sessions.operationOf(context, {
      action: 'create',
      replay: started.meta.replay,
      sandboxId: localId,
      sessionId: request.sessionId,
      verifiedAt: now,
    })
    return { operation, sandbox }
  }

  /** Finishes a resumed create from its already-claimed mapping. */
  async resumeMappedCreate(
    context: OperationContext,
    request: CreateSandboxRequest,
    record: SandboxRecord,
    observed: HostedSession,
    replay: HostedCreateReplay | undefined,
  ): Promise<SandboxMutationResult> {
    const sessions = this.#sessions
    const usable =
      resolvePrimaryBinding(observed) !== null && observed.normalizedState === 'running'
    if (usable) {
      const observedAt = sessions.now()
      return {
        operation: sessions.operationOf(context, {
          action: 'create',
          replay: true,
          sandboxId: record.localId,
          sessionId: request.sessionId,
          verifiedAt: observedAt,
        }),
        sandbox: sessions.sandboxOf(
          record,
          resolvePrimaryBinding(observed)?.state ?? 'stopped',
          observedAt,
          request.specification,
          observed,
        ),
      }
    }
    return this.finishPendingCreate(context, request, record, observed, replay)
  }

  /** Waits on a mapped create whose Session is still coming up. */
  async finishPendingCreate(
    context: OperationContext,
    request: CreateSandboxRequest,
    record: SandboxRecord,
    observed: HostedSession,
    replay: HostedCreateReplay | undefined,
  ): Promise<SandboxMutationResult> {
    const sessions = this.#sessions
    const deadline = this.lifecycleDeadline()
    let latest = observed
    let saved = record
    const session = await this.waitForSession(record.hostedSessionId, deadline, async (polled) => {
      latest = polled
      saved = {
        ...saved,
        ...(polled.primarySandboxId === null ? {} : { hostedSandboxId: polled.primarySandboxId }),
        updatedAt: sessions.now(),
      }
      await sessions.saveRecord(saved)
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
    const observedAt = sessions.now()
    const sandbox = sessions.sandboxOf(
      saved,
      primary.state,
      observedAt,
      request.specification,
      session,
    )
    return {
      operation: sessions.operationOf(context, {
        action: 'create',
        replay: true,
        sandboxId: saved.localId,
        sessionId: request.sessionId,
        verifiedAt: observedAt,
      }),
      sandbox,
    }
  }

  async start(
    context: OperationContext,
    request: LifecycleMutationRequest,
  ): Promise<SandboxMutationResult> {
    return this.mutate(context, request, 'start', 'running')
  }

  async pause(
    context: OperationContext,
    request: LifecycleMutationRequest,
  ): Promise<SandboxMutationResult> {
    return this.mutate(context, request, 'stop', 'stopped')
  }

  async resume(
    context: OperationContext,
    request: LifecycleMutationRequest,
  ): Promise<SandboxMutationResult> {
    return this.mutate(context, request, 'resume', 'running')
  }

  async stop(
    context: OperationContext,
    request: LifecycleMutationRequest,
  ): Promise<SandboxMutationResult> {
    return this.mutate(context, request, 'stop', 'stopped')
  }

  async destroy(
    context: OperationContext,
    request: LifecycleMutationRequest,
  ): Promise<SandboxMutationResult> {
    return this.mutate(context, request, 'destroy', 'deleted')
  }

  lifecycleDeadline(): Deadline {
    return new Deadline(
      this.#sessions.waitOptions.deadlineMilliseconds ??
        this.#sessions.waitOptions.maxWaitMilliseconds ??
        5 * 60_000,
      this.#sessions.waitOptions.now,
    )
  }

  /** Applies the remaining lifecycle deadline to calls before the operation wait. */
  async boundedPreWait<Result>(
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

  async waitForSession(
    hostedSessionId: string,
    deadline: Deadline,
    complete: (session: HostedSession) => Promise<boolean>,
    allowDeleted = false,
  ): Promise<HostedSession | null> {
    const sessions = this.#sessions
    let attempt = 0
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
        const session = await sessions.getOwnedSession(hostedSessionId)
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
      const healthyPoll = sessions.waitOptions.healthyPollMilliseconds
      if (healthy && healthyPoll !== undefined) {
        healthyWait = nextHealthyPollMilliseconds(
          healthyWait,
          healthyPoll,
          sessions.waitOptions.healthyPollMaxMilliseconds ?? DEFAULT_CREATE_POLL_MAX_MILLISECONDS,
        )
      }
      await (sessions.waitOptions.sleep ?? sleepWithSignal)(
        Math.min(
          healthy && healthyWait !== undefined
            ? healthyWait
            : resolvePollDelayMilliseconds({
                attempt,
                retryAfterSeconds,
                policy: sessions.waitOptions.policy,
                random: sessions.waitOptions.random,
              }),
          deadline.remainingMilliseconds(),
        ),
      )
    }
  }

  async confirmDeleted(hostedSessionId: string, deadline: Deadline): Promise<void> {
    await this.waitForSession(
      hostedSessionId,
      deadline,
      async (session) =>
        resolvePrimaryBinding(session) === null &&
        (session.normalizedState === 'destroyed' ||
          (session.normalizedState === 'failed' && session.rawState === 'admission_denied')),
      true,
    )
  }

  async mutate(
    context: OperationContext,
    request: LifecycleMutationRequest,
    action: Extract<OperationAction, 'start' | 'resume' | 'stop' | 'destroy'>,
    expected: 'running' | 'paused' | 'stopped' | 'deleted',
  ): Promise<SandboxMutationResult> {
    const sessions = this.#sessions
    const deadline = this.lifecycleDeadline()
    const record = await sessions.record(request.sandboxId, context.requestId)
    if (record === undefined) throw sessions.notFoundSandbox(context.requestId)
    await this.boundedPreWait(
      sessions.assertProject(context.requestId),
      deadline,
      context.requestId,
    )
    const invoke = {
      destroy: () =>
        sessions.api.generated.destroySession({
          path: { sessionId: record.hostedSessionId },
          idempotencyKey: context.idempotencyKey,
        }),
      start: () =>
        sessions.api.generated.startSession({
          path: { sessionId: record.hostedSessionId },
          idempotencyKey: context.idempotencyKey,
        }),
      resume: () =>
        sessions.api.generated.startSession({
          path: { sessionId: record.hostedSessionId },
          idempotencyKey: context.idempotencyKey,
        }),
      stop: () =>
        sessions.api.generated.stopSession({
          path: { sessionId: record.hostedSessionId },
          idempotencyKey: context.idempotencyKey,
        }),
    }[action]
    if (!(action === 'destroy' && record.deleted)) {
      await this.boundedPreWait(sessions.mappedSession(record), deadline, context.requestId)
    }
    const initiated = await invoke()
    if (initiated.status === 404) {
      await sessions.saveRecord({ ...record, stale: true, updatedAt: sessions.now() })
      throw sessions.staleMapping(context.requestId)
    }
    let replay = initiated.replay
    let waitedRequestId = initiated.requestId
    try {
      const started = sessions.assertSuccess(`${action}Session`, initiated, [200, 202])
      replay = started.meta.replay
      const hostedOp = started.body as HostedOperation
      await sessions.lastHostedOperation(record, context.operationId, hostedOp.id)
      const waited = await waitForHostedOperation(sessions.api, hostedOp.id, {
        ...sessions.waitOptions,
        deadlineMilliseconds: deadline.remainingMilliseconds(),
        store: sessions.checkpointStore,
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
      const session = await sessions.getOwnedSession(record.hostedSessionId)
      if (session.normalizedState !== 'destroying' && session.normalizedState !== 'destroyed')
        throw error
    }
    if (expected === 'deleted') {
      await this.confirmDeleted(record.hostedSessionId, deadline)
      const now = sessions.now()
      record.updatedAt = now
      await sessions.saveRecord({ ...record, deleted: true })
      const sandbox = sessions.sandboxOf(record, 'stopped', now, record.spec, null, 'deleted')
      const operation = sessions.operationOf(context, {
        action,
        replay,
        sandboxId: record.localId,
        sessionId: record.localSessionId,
        verifiedAt: now,
      })
      return { operation, sandbox }
    }
    const session = await sessions.mappedSession(record)
    const now = sessions.now()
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
    const sandbox = sessions.sandboxOf(record, primary.state, now, record.spec, session, expected)
    const operation = sessions.operationOf(context, {
      action,
      replay,
      sandboxId: record.localId,
      sessionId: record.localSessionId,
      verifiedAt: now,
    })
    return { operation, sandbox }
  }
}
