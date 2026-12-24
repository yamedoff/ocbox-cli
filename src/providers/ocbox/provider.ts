import type { Sandbox } from '../../domain/entities.js'
import type { ExecRequest } from '../../domain/execution.js'
import type { ProjectId, RequestId, SessionId } from '../../domain/ids.js'
import type { OperationContext, RequestContext } from '../../domain/operation.js'
import type { SandboxSpec } from '../../domain/spec.js'
import { OcboxError } from '../../errors/index.js'
import type { CancellationResult } from '../../lifecycle/cancellation.js'
import type { HostedCreateBody } from '../../lifecycle/schema.js'
import type { LifecycleStore } from '../../lifecycle/store.js'
import type { ProviderCapabilities } from '../contract/capabilities.js'
import type { ProviderFiles } from '../contract/files.js'
import type {
  CreatePreviewRequest,
  Preview,
  ProviderPreviews,
  RevokePreviewRequest,
} from '../contract/preview.js'
import type {
  CreateSandboxRequest,
  GetSandboxRequest,
  HostedCreateReplay,
  LifecycleMutationRequest,
  ListSandboxesRequest,
  ProviderExecution,
  SandboxMutationResult,
  SandboxProvider,
} from '../contract/provider.js'
import type { ProviderSource } from '../contract/source.js'
import { HostedExecution } from './hosted-execution.js'
import { HostedLifecycle } from './hosted-lifecycle.js'
import { HostedSessions, type OcboxProviderOptions } from './hosted-sessions.js'
import { HOSTED_CAPABILITIES } from './hosted-specification.js'
import type { OperationCheckpointDurability } from './operations.js'
import { HostedSource } from './source.js'
import type { HostedSession } from './wire.js'

export type { OcboxProviderOptions } from './hosted-sessions.js'
export { executionWaitDeadlineMilliseconds } from './hosted-execution.js'

function unsupported(requestId: RequestId, capability: string): OcboxError {
  return new OcboxError({
    code: 'CAPABILITY_UNSUPPORTED',
    message: `The hosted provider does not support ${capability}`,
    requestId,
    details: { capability },
  })
}

/** Hosted `ocbox` provider over the pinned `/v1` contract. */
export class OcboxSandboxProvider implements SandboxProvider {
  readonly name = 'ocbox'
  readonly checkpointDurability: OperationCheckpointDurability
  readonly #sessions: HostedSessions
  readonly #lifecycle: HostedLifecycle
  readonly #execution: HostedExecution
  readonly #hostedSource: HostedSource

  constructor(options: OcboxProviderOptions) {
    this.#sessions = new HostedSessions(options)
    this.#lifecycle = new HostedLifecycle(this.#sessions)
    this.#execution = new HostedExecution(this.#sessions)
    this.#hostedSource = new HostedSource(this.#sessions)
    this.checkpointDurability = this.#sessions.checkpointDurability
  }

  bindLifecycleStore(store: LifecycleStore): void {
    this.#sessions.bindLifecycleStore(store)
  }

  hostedSessionIdForLocalSession(localSessionId: string): Promise<string | undefined> {
    return this.#sessions.hostedSessionIdForLocalSession(localSessionId)
  }

  readHostedSession(hostedSessionId: string): Promise<HostedSession> {
    return this.#sessions.readHostedSession(hostedSessionId)
  }

  resolveHostedSession(hostedSessionId: string): Promise<HostedSession> {
    return this.#sessions.resolveHostedSession(hostedSessionId)
  }

  resolveHostedBox(boxId: string): Promise<HostedSession> {
    return this.#sessions.resolveHostedBox(boxId)
  }

  hostedCreateEvidence(): Promise<'session-exists' | 'none' | 'unknown'> {
    return this.#sessions.hostedCreateEvidence()
  }

  adoptHostedSession(input: {
    readonly requestId: RequestId
    readonly hostedSessionId: string
    readonly localProjectId: ProjectId
    readonly localSessionId: SessionId
    readonly specification: SandboxSpec
  }): Promise<
    | { readonly kind: 'existing'; readonly localSessionId: string }
    | { readonly kind: 'adopted'; readonly sandbox: Sandbox }
  > {
    return this.#sessions.adoptHostedSession(input)
  }

  seedForTests(record: {
    localId: string
    localSessionId: string
    localProjectId: string
    hostedSessionId: string
    hostedSandboxId: string
    spec: SandboxSpec
  }): void {
    this.#sessions.seedForTests(record)
  }

  sourceCasScope(sandboxId: string): Promise<string> {
    return this.#sessions.sourceCasScope(sandboxId)
  }

  sourceCasTransport(sandboxId: string, signal?: AbortSignal) {
    return this.#sessions.sourceCasTransport(sandboxId, signal)
  }

  readonly exec: ProviderExecution = {
    execute: (context: OperationContext, request: ExecRequest) =>
      this.#execution.execute(context, request),
    cancel: (context: OperationContext, request) => this.#execution.cancel(context, request),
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
    apply: (context, request) => this.#hostedSource.apply(context, request),
  }

  readonly previews: ProviderPreviews = {
    create: (_context: OperationContext, _request: CreatePreviewRequest): Promise<Preview> =>
      Promise.reject(unsupported(_context.requestId, 'preview')),
    revoke: (context: OperationContext, _request: RevokePreviewRequest) =>
      Promise.reject(unsupported(context.requestId, 'preview')),
  }

  capabilities(_context: RequestContext): Promise<ProviderCapabilities> {
    return Promise.resolve(HOSTED_CAPABILITIES)
  }

  hostedCreateRequestBody(specification: SandboxSpec): HostedCreateBody {
    return this.#lifecycle.hostedCreateRequestBody(specification)
  }

  create(
    context: OperationContext,
    request: CreateSandboxRequest,
    replay?: HostedCreateReplay,
  ): Promise<SandboxMutationResult> {
    return this.#lifecycle.create(context, request, replay)
  }

  get(context: RequestContext, request: GetSandboxRequest): Promise<Sandbox | null> {
    return this.#sessions.get(context, request)
  }

  list(context: RequestContext, request: ListSandboxesRequest): Promise<readonly Sandbox[]> {
    return this.#sessions.list(context, request)
  }

  start(
    context: OperationContext,
    request: LifecycleMutationRequest,
  ): Promise<SandboxMutationResult> {
    return this.#lifecycle.start(context, request)
  }

  pause(
    context: OperationContext,
    request: LifecycleMutationRequest,
  ): Promise<SandboxMutationResult> {
    return this.#lifecycle.pause(context, request)
  }

  resume(
    context: OperationContext,
    request: LifecycleMutationRequest,
  ): Promise<SandboxMutationResult> {
    return this.#lifecycle.resume(context, request)
  }

  stop(
    context: OperationContext,
    request: LifecycleMutationRequest,
  ): Promise<SandboxMutationResult> {
    return this.#lifecycle.stop(context, request)
  }

  destroy(
    context: OperationContext,
    request: LifecycleMutationRequest,
  ): Promise<SandboxMutationResult> {
    return this.#lifecycle.destroy(context, request)
  }

  cancelSandboxExecution(
    sandboxId: Sandbox['id'],
    executionId: string | undefined,
    waitMilliseconds: number,
    signal?: AbortSignal,
    requestCancellation = true,
  ): Promise<CancellationResult> {
    return this.#execution.cancelSandboxExecution(
      sandboxId,
      executionId,
      waitMilliseconds,
      signal,
      requestCancellation,
    )
  }
}
