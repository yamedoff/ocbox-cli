import { createHash, randomUUID } from 'node:crypto'
import { type ProjectConfig, toSandboxSpec } from '../config/index.js'
import {
  assertCapabilitySupported,
  assertSessionTransition,
  BindingIdSchema,
  IdempotencyKeySchema,
  type Operation,
  type OperationAction,
  type OperationContext,
  OperationIdSchema,
  OperationSchema,
  type ProjectId,
  ProjectIdSchema,
  RequestIdSchema,
  type Sandbox,
  type SandboxProvider,
  type Session,
  SessionIdSchema,
  SessionSchema,
  UtcTimestampSchema,
} from '../contracts.js'
import { OcboxError } from '../errors/index.js'
import { isLocalOcboxError } from '../errors/local-error.js'
import { INVALID_SESSION_ID_MESSAGE } from '../errors/messages.js'
import type { ExecutionTarget } from '../execution/service.js'
import { FakeSandboxProvider } from '../providers/fake/provider.js'
import { OcboxSandboxProvider } from '../providers/ocbox/provider.js'
import { isHostedCreateRefusal } from '../providers/ocbox/requested-spec.js'
import type { ProviderRegistry } from '../providers/registry.js'
import { AtomicStoreCancelledError, AtomicStoreConflictError } from './atomic-json-store.js'
import { type CancellationResult, executionError } from './cancellation.js'
import type { LifecycleProjectState, PendingCreateBody } from './schema.js'
import type { LifecycleStore } from './store.js'

type LifecycleAction = Extract<
  OperationAction,
  'create' | 'start' | 'resume' | 'pause' | 'stop' | 'destroy'
>

/** A create intent that can no longer be resumed, and what it saw. */
interface CreateIntentExhaustion {
  readonly resumes: number
  readonly hostedSessionId?: string
}

export interface SessionView {
  readonly selected: boolean
  readonly session: Session
  readonly sandbox: Sandbox | null
  /**
   * The running local Operation, when one is in flight. `operation.id` is a
   * CLI-local ID that names nothing on the hosted API; structured output prints
   * it as `localOperationId`.
   */
  readonly operation: Operation | null
  /**
   * The hosted Operation ID that ran the current (or last) local Operation, so
   * `ocbox operation get` receives an ID the API accepts. Only a hosted
   * provider that recorded one sets it.
   */
  readonly hostedOperationId?: string | undefined
  readonly capabilities: Awaited<ReturnType<SandboxProvider['capabilities']>>
  /** The hosted project ID users see in the API and opencloudbox.toml, when configured. */
  readonly hostedProjectId?: string | undefined
  /** Set by destroy: a hosted resource was deleted, or only local state was removed. */
  readonly destroyOutcome?: 'hosted' | 'local'
  /** Set by start: the previously selected Session was destroyed, so a new one was created. */
  readonly startedNewAfterDestroy?: boolean
}

export interface LifecycleServiceOptions {
  readonly config: ProjectConfig
  readonly projectId: ProjectId
  readonly store: LifecycleStore
  readonly registry: ProviderRegistry
  readonly now?: () => Date
  readonly createId?: () => string
  readonly signal?: AbortSignal
}

/** Hosted Session ids as the API prints them, e.g. `ses_0123…`. */
const HOSTED_SESSION_ID_PATTERN = /^ses_[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
/** Hosted box (sandbox binding) ids as the API prints them, e.g. `bnd_0123…`. */
const HOSTED_BOX_ID_PATTERN = /^bnd_[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/

function copyState(state: LifecycleProjectState): LifecycleProjectState {
  return structuredClone(state)
}

/** Orchestrates persisted Session operations over the provider-neutral port. */
export class LifecycleService {
  readonly #config: ProjectConfig
  readonly #projectId: ProjectId
  readonly #store: LifecycleStore
  readonly #registry: ProviderRegistry
  readonly #now: () => Date
  readonly #createId: () => string
  readonly #signal: AbortSignal | undefined

  #timestamp() {
    return UtcTimestampSchema.parse(this.#now().toISOString())
  }

  constructor(options: LifecycleServiceOptions) {
    this.#config = options.config
    this.#projectId = options.projectId
    this.#store = options.store
    this.#registry = options.registry
    this.#now = options.now ?? (() => new Date())
    this.#createId = options.createId ?? randomUUID
    this.#signal = options.signal
  }

  /**
   * `createOnlyFlags` names the box-shape flags the caller passed (`--size`,
   * `--cpu`, …). They only shape a new box, so starting an existing one with
   * them is refused instead of silently ignoring what the user asked for.
   */
  async start(createNew = false, createOnlyFlags: readonly string[] = []): Promise<SessionView> {
    const state = await this.#store.load()
    const selected =
      state.activeSessionId === null ? undefined : state.sessions[state.activeSessionId]
    if (
      !createNew &&
      selected !== undefined &&
      selected.state !== 'destroyed' &&
      createOnlyFlags.length > 0
    ) {
      const named = createOnlyFlags.map((flag) => `--${flag}`).join(', ')
      throw new OcboxError({
        code: 'INVALID_SPEC',
        message:
          `${named} ${createOnlyFlags.length === 1 ? 'applies' : 'apply'} only when a box is ` +
          `created, and the selected box ${selected.id} already exists. Add --new to create a ` +
          `new box with ${createOnlyFlags.length === 1 ? 'it' : 'them'}, or leave ` +
          `${createOnlyFlags.length === 1 ? 'it' : 'them'} out to start this box.`,
        requestId: RequestIdSchema.parse(this.#createId()),
        details: { sessionId: selected.id },
      })
    }
    if (createNew || selected === undefined) return this.#createSession(createNew)
    if (selected.state === 'destroyed') {
      const view = await this.#createSession(true)
      return { ...view, startedNewAfterDestroy: true }
    }
    if (selected.state === 'creating') return this.#continueCreate(selected)
    if (selected.state === 'active') return this.#refreshActive(selected)
    if (selected.state === 'paused') return this.#runMutation(selected.id, 'resume')
    if (selected.state === 'stopped') return this.#runMutation(selected.id, 'start')
    if (['pausing', 'stopping', 'resuming'].includes(selected.state)) {
      const operation =
        selected.currentOperationId === null
          ? undefined
          : state.operations[selected.currentOperationId]
      if (
        operation?.action === 'pause' ||
        operation?.action === 'stop' ||
        operation?.action === 'resume' ||
        operation?.action === 'start'
      ) {
        return this.#runMutation(selected.id, operation.action)
      }
    }
    if (selected.state === 'error') {
      throw this.#invalidState(
        selected,
        `Session ${selected.id} is in state error; run \`ocbox start --new\` to create a new Session, or \`ocbox destroy --yes\` to remove it.`,
      )
    }
    throw this.#invalidState(
      selected,
      `Session ${selected.id} cannot be started from ${selected.state}; select or create another Session explicitly`,
    )
  }

  pause(sessionId?: string): Promise<SessionView> {
    return this.#withResolvedSession(sessionId, (session) => this.#runMutation(session.id, 'pause'))
  }

  stop(sessionId?: string): Promise<SessionView> {
    return this.#withResolvedSession(sessionId, (session) => this.#runMutation(session.id, 'stop'))
  }

  destroy(sessionId?: string): Promise<SessionView> {
    return this.#withResolvedSession(sessionId, async (session) => {
      if (session.state === 'destroyed') return this.#view(session.id)
      // A failed start can leave its create Operation current (ambiguous) or a
      // Session with no binding (definite). Give the current Operation one
      // bounded chance to finish before destroying what the provider owns.
      await this.#reconcileForDestroy(session.id)
      const state = await this.#store.load()
      const latest = state.sessions[session.id]
      if (latest === undefined) throw this.#notFound(session.id)
      if (latest.state === 'destroyed') return this.#view(session.id)
      const sandboxId = this.#destroyTarget(state, latest)
      if (sandboxId === undefined) {
        const view = await this.#completeLocalDestroy(session.id)
        return { ...view, destroyOutcome: 'local' }
      }
      const view = await this.#runMutation(session.id, 'destroy', sandboxId)
      return { ...view, destroyOutcome: 'hosted' }
    })
  }

  async #reconcileForDestroy(sessionId: Session['id']): Promise<void> {
    const state = await this.#store.load()
    const session = state.sessions[sessionId]
    if (session === undefined || session.currentOperationId === null) return
    const operation = state.operations[session.currentOperationId]
    if (operation === undefined || operation.action === 'destroy') return
    try {
      switch (operation.action) {
        case 'create':
          await this.#continueCreate(session)
          break
        case 'start':
        case 'pause':
        case 'stop':
        case 'resume':
          await this.#runMutation(session.id, operation.action)
          break
        default:
          break
      }
    } catch {
      // One bounded reconcile attempt. Destroy still removes whatever the
      // provider owns, even when the Operation cannot reach a terminal state.
    }
  }

  /**
   * The local Sandbox to destroy: the active binding when it is still known,
   * otherwise the hosted mapping the provider persisted before a binding was
   * created. A Session with neither has no hosted resource and is removed locally.
   */
  #destroyTarget(state: LifecycleProjectState, session: Session): Sandbox['id'] | undefined {
    const binding = session.bindings.find((candidate) => candidate.releasedAt === null)
    const mapped = Object.values(state.hostedMappings)
      .flatMap((records) => Object.values(records))
      .filter((record) => record.localSessionId === session.id && !record.deleted)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    if (binding !== undefined) {
      const known =
        state.sandboxes[binding.sandboxId] !== undefined ||
        mapped.some((record) => record.localId === binding.sandboxId)
      if (known) return binding.sandboxId
    }
    return mapped[0]?.localId
  }

  async #completeLocalDestroy(sessionId: Session['id']): Promise<SessionView> {
    const now = this.#timestamp()
    await this.#update((current) => {
      const next = copyState(current)
      const session = next.sessions[sessionId]
      if (session === undefined) throw this.#notFound(sessionId)
      if (session.state === 'destroyed') return next
      if (session.currentOperationId !== null) {
        const existing = next.operations[session.currentOperationId]
        if (existing !== undefined && existing.status === 'running') {
          next.operations[existing.id] = OperationSchema.parse({
            ...existing,
            status: 'failed',
            completedAt: now,
          })
          delete next.pendingCreateSpecs[existing.id]
          delete next.pendingCreateBodies[existing.id]
        }
      }
      next.sessions[sessionId] = SessionSchema.parse({
        ...session,
        state: 'destroyed',
        bindings: session.bindings.map((binding) =>
          binding.releasedAt === null ? { ...binding, releasedAt: now } : binding,
        ),
        currentOperationId: null,
        providerVerifiedAt: now,
        sandboxDeletionVerifiedAt: now,
        updatedAt: now,
      })
      if (next.activeSessionId === sessionId) next.activeSessionId = null
      return next
    })
    return this.#view(sessionId)
  }

  async use(sessionRef: string): Promise<SessionView> {
    // Accepts the same three forms as every other Session-taking command: a
    // local UUID/ULID, a hosted `ses_` Session ID, or a hosted `bnd_` box ID.
    // A hosted box this login does not track is adopted (read from the API and
    // linked to a new local Session) and selected, so `exec`, `sync` and the
    // lifecycle commands work on it like on a box `ocbox start` created. This
    // is the only path that selects an adopted box; every other command
    // resolves one without touching the selection.
    const reference = sessionRef.trim()
    let session: Session
    if (HOSTED_SESSION_ID_PATTERN.test(reference)) {
      session = await this.#useHostedSession(reference)
    } else if (HOSTED_BOX_ID_PATTERN.test(reference)) {
      const boxSession = await this.#adoptBox(reference)
      session = boxSession
    } else {
      session = await this.#resolveSession(sessionRef)
    }
    await this.#update((current) => {
      if (current.sessions[session.id] === undefined) throw this.#notFound(session.id)
      return { ...current, activeSessionId: session.id }
    })
    return this.#view(session.id)
  }

  /** A hosted `ses_` reference for `use`: adopt it if untracked, selecting it. */
  async #useHostedSession(hostedSessionId: string): Promise<Session> {
    const state = await this.#store.load()
    const mapped = this.#sessionForHostedSession(state, hostedSessionId)
    if (mapped !== undefined) return mapped
    const view = await this.#adopt(hostedSessionId, true)
    const session = (await this.#store.load()).sessions[view.session.id]
    if (session === undefined) throw this.#notFound(view.session.id)
    return session
  }

  /**
   * Links a hosted box to local state by its server id. A box this login
   * already maps resolves through its existing local Session; any other owned
   * box is read from the API and linked to a new local Session, so `exec`,
   * `sync` and the lifecycle commands work on it like on a box `ocbox start`
   * created.
   *
   * `select` is only true for `use`. Every other command resolves a box to act
   * on it once; selecting it as a side effect would silently move the user's
   * next plain `ocbox exec` onto a different box.
   */
  async #adopt(hostedSessionId: string, select: boolean): Promise<SessionView> {
    const requestId = RequestIdSchema.parse(this.#createId())
    const provider = this.#provider(requestId)
    if (!(provider instanceof OcboxSandboxProvider)) throw this.#invalidSessionId()
    const localSessionId = SessionIdSchema.parse(this.#createId())
    const adopted = await this.#abortable(
      provider.adoptHostedSession({
        requestId,
        hostedSessionId,
        localProjectId: this.#projectId,
        localSessionId,
        specification: toSandboxSpec(this.#config),
      }),
      requestId,
    )
    if (adopted.kind === 'existing') {
      const existing = SessionIdSchema.safeParse(adopted.localSessionId)
      const state = await this.#store.load()
      if (!existing.success || state.sessions[existing.data] === undefined)
        throw this.#notFound(localSessionId)
      return select ? this.use(existing.data) : this.#view(existing.data)
    }
    const { sandbox } = adopted
    const observedAt = sandbox.lifecycle.observedAt
    const normalized = sandbox.lifecycle.normalizedState
    const sessionState =
      normalized === 'running' ? 'active' : normalized === 'paused' ? 'paused' : 'stopped'
    await this.#update((current) => {
      const next = copyState(current)
      next.sandboxes[sandbox.id] = sandbox
      next.sessions[localSessionId] = SessionSchema.parse({
        id: localSessionId,
        projectId: this.#projectId,
        state: sessionState,
        bindings: [
          {
            id: BindingIdSchema.parse(this.#createId()),
            sessionId: localSessionId,
            sandboxId: sandbox.id,
            role: 'primary',
            ordinal: 0,
            boundAt: observedAt,
            releasedAt: null,
          },
        ],
        currentOperationId: null,
        providerVerifiedAt: observedAt,
        sandboxDeletionVerifiedAt: null,
        createdAt: observedAt,
        updatedAt: observedAt,
      })
      if (select) next.activeSessionId = localSessionId
      return next
    })
    return this.#view(localSessionId)
  }

  async status(sessionId?: string): Promise<SessionView> {
    const session = await this.#resolveSession(sessionId)
    const view = await this.#view(session.id)
    if (view.sandbox === null || session.state === 'destroyed') return view
    const requestId = RequestIdSchema.parse(this.#createId())
    const observed = await this.#provider(requestId).get(
      { requestId, issuedAt: this.#timestamp() },
      { sandboxId: view.sandbox.id },
    )
    if (observed === null) {
      throw new OcboxError({
        code: 'SANDBOX_NOT_FOUND',
        message: 'The sandbox mapping is unavailable for this login, API, or project',
        requestId,
      })
    }
    return { ...view, sandbox: observed }
  }

  async cancelExecution(
    executionId?: string,
    sandboxId?: string,
    waitMilliseconds = 30_000,
  ): Promise<CancellationResult> {
    const state = await this.#store.load()
    const sandbox =
      sandboxId === undefined
        ? this.#sandboxFor(state, await this.#resolveSession())
        : Object.values(state.sandboxes).find(
            (candidate) => candidate.id === sandboxId && candidate.projectId === this.#projectId,
          )
    const requestId = RequestIdSchema.parse(this.#createId())
    if (sandbox === undefined)
      throw executionError(
        requestId,
        'The requested local Sandbox was not found',
        'SANDBOX_NOT_FOUND',
      )
    const provider = this.#provider(requestId)
    if (!(provider instanceof OcboxSandboxProvider) && !(provider instanceof FakeSandboxProvider)) {
      throw new OcboxError({
        code: 'CAPABILITY_UNSUPPORTED',
        message: 'Provider does not support cancellation from another terminal',
        requestId,
      })
    }
    const result = await provider.cancelSandboxExecution(
      sandbox.id,
      executionId,
      waitMilliseconds,
      this.#signal,
    )
    // The command prints the ID it was given. The provider may resolve a
    // CLI-local alias to its hosted counterpart; that mapping stays internal.
    return executionId === undefined ? result : { ...result, executionId }
  }

  /**
   * Resolves the provider-neutral execution target for `ocbox exec`. This is the
   * single composition point between the lifecycle state and the execution port:
   * it selects `--session` or the active Session, enforces the v0.1 single primary
   * running Sandbox binding, and never creates or replaces a Session or Sandbox.
   */
  /**
   * Resolves a Session reference (local UUID/ULID, hosted `ses_` ID or hosted
   * `bnd_` box ID) to the local Session ID `executionTarget` accepts. `ocbox
   * exec` calls this before its own grammar, which only knows local IDs, so a
   * hosted reference copied from `session list` works there too.
   */
  async resolveSessionForExecution(sessionRef: string): Promise<Session['id']> {
    return (await this.#resolveSession(sessionRef)).id
  }

  async executionTarget(sessionId?: string): Promise<ExecutionTarget> {
    const selected = await this.#resolveSession(sessionId)
    const state = await this.#store.load()
    const session = state.sessions[selected.id]
    if (session === undefined) throw this.#notFound(selected.id)
    if (session.state !== 'active') {
      const recovery = session.state === 'stopped' ? '; run `ocbox start` to resume it.' : ''
      throw this.#invalidState(
        session,
        `Session ${session.id} is ${session.state}; ocbox exec requires an active Session${recovery}`,
      )
    }

    const activeBindings = session.bindings.filter((binding) => binding.releasedAt === null)
    if (activeBindings.length > 1) {
      throw this.#invalidState(
        session,
        `Session ${session.id} has ambiguous active Sandbox bindings; v0.1 permits exactly one`,
      )
    }
    const binding = activeBindings[0]
    if (binding === undefined || binding.role !== 'primary') {
      throw this.#invalidState(
        session,
        `Session ${session.id} has no active primary Sandbox binding; run ocbox start`,
      )
    }
    const sandbox = state.sandboxes[binding.sandboxId]
    if (sandbox === undefined || sandbox.projectId !== session.projectId) {
      throw new OcboxError({
        code: 'SANDBOX_NOT_FOUND',
        message: `Session ${session.id} primary Sandbox binding is missing`,
        requestId: RequestIdSchema.parse(this.#createId()),
        details: { sessionId: session.id },
      })
    }
    if (sandbox.lifecycle.normalizedState !== 'running') {
      throw this.#invalidState(
        session,
        `Session ${session.id} Sandbox is ${sandbox.lifecycle.normalizedState}; run ocbox start`,
      )
    }

    const requestId = RequestIdSchema.parse(this.#createId())
    const provider = this.#provider(requestId)
    const capabilities = await provider.capabilities({
      requestId,
      issuedAt: this.#timestamp(),
    })
    if (!capabilities.execution.streaming || !capabilities.execution.cancellation) {
      throw new OcboxError({
        code: 'CAPABILITY_UNSUPPORTED',
        message: `Provider ${provider.name} does not support streaming cancellable execution`,
        requestId,
        details: { provider: provider.name },
      })
    }
    const observed = await provider.get(
      { requestId, issuedAt: this.#timestamp() },
      { sandboxId: sandbox.id },
    )
    if (observed === null) {
      throw new OcboxError({
        code: 'SANDBOX_NOT_FOUND',
        message: 'The sandbox mapping is unavailable for this login, API, or project',
        requestId,
      })
    }
    if (observed.lifecycle.normalizedState !== 'running') {
      throw this.#invalidState(session, 'The provider sandbox is not running; run ocbox start')
    }
    return { session, sandbox: observed, capabilities, provider }
  }

  async list(includeDestroyed = false): Promise<readonly SessionView[]> {
    const before = await this.#store.load()
    // `error` records an ambiguous command outcome, not an immutable provider
    // state. Re-read bound resources so a later successful remote transition is
    // reflected here just as it is in `session list`. An unavailable read keeps
    // the local error row; it must not make an otherwise useful list disappear.
    for (const session of Object.values(before.sessions)) {
      if (session.state === 'error') await this.#reconcileError(session)
    }
    const state = await this.#store.load()
    return Promise.all(
      Object.values(state.sessions)
        .filter((session) => includeDestroyed || session.state !== 'destroyed')
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
        .map((session) => this.#viewFromState(state, session.id)),
    )
  }

  /** Provider-observed recovery from an error row whose mutation has settled. */
  async #reconcileError(session: Session): Promise<void> {
    if (session.currentOperationId !== null) return
    const state = await this.#store.load()
    const binding = session.bindings.find((candidate) => candidate.releasedAt === null)
    const sandbox = binding === undefined ? undefined : state.sandboxes[binding.sandboxId]
    if (sandbox === undefined) return
    const requestId = RequestIdSchema.parse(this.#createId())
    let observed: Sandbox | null
    try {
      observed = await this.#provider(requestId).get(
        { requestId, issuedAt: this.#timestamp() },
        { sandboxId: sandbox.id },
      )
    } catch {
      return
    }
    if (observed === null || observed.id !== sandbox.id) return
    const target =
      observed.lifecycle.normalizedState === 'running'
        ? 'active'
        : observed.lifecycle.normalizedState === 'paused'
          ? 'paused'
          : observed.lifecycle.normalizedState === 'stopped'
            ? 'stopped'
            : null
    if (target === null || observed.lifecycle.observedAt < session.updatedAt) return
    await this.#update((current) => {
      const next = copyState(current)
      const latest = next.sessions[session.id]
      if (latest === undefined || latest.state !== 'error' || latest.currentOperationId !== null) {
        return next
      }
      const currentBinding = latest.bindings.find((candidate) => candidate.releasedAt === null)
      if (
        currentBinding?.sandboxId !== sandbox.id ||
        observed === null ||
        observed.lifecycle.observedAt < latest.updatedAt
      ) {
        return next
      }
      assertSessionTransition(latest.state, target, {
        transitionStartedAt: latest.updatedAt,
        providerObservation: observed.lifecycle,
      })
      next.sandboxes[sandbox.id] = observed
      next.sessions[session.id] = SessionSchema.parse({
        ...latest,
        state: target,
        providerVerifiedAt: observed.lifecycle.observedAt,
        updatedAt: observed.lifecycle.observedAt,
      })
      return next
    })
  }

  async #createSession(forceNew: boolean): Promise<SessionView> {
    const requestId = RequestIdSchema.parse(this.#createId())
    const operationId = OperationIdSchema.parse(this.#createId())
    const sessionId = SessionIdSchema.parse(this.#createId())
    const now = this.#timestamp()
    const operation = OperationSchema.parse({
      id: operationId,
      requestId,
      sessionId,
      sandboxId: null,
      action: 'create',
      status: 'running',
      idempotencyKey: IdempotencyKeySchema.parse(`create:${sessionId}:${operationId}`),
      idempotencyResolution: null,
      providerVerifiedAt: null,
      createdAt: now,
      startedAt: now,
      completedAt: null,
    })
    const session = SessionSchema.parse({
      id: sessionId,
      projectId: this.#projectId,
      state: 'creating',
      bindings: [],
      currentOperationId: operationId,
      providerVerifiedAt: null,
      sandboxDeletionVerifiedAt: null,
      createdAt: now,
      updatedAt: now,
    })
    const spec = toSandboxSpec(this.#config)
    // Refuse the spec before an intent is saved, so a local rule about this
    // config never leaves a reserved key behind. Only a hosted provider with
    // stored request settings can be refused here; the fake has no rule.
    if (this.#config.provider.name === 'ocbox') {
      const provider = this.#provider(requestId)
      if (provider instanceof OcboxSandboxProvider) provider.hostedCreateRequestBody(spec)
    }
    let reserved = false
    await this.#update((current) => {
      if (!forceNew && current.activeSessionId !== null) return current
      const next = copyState(current)
      next.sessions[sessionId] = session
      next.operations[operationId] = operation
      next.operationAttempts[operationId] = 1
      next.pendingCreateSpecs[operationId] = spec
      next.activeSessionId = sessionId
      reserved = true
      return next
    })
    if (!reserved) return this.start(false)
    return this.#continueCreate(session)
  }

  async #continueCreate(session: Session): Promise<SessionView> {
    if (session.currentOperationId === null)
      throw this.#invalidState(session, 'Create Operation is missing')
    let operation: Operation | undefined
    let attempt = 0
    let specification: ReturnType<typeof toSandboxSpec> | undefined
    let stored: PendingCreateBody | undefined
    let exhausted: CreateIntentExhaustion | undefined
    await this.#update((current) => {
      const next = copyState(current)
      const latest = next.sessions[session.id]
      if (latest?.state !== 'creating' || latest.currentOperationId === null) return next
      operation = next.operations[latest.currentOperationId]
      specification = next.pendingCreateSpecs[latest.currentOperationId]
      if (operation === undefined || specification === undefined) {
        throw this.#invalidState(latest, 'Create recovery data is incomplete')
      }
      attempt = (next.operationAttempts[operation.id] ?? 0) + 1
      // The first attempt was reserved when the Operation was persisted.
      if (next.operationAttempts[operation.id] === 1) attempt = 1
      next.operationAttempts[operation.id] = attempt
      // A hosted create whose first answer was lost is resumed by replaying
      // the exact body first sent under the persisted key, never by rebuilding
      // the request from today's config. The fake provider keeps no hosted
      // body, so nothing is stored for it. `sends` is this counter's own: the
      // Operation's `attempt` stays 1 on the first resume by design, while a
      // send past the first is what makes the next one a replay.
      if (this.#config.provider.name === 'ocbox') {
        const provider = this.#provider(operation.requestId)
        if (provider instanceof OcboxSandboxProvider) {
          const previous = next.pendingCreateBodies[operation.id]
          const reachedCeiling = this.#createAttemptsExhausted(previous)
          if (reachedCeiling !== undefined) {
            // The intent has had its bounded chances and every one was
            // unanswered. Clear it here, under the same lock, so the next
            // `start` is a fresh create under a fresh key, and give the
            // caller nothing to replay.
            exhausted = reachedCeiling
            delete next.pendingCreateBodies[operation.id]
            delete next.pendingCreateSpecs[operation.id]
            delete next.operations[operation.id]
            delete next.operationAttempts[operation.id]
            delete next.sessions[session.id]
            if (next.activeSessionId === session.id) next.activeSessionId = null
            return next
          }
          next.pendingCreateBodies[operation.id] = {
            ...previous,
            body: previous?.body ?? provider.hostedCreateRequestBody(specification),
            sends: (previous?.sends ?? 0) + 1,
            ...(previous?.firstSentAt === undefined ? { firstSentAt: this.#timestamp() } : {}),
          }
          stored = next.pendingCreateBodies[operation.id]
        }
      }
      return next
    })
    if (exhausted !== undefined) throw this.#createExhausted(exhausted)
    if (operation === undefined || specification === undefined) return this.#view(session.id)
    const provider = this.#provider(operation.requestId)
    const context: OperationContext = {
      requestId: operation.requestId,
      issuedAt: operation.createdAt,
      operationId: operation.id,
      idempotencyKey: operation.idempotencyKey,
      attempt,
    }
    const sends = stored?.sends ?? 0
    const replay =
      stored === undefined
        ? undefined
        : {
            body: stored.body,
            attempt: stored.sends,
            resumeCeiling: LifecycleService.CREATE_RESUME_CEILING,
          }
    const reserved = operation
    try {
      const result = await this.#abortable(
        provider.create(
          context,
          {
            projectId: this.#projectId,
            sessionId: session.id,
            specification,
            adoption: {
              strategy: 'metadata_search_then_adopt',
              metadata: { sessionId: session.id, operationId: reserved.id },
            },
          },
          replay,
        ),
        reserved.requestId,
      )
      return this.#complete(session.id, result.operation, result.sandbox, 'active')
    } catch (error) {
      // `replayed` describes the send that just ran: a send past the first
      // under this key carries the first send's stored bytes, so a definite
      // refusal to it is the key's own answer. A first send (or a provider
      // with no stored body) cannot make that claim.
      await this.#recordFailure(session.id, reserved, error, sends > 1)
      throw error
    }
  }

  /**
   * How many unanswered sends one intent gets before the CLI stops resuming
   * it. Every resume after a 5xx or a lost answer spends one; a refusal or a
   * success ends the intent and is not counted here. A pending create names
   * this ceiling so the user can see how close it is.
   */
  static readonly CREATE_RESUME_CEILING = 5
  /** Age after which an intent that keeps losing its answer is no longer resumed. */
  static readonly CREATE_INTENT_TTL_MILLISECONDS = 24 * 60 * 60 * 1_000

  /**
   * The count past which a create intent is no longer resumable, or undefined
   * while it still is. A create that every attempt answers with a 5xx (or
   * never answers) would otherwise be replayed forever under one key; a fresh
   * create is what a user needs then. An intent that saw a hosted Session id
   * still names it in the message the caller raises.
   */
  #createAttemptsExhausted(
    pending: PendingCreateBody | undefined,
  ): CreateIntentExhaustion | undefined {
    if (pending === undefined) return undefined
    const resumes = pending.resumes ?? 0
    const firstSentAt = pending.firstSentAt === undefined ? NaN : Date.parse(pending.firstSentAt)
    const age = this.#now().getTime() - firstSentAt
    const expired =
      Number.isFinite(firstSentAt) && age >= LifecycleService.CREATE_INTENT_TTL_MILLISECONDS
    if (resumes < LifecycleService.CREATE_RESUME_CEILING && !expired) return undefined
    return {
      resumes,
      ...(pending.hostedSessionId === undefined
        ? {}
        : { hostedSessionId: pending.hostedSessionId }),
    }
  }

  #createExhausted(exhausted: CreateIntentExhaustion): OcboxError {
    const box =
      exhausted.hostedSessionId === undefined
        ? 'No hosted box was reported for this create.'
        : `The last answer named the hosted box ${exhausted.hostedSessionId}.`
    return new OcboxError({
      code: 'PROVIDER_UNAVAILABLE',
      message:
        `The hosted service did not answer the last ${exhausted.resumes} create ` +
        `attempts, so this create is no longer retried under the same key. ${box} ` +
        'Run `ocbox start --new` to create a new box; check `ocbox ls` for a box this ' +
        'create may have made and adopt one with `ocbox use ses_...`.',
      requestId: RequestIdSchema.parse(this.#createId()),
      details: {
        nextStep: 'ocbox start --new',
        ...(exhausted.hostedSessionId === undefined
          ? {}
          : { session: exhausted.hostedSessionId.slice(0, 32) }),
      },
    })
  }

  async #refreshActive(session: Session): Promise<SessionView> {
    const state = await this.#store.load()
    const sandbox = this.#sandboxFor(state, session)
    const requestId = RequestIdSchema.parse(this.#createId())
    const provider = this.#provider(requestId)
    const observed = await provider.get(
      { requestId, issuedAt: this.#timestamp() },
      { sandboxId: sandbox.id },
    )
    if (observed === null) {
      throw new OcboxError({
        code: 'SANDBOX_NOT_FOUND',
        message: `Provider resource for Session ${session.id} is missing; run ocbox destroy --yes to reconcile deletion`,
        requestId,
        details: { sessionId: session.id },
      })
    }
    await this.#update((current) => {
      const next = copyState(current)
      const latest = next.sessions[session.id]
      if (latest?.state !== 'active' || latest.currentOperationId !== null) {
        throw this.#conflict(latest ?? session, 'start')
      }
      next.sandboxes[observed.id] = observed
      next.sessions[session.id] = SessionSchema.parse({
        ...latest,
        state: observed.lifecycle.normalizedState === 'running' ? 'active' : 'error',
        providerVerifiedAt: observed.lifecycle.observedAt,
        updatedAt: observed.lifecycle.observedAt,
      })
      return next
    })
    if (observed.lifecycle.normalizedState !== 'running') {
      throw this.#invalidState(session, 'Provider returned an ambiguous or non-running state')
    }
    return this.#view(session.id)
  }

  async #runMutation(
    sessionId: Session['id'],
    requestedAction: Exclude<LifecycleAction, 'create'>,
    destroySandboxId?: Sandbox['id'],
  ) {
    const initial = await this.#store.load()
    const initialSession = initial.sessions[sessionId]
    if (initialSession === undefined) throw this.#notFound(sessionId)
    const requestId = RequestIdSchema.parse(this.#createId())
    const provider = this.#provider(requestId)
    const capabilities = await provider.capabilities({
      requestId,
      issuedAt: this.#timestamp(),
    })
    if (requestedAction === 'pause')
      assertCapabilitySupported(capabilities, 'memory_pause', requestId)
    if (requestedAction === 'stop')
      assertCapabilitySupported(capabilities, 'filesystem_stop', requestId)

    let operation: Operation | undefined
    let sandboxId: Sandbox['id'] | undefined
    let attempt = 1
    await this.#update((current) => {
      const next = copyState(current)
      const session = next.sessions[sessionId]
      if (session === undefined) throw this.#notFound(sessionId)
      sandboxId =
        requestedAction === 'destroy' ? destroySandboxId : this.#sandboxFor(next, session).id
      if (session.currentOperationId !== null) {
        const existing = next.operations[session.currentOperationId]
        if (existing?.action === requestedAction) {
          operation = existing
          attempt = (next.operationAttempts[existing.id] ?? 1) + 1
          next.operationAttempts[existing.id] = attempt
          return next
        }
        if (requestedAction !== 'destroy') throw this.#conflict(session, requestedAction)
        // The bounded reconcile could not finish this Operation; destroy still
        // supersedes it so the provider resource is not leaked.
        if (existing !== undefined) {
          const completedAt = this.#timestamp()
          next.operations[existing.id] = OperationSchema.parse({
            ...existing,
            status: 'failed',
            completedAt,
          })
          delete next.pendingCreateSpecs[existing.id]
          delete next.pendingCreateBodies[existing.id]
        }
      }

      const allowed = this.#allowedStates(requestedAction)
      if (!allowed.includes(session.state)) throw this.#invalidState(session)
      if (requestedAction === 'stop' && session.state === 'stopped') return next

      const operationId = OperationIdSchema.parse(this.#createId())
      const now = this.#timestamp()
      const transitional =
        requestedAction === 'pause'
          ? 'pausing'
          : requestedAction === 'stop'
            ? 'stopping'
            : requestedAction === 'destroy'
              ? 'destroying'
              : 'resuming'
      assertSessionTransition(session.state, transitional, { operationId })
      operation = OperationSchema.parse({
        id: operationId,
        requestId,
        sessionId,
        sandboxId: sandboxId ?? null,
        action: requestedAction,
        status: 'running',
        idempotencyKey: IdempotencyKeySchema.parse(
          `${requestedAction}:${sessionId}:${operationId}`,
        ),
        idempotencyResolution: null,
        providerVerifiedAt: null,
        createdAt: now,
        startedAt: now,
        completedAt: null,
      })
      next.operations[operationId] = operation
      next.operationAttempts[operationId] = 1
      next.sessions[sessionId] = SessionSchema.parse({
        ...session,
        state: transitional,
        currentOperationId: operationId,
        updatedAt: now,
      })
      return next
    })
    if (operation === undefined || sandboxId === undefined) return this.#view(sessionId)

    const context: OperationContext = {
      requestId: operation.requestId,
      issuedAt: operation.createdAt,
      operationId: operation.id,
      idempotencyKey: operation.idempotencyKey,
      attempt,
    }
    try {
      const result = await this.#abortable(
        this.#invoke(provider, requestedAction, context, sandboxId),
        operation.requestId,
      )
      if (requestedAction === 'destroy') {
        const verification = await provider.get(
          { requestId: operation.requestId, issuedAt: this.#timestamp() },
          { sandboxId },
        )
        if (verification !== null && verification.lifecycle.normalizedState !== 'deleted') {
          throw new OcboxError({
            code: 'INVALID_STATE',
            message: 'Provider deletion has not been verified',
            requestId: operation.requestId,
          })
        }
      }
      const target =
        requestedAction === 'pause'
          ? 'paused'
          : requestedAction === 'stop'
            ? 'stopped'
            : requestedAction === 'destroy'
              ? 'destroyed'
              : 'active'
      return this.#complete(sessionId, result.operation, result.sandbox, target)
    } catch (error) {
      // Only a create replays a stored body; the other mutations never do.
      await this.#recordFailure(sessionId, operation, error, false)
      throw error
    }
  }

  #invoke(
    provider: SandboxProvider,
    action: Exclude<LifecycleAction, 'create'>,
    context: OperationContext,
    sandboxId: Sandbox['id'],
  ) {
    switch (action) {
      case 'start':
        return provider.start(context, { sandboxId })
      case 'resume':
        return provider.resume(context, { sandboxId })
      case 'pause':
        return provider.pause(context, { sandboxId })
      case 'stop':
        return provider.stop(context, { sandboxId })
      case 'destroy':
        return provider.destroy(context, { sandboxId })
    }
  }

  async #complete(
    sessionId: Session['id'],
    operation: Operation,
    sandbox: Sandbox,
    target: Extract<Session['state'], 'active' | 'paused' | 'stopped' | 'destroyed'>,
  ): Promise<SessionView> {
    await this.#update((current) => {
      const next = copyState(current)
      const session = next.sessions[sessionId]
      if (session === undefined) throw this.#notFound(sessionId)
      if (session.currentOperationId !== operation.id) {
        // A concurrent follower already committed this exact Operation.
        if (next.operations[operation.id]?.status === 'succeeded') return next
        throw this.#conflict(session, operation.action)
      }
      assertSessionTransition(session.state, target, {
        operationId: operation.id,
        transitionStartedAt: operation.startedAt ?? operation.createdAt,
        providerObservation: sandbox.lifecycle,
      })
      const destroyed = target === 'destroyed'
      const bindings =
        session.bindings.length > 0
          ? session.bindings.map((binding) =>
              destroyed && binding.releasedAt === null
                ? { ...binding, releasedAt: sandbox.lifecycle.observedAt }
                : binding,
            )
          : [
              {
                id: BindingIdSchema.parse(this.#createId()),
                sessionId,
                sandboxId: sandbox.id,
                role: 'primary' as const,
                ordinal: 0,
                boundAt: sandbox.lifecycle.observedAt,
                releasedAt: destroyed ? sandbox.lifecycle.observedAt : null,
              },
            ]
      next.sandboxes[sandbox.id] = sandbox
      next.operations[operation.id] = operation
      delete next.pendingCreateSpecs[operation.id]
      delete next.pendingCreateBodies[operation.id]
      next.sessions[sessionId] = SessionSchema.parse({
        ...session,
        state: target,
        bindings,
        currentOperationId: null,
        providerVerifiedAt: sandbox.lifecycle.observedAt,
        sandboxDeletionVerifiedAt: destroyed ? sandbox.lifecycle.observedAt : null,
        updatedAt: sandbox.lifecycle.observedAt,
      })
      if (destroyed && next.activeSessionId === sessionId) next.activeSessionId = null
      return next
    })
    return this.#view(sessionId)
  }

  /**
   * Outcome classes that do not prove what the server did. A timeout, a
   * cancellation, a network failure and a 5xx may all arrive after the hosted
   * create was journaled, so the local create is left resumable and the next
   * `start` replays the same key and body. A create that lost its answer must
   * never mint a second key: a new key is a second box.
   */
  #ambiguousOutcome(operation: Operation, error: unknown): boolean {
    if (!(error instanceof OcboxError)) return false
    if (['PROVIDER_TIMEOUT', 'OPERATION_TIMEOUT', 'OPERATION_CANCELLED'].includes(error.code))
      return true
    // A create whose box exists but has not finished starting is pending, not
    // failed: the same key and body resume it, so the Session stays `creating`.
    if (
      operation.action === 'create' &&
      error.code === 'SANDBOX_NOT_READY' &&
      error.providerCode === 'CREATE_PENDING'
    )
      return true
    // A create that a network failure or a 5xx cut off is resumable; the same
    // key replays it. The other mutations keep their existing classification.
    return (
      operation.action === 'create' &&
      (error.code === 'PROVIDER_UNAVAILABLE' || error.code === 'INTERNAL')
    )
  }

  /**
   * `replayed` describes the send that just failed: true only when it was a
   * replay of the persisted key and body. Only such a send's definite refusal
   * can prove the key made no box; a first send (or a provider with no stored
   * body) still needs the older spec evidence, and a locally raised error
   * never proves anything about the service.
   */
  async #recordFailure(
    sessionId: Session['id'],
    operation: Operation,
    error: unknown,
    replayed: boolean,
  ) {
    if (this.#ambiguousOutcome(operation, error)) {
      // A create sent under a key that lost its answer keeps counting toward
      // the resume ceiling, so a service that never answers cannot be retried
      // forever.
      await this.#spendCreateResume(operation)
      return
    }
    const completedAt = this.#timestamp()
    // A hosted create refusal used to delete the local Session whenever no
    // mapping existed. A lost response followed by a refusal (say
    // `user_active_limit`) leaves a box the server kept but this login never
    // mapped; the box then vanished from `ocbox ls`. Only the server can prove
    // there is none, so ask it before the delete and keep the Session in
    // state error when it has the box or the check itself failed.
    //
    // When the call that just failed was itself a replay of the stored key and
    // body, its definite refusal is that proof: the hosted create answers a
    // journal hit with the first send's Session, so a same-key replay that is
    // refused means the key has no box. Only a refusal that also matches the
    // admission's re-decidable set could be a fresh verdict, and the replay
    // carries the key the first send spent, so a box made by that key would
    // be answered, not re-decided.
    //
    // A local error (the CLI refused the spec itself, before any send) is
    // never a server answer, so it can never take part in this proof.
    const discard =
      operation.action === 'create' &&
      !isLocalOcboxError(error) &&
      isHostedCreateRefusal(error) &&
      (replayed || (await this.#createLeftNothingBehind(sessionId)))
    await this.#update((current) => {
      const next = copyState(current)
      const session = next.sessions[sessionId]
      if (session?.currentOperationId !== operation.id) return next
      if (discard && session.bindings.length === 0) {
        // The key proved the refusal created no hosted resource. Remove the
        // intent instead of leaving a selected error Session to clean up; the
        // pending body goes with the Operation that owned it.
        delete next.sessions[sessionId]
        delete next.operations[operation.id]
        delete next.operationAttempts[operation.id]
        delete next.pendingCreateSpecs[operation.id]
        delete next.pendingCreateBodies[operation.id]
        if (next.activeSessionId === sessionId) next.activeSessionId = null
        return next
      }
      next.operations[operation.id] = OperationSchema.parse({
        ...operation,
        status: 'failed',
        completedAt,
      })
      next.sessions[sessionId] = SessionSchema.parse({
        ...session,
        state: 'error',
        currentOperationId: null,
        updatedAt: completedAt,
      })
      return next
    })
  }

  /**
   * Records that a resume sent under this create's key ended without a
   * definite answer, so the next resume counts toward the ceiling. A provider
   * that stores no body (the fake provider) has no entry and nothing to count.
   */
  async #spendCreateResume(operation: Operation): Promise<void> {
    if (operation.action !== 'create') return
    // An earlier attempt may have persisted a mapping before it lost its
    // answer; that hosted Session is the box the user could still own, so the
    // exhausted message can name it.
    const provider = this.#provider(operation.requestId)
    const hostedSessionId =
      provider instanceof OcboxSandboxProvider
        ? await provider.hostedSessionIdForLocalSession(operation.sessionId).catch(() => undefined)
        : undefined
    await this.#update((current) => {
      const pending = current.pendingCreateBodies[operation.id]
      if (pending === undefined) return current
      const next = copyState(current)
      next.pendingCreateBodies[operation.id] = {
        ...pending,
        resumes: (pending.resumes ?? 0) + 1,
        ...(hostedSessionId === undefined || pending.hostedSessionId !== undefined
          ? {}
          : { hostedSessionId }),
      }
      return next
    }).catch(() => undefined)
  }

  /**
   * True only when the server proves a refused create left no Session behind.
   *
   * The primary recovery for a create whose answer was lost is a replay of the
   * create's own Idempotency-Key with its stored body, and it runs on the
   * resume path (`#continueCreate`) where a 202 is adopted like a fresh create.
   * This check answers the different question a definite refusal raises: given
   * that the server just refused, does a box the login never mapped already
   * exist? A replay here could birth a new box on a re-decided denial
   * (`user_active_limit` and its siblings are decided again for the same key),
   * so the refusal path does not POST. It keeps the older spec match, which
   * never creates anything: no unmapped Session holding the requested spec
   * proves absence, a match or a failed check keeps the local Session.
   *
   * An Operation written before this CLI stored the create body has no replay
   * to make either, so the same spec match answers for it. The fake provider
   * creates nothing remotely, so a refusal there is a local decision with no
   * server to ask. Any other provider cannot prove absence. Both keep the
   * Session.
   */
  async #createLeftNothingBehind(sessionId: Session['id']): Promise<boolean> {
    const state = await this.#store.load()
    const session = state.sessions[sessionId]
    if (session === undefined || session.bindings.length > 0) return false
    const hasHostedMapping = Object.values(state.hostedMappings).some((records) =>
      Object.values(records).some(
        (record) => record.localSessionId === sessionId && !record.deleted,
      ),
    )
    if (hasHostedMapping) return false
    const requestId = RequestIdSchema.parse(this.#createId())
    const provider = this.#provider(requestId)
    if (!(provider instanceof OcboxSandboxProvider)) {
      return provider instanceof FakeSandboxProvider
    }
    return (await this.#abortable(provider.hostedCreateEvidence(), requestId)) === 'none'
  }

  /**
   * The hosted Operation ID that corresponds to `operation`. It is recorded on
   * the hosted mapping while the mutation runs, paired with the local Operation
   * ID, so a stale printout never names an earlier Operation's hosted ID.
   */
  #hostedOperationId(
    state: LifecycleProjectState,
    operation: Operation | null,
  ): string | undefined {
    if (operation === null) return undefined
    return Object.values(state.hostedMappings)
      .flatMap((records) => Object.values(records))
      .find((record) => record.lastHostedOperation?.localOperationId === operation.id)
      ?.lastHostedOperation?.hostedOperationId
  }

  async #view(sessionId: Session['id']) {
    return this.#viewFromState(await this.#store.load(), sessionId)
  }

  async #viewFromState(state: LifecycleProjectState, sessionId: Session['id']) {
    const session = state.sessions[sessionId]
    if (session === undefined) throw this.#notFound(sessionId)
    const binding = session.bindings.find((candidate) => candidate.releasedAt === null)
    const sandbox = binding === undefined ? null : (state.sandboxes[binding.sandboxId] ?? null)
    const operation =
      session.currentOperationId === null
        ? null
        : (state.operations[session.currentOperationId] ?? null)
    const requestId = RequestIdSchema.parse(this.#createId())
    const capabilities = await this.#provider(requestId).capabilities({
      requestId,
      issuedAt: this.#timestamp(),
    })
    const hostedOperationId = this.#hostedOperationId(state, operation)
    return {
      selected: state.activeSessionId === sessionId,
      session,
      sandbox,
      operation,
      ...(hostedOperationId === undefined ? {} : { hostedOperationId }),
      capabilities,
      ...(this.#config.projectId === undefined ? {} : { hostedProjectId: this.#config.projectId }),
    }
  }

  /**
   * One resolver for every command that takes a Session: the selected Session
   * when no ID is given, otherwise a local UUID/ULID, a hosted `ses_` Session
   * ID, or a hosted `bnd_` box ID. The three forms used to be accepted by
   * different commands, so an ID copied from `session list` failed in
   * `status`/`stop`, and a box ID failed everywhere.
   *
   * - A local Session and a tracked Sandbox/local mapping ID resolve locally.
   * - A `ses_` ID this login already maps selects that local Session; an
   *   unknown one is read from the API and adopted, the same way `use` does.
   * - A `bnd_` ID names a hosted box. It resolves to the Session whose primary
   *   binding runs that box, adopting that Session when only the server has
   *   it. It never creates a Session.
   */
  async #resolveSession(sessionRef?: string): Promise<Session> {
    if (sessionRef === undefined) return this.#selectedSession(await this.#store.load())
    const reference = sessionRef.trim()
    const state = await this.#store.load()
    const local = SessionIdSchema.safeParse(reference)
    if (local.success) {
      const session = state.sessions[local.data]
      if (session !== undefined) return session
      // `start --json` prints a Sandbox ID next to the Session. Accept it as a
      // selector for every --session flag by resolving the owning Session.
      const byBinding = Object.values(state.sessions).find((candidate) =>
        candidate.bindings.some((binding) => String(binding.sandboxId) === String(local.data)),
      )
      if (byBinding !== undefined) return byBinding
      const byMapping = this.#mappingForLocalId(state, String(local.data))
      if (byMapping !== undefined) {
        const mapped = state.sessions[byMapping.localSessionId]
        if (mapped !== undefined) return mapped
      }
      throw this.#notFound(local.data)
    }
    if (HOSTED_SESSION_ID_PATTERN.test(reference)) {
      const mapped = this.#sessionForHostedSession(state, reference)
      if (mapped !== undefined) return mapped
      return this.#adoptSession(reference)
    }
    if (HOSTED_BOX_ID_PATTERN.test(reference)) {
      const mapped = this.#sessionForHostedBox(state, reference)
      if (mapped !== undefined) return mapped
      return this.#adoptBox(reference)
    }
    throw this.#invalidSessionId()
  }

  /** The selected Session, or the actionable error naming how to select one. */
  #selectedSession(state: LifecycleProjectState): Session {
    const id = state.activeSessionId
    if (id === null) {
      throw new OcboxError({
        code: 'ENVIRONMENT_NOT_FOUND',
        message: 'No Session is selected; run ocbox start or ocbox use SESSION_ID',
        requestId: RequestIdSchema.parse(this.#createId()),
      })
    }
    const session = state.sessions[id]
    if (session === undefined)
      throw new OcboxError({
        code: 'ENVIRONMENT_NOT_FOUND',
        message: 'No Session is selected; run ocbox start or ocbox use SESSION_ID',
        requestId: RequestIdSchema.parse(this.#createId()),
      })
    return session
  }

  /** The newest non-deleted hosted mapping for one local Sandbox or Session ID. */
  #mappingForLocalId(
    state: LifecycleProjectState,
    localId: string,
  ): { readonly localSessionId: Session['id'] } | undefined {
    return Object.values(state.hostedMappings)
      .flatMap((records) => Object.values(records))
      .filter((record) => !record.deleted && String(record.localId) === localId)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0]
  }

  /** A local Session this login already maps to a hosted Session ID. */
  #sessionForHostedSession(
    state: LifecycleProjectState,
    hostedSessionId: string,
  ): Session | undefined {
    const mapped = Object.values(state.hostedMappings)
      .flatMap((records) => Object.values(records))
      .filter((record) => !record.deleted && record.hostedSessionId === hostedSessionId)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0]
    return mapped === undefined ? undefined : state.sessions[mapped.localSessionId]
  }

  /** A local Session whose primary binding runs the hosted box in `bnd_…`. */
  #sessionForHostedBox(state: LifecycleProjectState, boxId: string): Session | undefined {
    const byMapping = Object.values(state.hostedMappings)
      .flatMap((records) => Object.values(records))
      .filter((record) => !record.deleted && record.hostedSandboxId === boxId)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0]
    if (byMapping !== undefined && state.sessions[byMapping.localSessionId] !== undefined) {
      return state.sessions[byMapping.localSessionId]
    }
    return Object.values(state.sessions).find((candidate) =>
      candidate.bindings.some(
        (binding) => binding.releasedAt === null && String(binding.sandboxId) === boxId,
      ),
    )
  }

  /**
   * Reads a hosted `ses_` Session this login has no local record of and links it
   * to a new local Session, so `exec`, `sync` and the lifecycle commands work
   * on it like on a box `ocbox start` created. The adopted Session is selected
   * only by `use`; other commands resolve it without changing the selection.
   */
  async #adoptSession(hostedSessionId: string): Promise<Session> {
    const view = await this.#adopt(hostedSessionId, false)
    const state = await this.#store.load()
    const session = state.sessions[view.session.id]
    if (session === undefined) throw this.#notFound(view.session.id)
    return session
  }

  /**
   * Resolves a hosted `bnd_` box to its owning Session through the API. The
   * box is read first so an unknown or foreign box is refused before any local
   * state is written; the Session is then adopted like a `ses_` ID.
   */
  async #adoptBox(boxId: string): Promise<Session> {
    const requestId = RequestIdSchema.parse(this.#createId())
    const provider = this.#provider(requestId)
    if (!(provider instanceof OcboxSandboxProvider)) throw this.#invalidSessionId()
    const hosted = await this.#abortable(provider.resolveHostedBox(boxId), requestId)
    return this.#adoptSession(hosted.id)
  }

  async #withResolvedSession<Result>(
    sessionId: string | undefined,
    action: (session: Session) => Promise<Result>,
  ) {
    return action(await this.#resolveSession(sessionId))
  }

  #sandboxFor(state: LifecycleProjectState, session: Session): Sandbox {
    const binding = session.bindings.find((candidate) => candidate.releasedAt === null)
    const sandbox = binding === undefined ? undefined : state.sandboxes[binding.sandboxId]
    if (sandbox === undefined)
      throw this.#invalidState(session, 'Primary Sandbox binding is missing')
    return sandbox
  }

  #provider(requestId: ReturnType<typeof RequestIdSchema.parse>) {
    const provider = this.#registry.resolve(this.#config.provider.name, requestId)
    if (provider instanceof OcboxSandboxProvider || provider instanceof FakeSandboxProvider)
      provider.bindLifecycleStore(this.#store)
    return provider
  }

  #allowedStates(action: Exclude<LifecycleAction, 'create'>): readonly Session['state'][] {
    switch (action) {
      case 'pause':
        return ['active']
      case 'stop':
        return ['active', 'paused', 'stopped']
      case 'destroy':
        return [
          'active',
          'paused',
          'stopped',
          'error',
          'creating',
          'pausing',
          'stopping',
          'resuming',
        ]
      case 'resume':
        return ['paused']
      case 'start':
        return ['stopped']
    }
  }

  async #update(
    mutate: (current: LifecycleProjectState) => LifecycleProjectState,
    requestId = RequestIdSchema.parse(this.#createId()),
  ): Promise<LifecycleProjectState> {
    try {
      return await this.#store.update(mutate, this.#signal)
    } catch (error) {
      if (error instanceof AtomicStoreCancelledError) throw this.#cancelled(requestId)
      if (error instanceof AtomicStoreConflictError) {
        throw new OcboxError({
          code: 'OPERATION_CONFLICT',
          message: 'Another lifecycle command is updating project state; retry this command',
          requestId,
        })
      }
      throw error
    }
  }

  async #abortable<Result>(promise: Promise<Result>, requestId: Operation['requestId']) {
    if (this.#signal === undefined) return promise
    if (this.#signal.aborted) throw this.#cancelled(requestId)
    const signal = this.#signal
    return promise.catch((error: unknown) => {
      throw signal.aborted ? this.#cancelled(requestId) : error
    })
  }

  #cancelled(requestId: Operation['requestId']) {
    return new OcboxError({
      code: 'OPERATION_CANCELLED',
      message: 'Lifecycle operation was cancelled; rerun the same command to reconcile it',
      requestId,
    })
  }

  #invalidSessionId() {
    return new OcboxError({
      code: 'INVALID_SPEC',
      message: INVALID_SESSION_ID_MESSAGE,
      requestId: RequestIdSchema.parse(this.#createId()),
    })
  }

  #notFound(sessionId: Session['id']) {
    return new OcboxError({
      code: 'SANDBOX_NOT_FOUND',
      message: `Session ${sessionId} was not found; run \`ocbox ls\` to list Sessions.`,
      requestId: RequestIdSchema.parse(this.#createId()),
      details: { sessionId },
    })
  }

  #invalidState(session: Session, message?: string) {
    return new OcboxError({
      code: 'INVALID_STATE',
      message: message ?? `Session ${session.id} cannot perform this lifecycle transition`,
      requestId: RequestIdSchema.parse(this.#createId()),
      details: { sessionId: session.id, state: session.state },
    })
  }

  #conflict(session: Session, requestedAction: OperationAction) {
    return new OcboxError({
      code: 'OPERATION_CONFLICT',
      message: `Session ${session.id} already has a different lifecycle operation`,
      requestId: RequestIdSchema.parse(this.#createId()),
      details: { sessionId: session.id, requestedAction },
    })
  }
}

export function projectIdForPath(path: string): ProjectId {
  // UUID-shaped deterministic identifier derived from the complete normalized path.
  const normalizedPath = /^[A-Za-z]:[\\/]/.test(path) ? path.toLowerCase() : path
  const bytes = createHash('sha256').update(normalizedPath).digest('hex').slice(0, 32)
  return ProjectIdSchema.parse(
    `${bytes.slice(0, 8)}-${bytes.slice(8, 12)}-4${bytes.slice(13, 16)}-8${bytes.slice(17, 20)}-${bytes.slice(20, 32)}`,
  )
}
