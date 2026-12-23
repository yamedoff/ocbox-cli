/**
 * Generated from openapi/openapi.yaml. DO NOT EDIT BY HAND.
 *
 * Pinned source commit: 8a1add48053902087ee3b89ae7fbe5c7ba361992
 * Pinned source SHA-256: 9ad9d2df4a94dd17e22882a0aaee1fa58bcf3ce3af6a61594ab68265b28e7e2d
 * Regenerate with: pnpm run api:generate
 *
 * This file depends only on the standard Web Fetch surface provided by the
 * Node runtime. It never imports private implementation or domain code.
 */

export interface ApiTransport {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>
}

export interface ReadRequestOptions {
  readonly signal?: AbortSignal
}

export interface MutatingRequestOptions {
  readonly idempotencyKey: string
  readonly signal?: AbortSignal
}

export interface ApiResult<ResponseType> {
  readonly status: number
  readonly body: ResponseType
  readonly requestId: string | null
  readonly replay: boolean
  readonly retryAfter?: string | null
}

export interface SourceFilesPushRequest {
  readonly force?: boolean
  readonly files: readonly { readonly path: string; readonly content: string; readonly mode?: number }[]
  readonly sessionId?: string
  readonly idempotencyKey?: string
}

export interface CasPlanRequest {
  readonly version: number
  readonly manifest: { readonly syncId: string; readonly pageHashes: readonly string[]; readonly fileCount: number; readonly totalBytes: number }
  readonly page: { readonly index: number; readonly files: readonly Record<string, unknown>[]; readonly blobs: readonly { readonly hash: string; readonly size: number }[] }
}

export interface CasApplyRequest {
  readonly version: number
  readonly planId: string
  readonly overwriteBoxEdits?: boolean
}

export interface CasCheckRequest {
  readonly version: number
  readonly fingerprint: string
  readonly changedPaths?: readonly string[]
}

export interface CasCheckResult {
  readonly version: number
  readonly state: "unchanged" | "changed"
  readonly changedPaths: readonly string[]
  readonly changedCount: number
  readonly editedPaths: readonly string[]
  readonly editedCount: number
  readonly replayed: boolean
}

export interface CasFastApplyRequest {
  readonly version: number
  readonly fingerprint: string
  readonly files: readonly Record<string, unknown>[]
  readonly blobs: readonly { readonly hash: string; readonly size: number }[]
  readonly deletedPaths?: readonly string[]
}

export interface CasFastApplyResult {
  readonly version: number
  readonly state: "awaiting_blobs" | "applied" | "changed"
  readonly fingerprint: string
  readonly missing: readonly { readonly hash: string; readonly size: number; readonly url: string }[]
  readonly writtenFiles: number
  readonly linkedFiles: number
  readonly removedFiles: number
  readonly fetchedBlobs: number
  readonly fetchedBytes: number
  readonly replayed: boolean
  readonly editedPaths?: readonly string[]
  readonly editedCount?: number
}

export interface CasSourceResult {
  readonly version: number
  readonly planId: string
  readonly state: "uploading" | "pending" | "succeeded" | "failed"
  readonly expiresAt: number
  readonly replayed: boolean
  readonly reason?: string
  readonly fetchedBlobs?: number
  readonly fetchedBytes?: number
  readonly missing?: readonly { readonly hash: string; readonly size: number; readonly url: string }[]
}

export interface CasSnapshotRequest {
  readonly version: number
  readonly sessionId?: string
  readonly idempotencyKey?: string
  readonly refresh?: boolean
  readonly scope?: "owned" | "all"
}

export interface CasSnapshotPageRequest {
  readonly version: number
  readonly sessionId?: string
  readonly idempotencyKey?: string
  readonly snapshotId: string
  readonly index: number
}

export interface CasSnapshotManifest {
  readonly syncId: string
  readonly pageHashes: readonly string[]
  readonly fileCount: number
  readonly totalBytes: number
}

export interface CasSnapshotPage {
  readonly index: number
  readonly files: readonly Record<string, unknown>[]
  readonly blobs: readonly { readonly hash: string; readonly size: number }[]
}

export interface CasSnapshotResult {
  readonly version: number
  readonly snapshotId: string
  readonly state: "pending" | "succeeded" | "failed"
  readonly expiresAt: number
  readonly replayed: boolean
  readonly observedAt?: number
  readonly stale?: boolean
  readonly manifest?: CasSnapshotManifest
  readonly page?: CasSnapshotPage
  readonly reason?: string
}

export interface CasSnapshotPageResult {
  readonly version: number
  readonly snapshotId: string
  readonly state: "pending" | "succeeded" | "failed"
  readonly page?: CasSnapshotPage
  readonly reason?: string
}

export interface CasPullRequest {
  readonly version: number
  readonly sessionId?: string
  readonly idempotencyKey?: string
  readonly snapshotId: string
  readonly paths: readonly string[]
  readonly cursor?: string
}

export interface CasPullResult {
  readonly version: number
  readonly pullId: string
  readonly snapshotId: string
  readonly state: "pending" | "succeeded" | "failed"
  readonly expiresAt: number
  readonly replayed: boolean
  readonly blobs?: readonly { readonly hash: string; readonly size: number; readonly url: string }[]
  readonly nextCursor?: string | null
  readonly uploadedBlobs?: number
  readonly uploadedBytes?: number
  readonly reason?: string
}

export interface SafeError {
  readonly reasonCode?: string
  readonly retryable?: boolean
  readonly code: string
  readonly message: string
  readonly retryAfterSeconds?: number
  readonly nextStep?: string
  readonly executionId?: string
  readonly runningExecutionIds?: readonly string[]
  readonly limit?: number
  readonly limitName?: string
  readonly limitValue?: number
  readonly planId?: string
  readonly snapshotId?: string
  readonly conflictPaths?: readonly string[]
  readonly conflictCount?: number
  readonly gpuAlternatives?: readonly GpuAlternative[]
  readonly providerCode?: string
  readonly reason?: "provider_region_unavailable" | "provider_toolbox_unreachable" | "provider_timeout" | "provider_refused" | "provider_error" | "box_stopped" | "box_destroyed" | "user_active_limit" | "global_capacity" | "admission_closed" | "budget_exhausted" | "gpu_budget_exhausted" | "gpu_unavailable" | "billing_required" | "credit_exhausted" | "plan_hours_exhausted" | "spec_not_allowed" | "admission_unavailable" | "workspace_busy" | "source_apply_revoked" | "execution_cleanup_required" | "activation_pending" | "execution_limit_reached" | "manifest_invalid" | "plan_expired" | "blob_hash_mismatch" | "fetch_failed" | "apply_failed" | "path_conflict" | "disk_full" | "api_provider_storage_unavailable" | "account_store_full"
}

export interface User {
  readonly id: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface Profile {
  readonly id: string
  readonly userId: string
  readonly displayName: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface Sandbox {
  readonly id: string
  readonly projectId: string
  readonly normalizedState: "creating" | "deleting" | "deleted" | "error" | "paused" | "pausing" | "running" | "stopping" | "stopped" | "unknown"
  readonly rawState: string
  readonly providerKind: string
  readonly reconciliationStatus: "error" | "fresh" | "pending" | "stale"
  readonly createdAt: string
  readonly updatedAt: string
}

export interface SecretReference {
  readonly id: string
  readonly projectId: string
  readonly environmentId: string
  readonly name: string
  readonly provider: string
  readonly exposureMode: "process" | "host"
  readonly allowedHosts: readonly string[]
  readonly status: "active" | "delete_pending" | "deleted" | "failed"
  readonly version: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface SandboxBinding {
  readonly ordinal: number
  readonly role: "primary"
  readonly active: boolean
  readonly state: "running" | "stopped" | "destroyed"
  readonly sandboxId: string
  readonly boundAt: string
  readonly releasedAt: string | null
}

export interface Project {
  readonly id: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly name: string
}

export interface Environment {
  readonly id: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly projectId: string
  readonly name: string
  readonly selected: boolean
}

export interface Session {
  readonly id: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly projectId: string
  readonly requestedSpec: Record<string, unknown>
  readonly effectiveSpec: Record<string, unknown>
  readonly normalizedState: "created" | "provisioning" | "starting" | "running" | "pausing" | "paused" | "stopping" | "stopped" | "destroying" | "destroyed" | "failed"
  readonly rawState: string
  readonly sandboxes: readonly SandboxBinding[]
  readonly primarySandboxId: string | null
  readonly failure?: { readonly reasonCode: string; readonly nextStep: string; readonly limitName?: string; readonly limitValue?: number; readonly retryAfterSeconds?: number; readonly providerCode?: string }
}

export interface ResourceLink {
  readonly type: "project" | "environment" | "session" | "execution" | "sourceManifest" | "preview"
  readonly id: string
}

export interface Operation {
  readonly id: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly kind: string
  readonly projectId: string | null
  readonly sessionId: string | null
  readonly state: "pending" | "running" | "succeeded" | "cancelled" | "failed"
  readonly progress: number
  readonly requestId: string
  readonly error: SafeError | null
  readonly resource: ResourceLink | null
}

export interface SessionCreateResponse {
  readonly id: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly kind: string
  readonly projectId: string | null
  readonly sessionId: string | null
  readonly state: "pending" | "running" | "succeeded" | "cancelled" | "failed"
  readonly progress: number
  readonly requestId: string
  readonly error: SafeError | null
  readonly resource: ResourceLink | null
  readonly session: Session
}

export interface Execution {
  readonly id: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly sessionId: string
  readonly sandboxId: string | null
  readonly state: "pending" | "running" | "completed" | "cancelled" | "failed"
  readonly command: string
  readonly exitCode: number | null
  readonly failureKind: "command" | "timeout" | "infrastructure" | null
  readonly failure: SafeError | null
  readonly hold?: SafeError
  readonly result?: ExecutionResult
  readonly truncated: boolean
  readonly outputBytes: number
  readonly outputLimitBytes: number
}

export interface ExecutionEvent {
  readonly sequence: number
  readonly at: string
  readonly kind: "started" | "stdout" | "stderr" | "progress" | "completed" | "failed" | "cancelled"
  readonly stream: "stdout" | "stderr" | null
  readonly message: string
}

export interface CommandResult {
  readonly kind: "command"
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly truncated: boolean
  readonly outputBytes: number
  readonly outputLimitBytes: number
  readonly encoding: { readonly stdout: "utf-8" | "utf-8-lossy"; readonly stderr: "utf-8" | "utf-8-lossy" }
}

export interface InfrastructureResult {
  readonly kind: "infrastructure"
  readonly error: SafeError
}

export interface CancelledResult {
  readonly kind: "cancelled"
  readonly stdout?: string
  readonly stderr?: string
  readonly truncated?: boolean
  readonly outputBytes?: number
  readonly outputLimitBytes?: number
  readonly encoding?: { readonly stdout: "utf-8" | "utf-8-lossy"; readonly stderr: "utf-8" | "utf-8-lossy" }
}

export type ExecutionResult = CommandResult | InfrastructureResult | CancelledResult

export interface SourceManifest {
  readonly id: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly sessionId: string
  readonly checksum: string
  readonly chunkCount: number
  readonly totalBytes: number
  readonly uploadedChunks: number
  readonly verified: boolean
}

export interface ChunkReceipt {
  readonly manifestId: string
  readonly chunkIndex: number
  readonly chunkChecksum: string
  readonly receivedBytes: number
  readonly uploadedChunks: number
}

export interface SourceVerification {
  readonly manifestId: string
  readonly checksum: string
  readonly chunkCount: number
  readonly verified: boolean
}

export interface BoxSizePrice {
  readonly microUsdPerHour: number
}

export interface BoxSize {
  readonly id: string
  readonly gpuType: string | null
  readonly gpuCount: number
  readonly cpuMillicores: number
  readonly memoryBytes: number
  readonly diskBytes: number
  readonly maxLifetimeSeconds: number
  readonly price: BoxSizePrice
}

export interface GpuShape {
  readonly type: string
  readonly count: number
}

export interface GpuCheckProblem {
  readonly field: "gpu.type" | "gpu.count" | "gpu" | "lifetimeSeconds" | "gpuHours" | "cpu" | "memory" | "disk"
  readonly reason: "size_not_in_plan" | "lifetime_over_limit" | "gpu_budget_exhausted" | "gpu_unavailable" | "spec_not_allowed"
  readonly message: string
  readonly requested: string
  readonly availableNow: readonly string[]
}

export interface GpuAlternative {
  readonly sizeId: string
  readonly gpu: GpuShape
}

export interface GpuCheckAlternative {
  readonly sizeId: string
  readonly gpu: GpuShape
  readonly maxLifetimeSeconds: number
  readonly price: BoxSizePrice
  readonly capacityKnown: boolean
}

export interface GpuCheck {
  readonly ok: boolean
  readonly message: string
  readonly sizeId?: string
  readonly gpu?: GpuShape
  readonly lifetimeSeconds?: number
  readonly maxLifetimeSeconds?: number
  readonly price?: BoxSizePrice
  readonly capacityKnown?: boolean
  readonly reason?: "size_not_in_plan" | "lifetime_over_limit" | "gpu_budget_exhausted" | "gpu_unavailable" | "spec_not_allowed"
  readonly problems?: readonly GpuCheckProblem[]
  readonly alternatives?: readonly GpuCheckAlternative[]
}

export interface BoxSizePage {
  readonly data: readonly BoxSize[]
}

export interface ProjectPage {
  readonly data: readonly Project[]
  readonly nextCursor: string | null
}

export interface EnvironmentPage {
  readonly data: readonly Environment[]
  readonly nextCursor: string | null
}

export interface SessionPage {
  readonly data: readonly Session[]
  readonly nextCursor: string | null
}

export interface SshAccessRequest {
  readonly ttlSeconds?: number
}

export interface SessionSshAccess {
  readonly host: string
  readonly port: number
  readonly user: string
  readonly token: string
  readonly expiresAt: string
}

export interface SessionSnapshot {
  readonly id: string
  readonly createdAt: string
  readonly sizeBytes?: number
  readonly memoryBytes?: number
}

export interface SessionSnapshotList {
  readonly snapshots: readonly SessionSnapshot[]
}

export interface OperationPage {
  readonly data: readonly Operation[]
  readonly nextCursor: string | null
}

export interface ExecutionEventPage {
  readonly data: readonly ExecutionEvent[]
  readonly nextCursor: string | null
}

export interface SourceManifestPage {
  readonly data: readonly SourceManifest[]
  readonly nextCursor: string | null
}

export interface CreateProjectRequest {
  readonly name: string
}

export interface UpdateProjectRequest {
  readonly name: string
}

export interface CreateEnvironmentRequest {
  readonly name: string
}

export interface UpdateEnvironmentRequest {
  readonly name?: string
  readonly selected?: boolean
}

export interface CreateSessionRequest {
  readonly requestedSpec?: { readonly lifetimeSeconds?: number; readonly gpuType?: string; readonly gpuCount?: number; readonly sizeId?: string; readonly diskGib?: number; readonly cpu?: string; readonly image?: string; readonly memory?: string; readonly region?: string; readonly runtime?: string }
  readonly secretReferenceIds?: readonly string[]
}

export interface CreateExecutionRequest {
  readonly command: string
  readonly files?: readonly ({ readonly path: string; readonly content: string; readonly encoding?: "utf8" | "base64"; readonly mode?: number; readonly base?: string | null })[]
  readonly timeoutSeconds?: number
  readonly wait?: boolean
}

export interface CreateSourceManifestRequest {
  readonly checksum: string
  readonly chunkCount: number
  readonly totalBytes: number
}

export interface UploadSourceChunkRequest {
  readonly data: string
  readonly checksum: string
}

export interface SecretReferencePage {
  readonly data: readonly SecretReference[]
  readonly nextCursor: string | null
}

export interface CreateSecretReferenceRequest {
  readonly name: string
  readonly provider: string
  readonly exposureMode: "process" | "host"
  readonly allowedHosts?: readonly string[]
  readonly value: string
  readonly headerForm?: "basic" | "bearer"
  readonly username?: string
  readonly confirmUnrestrictedHosts?: boolean
  readonly confirmProcessExposure?: boolean
}

export interface RotateSecretReferenceRequest {
  readonly value: string
}

export interface DeleteSecretReferenceRequest {
  readonly confirmInUse?: boolean
}

export interface DeleteConfirmationRequest {
  readonly confirmInUse?: boolean
}

export interface ActorResponse {
  readonly actor: Actor
}

export interface Actor {
  readonly userId: string
  readonly email: string
  readonly role: string
  readonly via: "session" | "bearer"
  readonly clientId?: string
  readonly scopes: readonly string[] | "all"
  readonly expiresAt?: string
}

export interface ApiMeta {
  readonly minCliVersion: string
}

export interface OAuthClientRegistrationRateLimitedError {
  readonly error: "temporarily_unavailable"
  readonly error_description: string
  readonly code: "RATE_LIMITED"
  readonly reasonCode: "auth_oauth_rate_limited"
  readonly message: string
  readonly nextStep: string
  readonly retryable: boolean
  readonly requestId: string
}

export interface AuthRefusal {
  readonly code: "AUTH_REFUSED" | "RATE_LIMITED"
  readonly reasonCode: string
  readonly message: string
  readonly nextStep: string
  readonly retryable: boolean
  readonly requestId: string
}

export interface AuthorizeHop {
  readonly redirect: boolean
  readonly url: string
}

export interface AuthorizeRequest {
  readonly response_type?: "code"
  readonly client_id: string
  readonly redirect_uri?: string
  readonly scope?: string
  readonly state?: string
  readonly code_challenge?: string
  readonly code_challenge_method?: "S256"
  readonly resource?: string
  readonly prompt?: string
  readonly oauth_query?: string
}

export interface OAuthTokenRequest {
  readonly grant_type: "authorization_code" | "refresh_token"
  readonly client_id?: string
  readonly client_secret?: string
  readonly code?: string
  readonly code_verifier?: string
  readonly redirect_uri?: string
  readonly refresh_token?: string
  readonly resource?: string
  readonly scope?: string
}

export interface OAuthTokenResponse {
  readonly access_token: string
  readonly token_type: "Bearer"
  readonly expires_in: number
  readonly expires_at?: number
  readonly refresh_token?: string
  readonly scope: string
}

export interface OAuthRevokeRequest {
  readonly client_id: string
  readonly client_secret?: string
  readonly token: string
  readonly token_type_hint?: "access_token" | "refresh_token"
}

export interface OAuthTokenError {
  readonly error: string
  readonly error_description?: string
  readonly code: "AUTH_REFUSED" | "RATE_LIMITED"
  readonly reasonCode: string
  readonly message: string
  readonly nextStep: string
  readonly retryable: boolean
  readonly requestId: string
}

export interface OAuthClientRegistrationRequest {
  readonly redirect_uris?: readonly string[]
  readonly scope?: string
  readonly client_name?: string
  readonly client_uri?: string
  readonly logo_uri?: string
  readonly contacts?: readonly string[]
  readonly tos_uri?: string
  readonly policy_uri?: string
  readonly software_id?: string
  readonly software_version?: string
  readonly software_statement?: string
  readonly post_logout_redirect_uris?: readonly string[]
  readonly backchannel_logout_uri?: string
  readonly backchannel_logout_session_required?: boolean
  readonly token_endpoint_auth_method?: "none" | "client_secret_post" | "client_secret_basic" | "private_key_jwt"
  readonly jwks?: Record<string, unknown>
  readonly jwks_uri?: string
  readonly grant_types?: readonly ("authorization_code" | "refresh_token" | "implicit" | "client_credentials")[]
  readonly response_types?: readonly "code"[]
  readonly application_type?: "web" | "native"
  readonly subject_type?: "public" | "pairwise"
  readonly dpop_bound_access_tokens?: boolean
  readonly resources?: readonly string[]
}

export interface OAuthClientRegistration {
  readonly client_id: string
  readonly client_secret?: string
  readonly client_secret_expires_at?: number
  readonly client_id_issued_at?: number
  readonly scope?: string
  readonly client_name?: string
  readonly redirect_uris?: readonly string[]
  readonly token_endpoint_auth_method?: "none" | "client_secret_post" | "client_secret_basic" | "private_key_jwt"
  readonly grant_types?: readonly string[]
  readonly response_types?: readonly string[]
  readonly application_type?: "web" | "native"
  readonly disabled?: boolean
  readonly dpop_bound_access_tokens?: boolean
}

export interface OAuthClientRegistrationFailure {
  readonly error?: string
  readonly error_description?: string
  readonly code: "AUTH_REFUSED" | "RATE_LIMITED"
  readonly reasonCode: string
  readonly message: string
  readonly nextStep: string
  readonly retryable: boolean
  readonly requestId: string
}

export interface SignOutResult {
  readonly success: boolean
}

export interface SessionRecord {
  readonly id: string
  readonly userId: string
  readonly expiresAt: string
  readonly token?: string
  readonly ipAddress?: string | null
  readonly userAgent?: string | null
  readonly impersonatedBy?: string | null
  readonly createdAt?: string
  readonly updatedAt?: string
}

export interface SessionRead {
  readonly session: SessionRecord
  readonly user: { readonly id: string; readonly email: string; readonly name?: string; readonly emailVerified?: boolean; readonly role?: string }
}

export interface BillingState {
  readonly plan: string
  readonly billing: "none" | "allowance" | "credit" | "exempt"
  readonly creditMicroUsd: string
  readonly boxHoursUsed: number
  readonly boxHoursCap: number | null
  readonly maxActiveBoxes: number
  readonly month: string
}

export interface BillingCheckoutRequest {
  readonly product: "credit" | "starter"
}

export interface BillingUrl {
  readonly url: string
}

export interface BillingLimitRequestCreate {
  readonly maxActiveBoxes: number
  readonly note?: string
}

export interface BillingLimitRequestAccepted {
  readonly requestId: string
  readonly status: "pending"
}

export interface ErrorEnvelope {
  readonly error: SafeError
  readonly requestId: string
}

export interface OpenCloudBoxClient {
  listSizes(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<BoxSizePage | ErrorEnvelope>>
  checkGpuSpec(args?: { readonly query?: { readonly gpuType?: string; readonly gpuCount?: number; readonly lifetimeSeconds?: number; readonly cpu?: number; readonly memoryMib?: number; readonly diskGib?: number }; readonly signal?: AbortSignal }): Promise<ApiResult<GpuCheck | ErrorEnvelope>>
  listProjects(args?: { readonly query?: { readonly cursor?: string; readonly limit?: number; readonly order?: string }; readonly signal?: AbortSignal }): Promise<ApiResult<ProjectPage | ErrorEnvelope>>
  createProject(args: { readonly body: CreateProjectRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Project | ErrorEnvelope>>
  getProject(args: { readonly path: { readonly projectId: string }; readonly signal?: AbortSignal }): Promise<ApiResult<Project | ErrorEnvelope>>
  updateProject(args: { readonly path: { readonly projectId: string }; readonly body: UpdateProjectRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Project | ErrorEnvelope>>
  deleteProject(args: { readonly path: { readonly projectId: string }; readonly body?: DeleteConfirmationRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>>
  listEnvironments(args: { readonly path: { readonly projectId: string }; readonly query?: { readonly cursor?: string; readonly limit?: number }; readonly signal?: AbortSignal }): Promise<ApiResult<EnvironmentPage | ErrorEnvelope>>
  createEnvironment(args: { readonly path: { readonly projectId: string }; readonly body: CreateEnvironmentRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Environment | ErrorEnvelope>>
  getEnvironment(args: { readonly path: { readonly environmentId: string }; readonly signal?: AbortSignal }): Promise<ApiResult<Environment | ErrorEnvelope>>
  updateEnvironment(args: { readonly path: { readonly environmentId: string }; readonly body: UpdateEnvironmentRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Environment | ErrorEnvelope>>
  listSessions(args: { readonly path: { readonly projectId: string }; readonly query?: { readonly cursor?: string; readonly limit?: number; readonly includeDestroyed?: string }; readonly signal?: AbortSignal }): Promise<ApiResult<SessionPage | ErrorEnvelope>>
  createSession(args: { readonly path: { readonly projectId: string }; readonly body: CreateSessionRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<SessionCreateResponse | ErrorEnvelope>>
  listOwnerSessions(args?: { readonly query?: { readonly cursor?: string; readonly limit?: number; readonly includeDestroyed?: string }; readonly signal?: AbortSignal }): Promise<ApiResult<SessionPage | ErrorEnvelope>>
  getSession(args: { readonly path: { readonly sessionId: string }; readonly signal?: AbortSignal }): Promise<ApiResult<Session | ErrorEnvelope>>
  startSession(args: { readonly path: { readonly sessionId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>>
  stopSession(args: { readonly path: { readonly sessionId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>>
  destroySession(args: { readonly path: { readonly sessionId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>>
  createSshAccess(args: { readonly path: { readonly sessionId: string }; readonly body?: SshAccessRequest; readonly signal?: AbortSignal }): Promise<ApiResult<SessionSshAccess | ErrorEnvelope>>
  listSnapshots(args: { readonly path: { readonly sessionId: string }; readonly signal?: AbortSignal }): Promise<ApiResult<SessionSnapshotList | ErrorEnvelope>>
  createSnapshot(args: { readonly path: { readonly sessionId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>>
  restoreSnapshot(args: { readonly path: { readonly sessionId: string; readonly snapshotId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>>
  deleteSnapshot(args: { readonly path: { readonly sessionId: string; readonly snapshotId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>>
  listOperations(args?: { readonly query?: { readonly cursor?: string; readonly limit?: number; readonly sessionId?: string }; readonly signal?: AbortSignal }): Promise<ApiResult<OperationPage | ErrorEnvelope>>
  getOperation(args: { readonly path: { readonly operationId: string }; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>>
  cancelOperation(args: { readonly path: { readonly operationId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>>
  createExecution(args: { readonly path: { readonly sessionId: string }; readonly body: CreateExecutionRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Execution | ErrorEnvelope>>
  getExecution(args: { readonly path: { readonly executionId: string }; readonly signal?: AbortSignal }): Promise<ApiResult<Execution | ErrorEnvelope>>
  listExecutionEvents(args: { readonly path: { readonly executionId: string }; readonly query?: { readonly cursor?: string; readonly limit?: number }; readonly signal?: AbortSignal }): Promise<ApiResult<ExecutionEventPage | ErrorEnvelope>>
  getExecutionResult(args: { readonly path: { readonly executionId: string }; readonly signal?: AbortSignal }): Promise<ApiResult<ExecutionResult | ErrorEnvelope>>
  cancelExecution(args: { readonly path: { readonly executionId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Execution | ErrorEnvelope>>
  planSourceCas(args: { readonly path: { readonly sessionId: string }; readonly body: CasPlanRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<CasSourceResult | ErrorEnvelope>>
  applySourceCas(args: { readonly path: { readonly sessionId: string }; readonly body: CasApplyRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<CasSourceResult | ErrorEnvelope>>
  pushSourceFiles(args: { readonly path: { readonly sessionId: string }; readonly body: SourceFilesPushRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<CasSourceResult | ErrorEnvelope>>
  checkSourceCas(args: { readonly path: { readonly sessionId: string }; readonly body: CasCheckRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<CasCheckResult | ErrorEnvelope>>
  createSourceSnapshot(args: { readonly path: { readonly sessionId: string }; readonly body: CasSnapshotRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<CasSnapshotResult | ErrorEnvelope>>
  readSourceSnapshotPage(args: { readonly path: { readonly sessionId: string }; readonly body: CasSnapshotPageRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<CasSnapshotPageResult | ErrorEnvelope>>
  fastApplySourceCas(args: { readonly path: { readonly sessionId: string }; readonly body: CasFastApplyRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<CasFastApplyResult | ErrorEnvelope>>
  createSourcePull(args: { readonly path: { readonly sessionId: string }; readonly body: CasPullRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<CasPullResult | ErrorEnvelope>>
  listSourceManifests(args: { readonly path: { readonly sessionId: string }; readonly query?: { readonly cursor?: string; readonly limit?: number }; readonly signal?: AbortSignal }): Promise<ApiResult<SourceManifestPage | ErrorEnvelope>>
  createSourceManifest(args: { readonly path: { readonly sessionId: string }; readonly body: CreateSourceManifestRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<SourceManifest | ErrorEnvelope>>
  uploadSourceChunk(args: { readonly path: { readonly manifestId: string; readonly chunkIndex: number }; readonly body: UploadSourceChunkRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<ChunkReceipt | ErrorEnvelope>>
  verifySourceChecksum(args: { readonly path: { readonly manifestId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<SourceVerification | ErrorEnvelope>>
  listSecretReferences(args: { readonly path: { readonly environmentId: string }; readonly query?: { readonly cursor?: string; readonly limit?: number }; readonly signal?: AbortSignal }): Promise<ApiResult<SecretReferencePage | ErrorEnvelope>>
  createSecretReference(args: { readonly path: { readonly environmentId: string }; readonly body: CreateSecretReferenceRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<SecretReference | ErrorEnvelope>>
  getSecretReference(args: { readonly path: { readonly secretReferenceId: string }; readonly signal?: AbortSignal }): Promise<ApiResult<SecretReference | ErrorEnvelope>>
  deleteSecretReference(args: { readonly path: { readonly secretReferenceId: string }; readonly body?: DeleteSecretReferenceRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<SecretReference | ErrorEnvelope>>
  rotateSecretReference(args: { readonly path: { readonly secretReferenceId: string }; readonly body: RotateSecretReferenceRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<SecretReference | ErrorEnvelope>>
  reconcileSecretReference(args: { readonly path: { readonly secretReferenceId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<SecretReference | ErrorEnvelope>>
  getBilling(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<BillingState | ErrorEnvelope>>
  createBillingCheckout(args: { readonly body: BillingCheckoutRequest; readonly signal?: AbortSignal }): Promise<ApiResult<BillingUrl | ErrorEnvelope>>
  createBillingPortal(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<BillingUrl | ErrorEnvelope>>
  createBillingLimitRequest(args: { readonly body: BillingLimitRequestCreate; readonly signal?: AbortSignal }): Promise<ApiResult<BillingLimitRequestAccepted | ErrorEnvelope>>
  getMe(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<ActorResponse | ErrorEnvelope | AuthRefusal>>
  getMeta(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<ApiMeta | ErrorEnvelope>>
  readAuthSession(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<SessionRead | null | ErrorEnvelope | AuthRefusal>>
  readAuthSessionByPost(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<unknown>>
  listAuthSessions(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<readonly SessionRecord[] | ErrorEnvelope | AuthRefusal>>
  listLinkedAccounts(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<readonly Record<string, unknown>[] | ErrorEnvelope | AuthRefusal>>
  revokeAllSessions(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<{ readonly status: boolean } | ErrorEnvelope | AuthRefusal>>
  revokeOtherSessions(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<{ readonly status: boolean } | ErrorEnvelope | AuthRefusal>>
  authorizeOAuth(args?: { readonly query?: { readonly response_type?: string; readonly client_id?: string; readonly redirect_uri?: string; readonly scope?: string; readonly state?: string; readonly code_challenge?: string; readonly code_challenge_method?: string; readonly resource?: string; readonly prompt?: string }; readonly signal?: AbortSignal }): Promise<ApiResult<AuthorizeHop | ErrorEnvelope>>
  authorizeOAuthForm(args: { readonly body: AuthorizeRequest; readonly signal?: AbortSignal }): Promise<ApiResult<AuthorizeHop | ErrorEnvelope | AuthRefusal>>
  exchangeOAuthToken(args: { readonly body: OAuthTokenRequest; readonly signal?: AbortSignal }): Promise<ApiResult<OAuthTokenResponse | ErrorEnvelope | OAuthTokenError | AuthRefusal>>
  revokeOAuthToken(args: { readonly body: OAuthRevokeRequest; readonly signal?: AbortSignal }): Promise<ApiResult<null | ErrorEnvelope | OAuthTokenError | AuthRefusal>>
  registerOAuthClient(args: { readonly body: OAuthClientRegistrationRequest; readonly signal?: AbortSignal }): Promise<ApiResult<OAuthClientRegistration | ErrorEnvelope | OAuthTokenError | AuthRefusal | OAuthClientRegistrationRateLimitedError | OAuthClientRegistrationFailure>>
  signOut(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<SignOutResult | ErrorEnvelope | AuthRefusal>>
}

export interface ClientOptions {
  readonly transport?: ApiTransport
  readonly headers?: Readonly<Record<string, string>>
}

export function createClient(baseUrl: string, options: ClientOptions = {}): OpenCloudBoxClient {
  const transport = options.transport ?? (globalThis as unknown as ApiTransport)
  const defaultHeaders = options.headers ?? {}
  const normalizedBase = baseUrl.replace(/\/v1\/?$/, '').replace(/\/$/, '')
  return {
    async listSizes(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<BoxSizePage | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sizes`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as BoxSizePage | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async checkGpuSpec(args?: { readonly query?: { readonly gpuType?: string; readonly gpuCount?: number; readonly lifetimeSeconds?: number; readonly cpu?: number; readonly memoryMib?: number; readonly diskGib?: number }; readonly signal?: AbortSignal }): Promise<ApiResult<GpuCheck | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/gpu-check`)
      if (args?.query !== undefined) {
        if (args.query.gpuType !== undefined) url.searchParams.set("gpuType", String(args.query.gpuType))
        if (args.query.gpuCount !== undefined) url.searchParams.set("gpuCount", String(args.query.gpuCount))
        if (args.query.lifetimeSeconds !== undefined) url.searchParams.set("lifetimeSeconds", String(args.query.lifetimeSeconds))
        if (args.query.cpu !== undefined) url.searchParams.set("cpu", String(args.query.cpu))
        if (args.query.memoryMib !== undefined) url.searchParams.set("memoryMib", String(args.query.memoryMib))
        if (args.query.diskGib !== undefined) url.searchParams.set("diskGib", String(args.query.diskGib))
      }
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as GpuCheck | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async listProjects(args?: { readonly query?: { readonly cursor?: string; readonly limit?: number; readonly order?: string }; readonly signal?: AbortSignal }): Promise<ApiResult<ProjectPage | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/projects`)
      if (args?.query !== undefined) {
        if (args.query.cursor !== undefined) url.searchParams.set("cursor", String(args.query.cursor))
        if (args.query.limit !== undefined) url.searchParams.set("limit", String(args.query.limit))
        if (args.query.order !== undefined) url.searchParams.set("order", String(args.query.order))
      }
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as ProjectPage | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async createProject(args: { readonly body: CreateProjectRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Project | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/projects`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Project | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async getProject(args: { readonly path: { readonly projectId: string }; readonly signal?: AbortSignal }): Promise<ApiResult<Project | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/projects/${encodeURIComponent(String(args.path.projectId))}`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Project | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async updateProject(args: { readonly path: { readonly projectId: string }; readonly body: UpdateProjectRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Project | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/projects/${encodeURIComponent(String(args.path.projectId))}`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "PATCH",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Project | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async deleteProject(args: { readonly path: { readonly projectId: string }; readonly body?: DeleteConfirmationRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/projects/${encodeURIComponent(String(args.path.projectId))}`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "DELETE",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Operation | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async listEnvironments(args: { readonly path: { readonly projectId: string }; readonly query?: { readonly cursor?: string; readonly limit?: number }; readonly signal?: AbortSignal }): Promise<ApiResult<EnvironmentPage | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/projects/${encodeURIComponent(String(args.path.projectId))}/environments`)
      if (args?.query !== undefined) {
        if (args.query.cursor !== undefined) url.searchParams.set("cursor", String(args.query.cursor))
        if (args.query.limit !== undefined) url.searchParams.set("limit", String(args.query.limit))
      }
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as EnvironmentPage | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async createEnvironment(args: { readonly path: { readonly projectId: string }; readonly body: CreateEnvironmentRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Environment | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/projects/${encodeURIComponent(String(args.path.projectId))}/environments`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Environment | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async getEnvironment(args: { readonly path: { readonly environmentId: string }; readonly signal?: AbortSignal }): Promise<ApiResult<Environment | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/environments/${encodeURIComponent(String(args.path.environmentId))}`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Environment | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async updateEnvironment(args: { readonly path: { readonly environmentId: string }; readonly body: UpdateEnvironmentRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Environment | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/environments/${encodeURIComponent(String(args.path.environmentId))}`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "PATCH",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Environment | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async listSessions(args: { readonly path: { readonly projectId: string }; readonly query?: { readonly cursor?: string; readonly limit?: number; readonly includeDestroyed?: string }; readonly signal?: AbortSignal }): Promise<ApiResult<SessionPage | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/projects/${encodeURIComponent(String(args.path.projectId))}/sessions`)
      if (args?.query !== undefined) {
        if (args.query.cursor !== undefined) url.searchParams.set("cursor", String(args.query.cursor))
        if (args.query.limit !== undefined) url.searchParams.set("limit", String(args.query.limit))
        if (args.query.includeDestroyed !== undefined) url.searchParams.set("includeDestroyed", String(args.query.includeDestroyed))
      }
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as SessionPage | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async createSession(args: { readonly path: { readonly projectId: string }; readonly body: CreateSessionRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<SessionCreateResponse | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/projects/${encodeURIComponent(String(args.path.projectId))}/sessions`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as SessionCreateResponse | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async listOwnerSessions(args?: { readonly query?: { readonly cursor?: string; readonly limit?: number; readonly includeDestroyed?: string }; readonly signal?: AbortSignal }): Promise<ApiResult<SessionPage | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions`)
      if (args?.query !== undefined) {
        if (args.query.cursor !== undefined) url.searchParams.set("cursor", String(args.query.cursor))
        if (args.query.limit !== undefined) url.searchParams.set("limit", String(args.query.limit))
        if (args.query.includeDestroyed !== undefined) url.searchParams.set("includeDestroyed", String(args.query.includeDestroyed))
      }
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as SessionPage | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async getSession(args: { readonly path: { readonly sessionId: string }; readonly signal?: AbortSignal }): Promise<ApiResult<Session | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Session | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async startSession(args: { readonly path: { readonly sessionId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/start`)
      const headers: Record<string, string> = { ...defaultHeaders }
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Operation | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async stopSession(args: { readonly path: { readonly sessionId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/stop`)
      const headers: Record<string, string> = { ...defaultHeaders }
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Operation | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async destroySession(args: { readonly path: { readonly sessionId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/destroy`)
      const headers: Record<string, string> = { ...defaultHeaders }
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Operation | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async createSshAccess(args: { readonly path: { readonly sessionId: string }; readonly body?: SshAccessRequest; readonly signal?: AbortSignal }): Promise<ApiResult<SessionSshAccess | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/ssh-access`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as SessionSshAccess | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async listSnapshots(args: { readonly path: { readonly sessionId: string }; readonly signal?: AbortSignal }): Promise<ApiResult<SessionSnapshotList | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/snapshots`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as SessionSnapshotList | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async createSnapshot(args: { readonly path: { readonly sessionId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/snapshots`)
      const headers: Record<string, string> = { ...defaultHeaders }
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Operation | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async restoreSnapshot(args: { readonly path: { readonly sessionId: string; readonly snapshotId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/snapshots/${encodeURIComponent(String(args.path.snapshotId))}/restore`)
      const headers: Record<string, string> = { ...defaultHeaders }
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Operation | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async deleteSnapshot(args: { readonly path: { readonly sessionId: string; readonly snapshotId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/snapshots/${encodeURIComponent(String(args.path.snapshotId))}`)
      const headers: Record<string, string> = { ...defaultHeaders }
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "DELETE",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Operation | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async listOperations(args?: { readonly query?: { readonly cursor?: string; readonly limit?: number; readonly sessionId?: string }; readonly signal?: AbortSignal }): Promise<ApiResult<OperationPage | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/operations`)
      if (args?.query !== undefined) {
        if (args.query.cursor !== undefined) url.searchParams.set("cursor", String(args.query.cursor))
        if (args.query.limit !== undefined) url.searchParams.set("limit", String(args.query.limit))
        if (args.query.sessionId !== undefined) url.searchParams.set("sessionId", String(args.query.sessionId))
      }
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as OperationPage | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async getOperation(args: { readonly path: { readonly operationId: string }; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/operations/${encodeURIComponent(String(args.path.operationId))}`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Operation | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async cancelOperation(args: { readonly path: { readonly operationId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Operation | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/operations/${encodeURIComponent(String(args.path.operationId))}/cancel`)
      const headers: Record<string, string> = { ...defaultHeaders }
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Operation | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async createExecution(args: { readonly path: { readonly sessionId: string }; readonly body: CreateExecutionRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Execution | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/executions`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Execution | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async getExecution(args: { readonly path: { readonly executionId: string }; readonly signal?: AbortSignal }): Promise<ApiResult<Execution | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/executions/${encodeURIComponent(String(args.path.executionId))}`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Execution | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async listExecutionEvents(args: { readonly path: { readonly executionId: string }; readonly query?: { readonly cursor?: string; readonly limit?: number }; readonly signal?: AbortSignal }): Promise<ApiResult<ExecutionEventPage | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/executions/${encodeURIComponent(String(args.path.executionId))}/events`)
      if (args?.query !== undefined) {
        if (args.query.cursor !== undefined) url.searchParams.set("cursor", String(args.query.cursor))
        if (args.query.limit !== undefined) url.searchParams.set("limit", String(args.query.limit))
      }
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as ExecutionEventPage | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async getExecutionResult(args: { readonly path: { readonly executionId: string }; readonly signal?: AbortSignal }): Promise<ApiResult<ExecutionResult | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/executions/${encodeURIComponent(String(args.path.executionId))}/result`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as ExecutionResult | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async cancelExecution(args: { readonly path: { readonly executionId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<Execution | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/executions/${encodeURIComponent(String(args.path.executionId))}/cancel`)
      const headers: Record<string, string> = { ...defaultHeaders }
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as Execution | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async planSourceCas(args: { readonly path: { readonly sessionId: string }; readonly body: CasPlanRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<CasSourceResult | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/source/cas/plan`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as CasSourceResult | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async applySourceCas(args: { readonly path: { readonly sessionId: string }; readonly body: CasApplyRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<CasSourceResult | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/source/cas/apply`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as CasSourceResult | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async pushSourceFiles(args: { readonly path: { readonly sessionId: string }; readonly body: SourceFilesPushRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<CasSourceResult | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/source/files`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as CasSourceResult | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async checkSourceCas(args: { readonly path: { readonly sessionId: string }; readonly body: CasCheckRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<CasCheckResult | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/source/cas/check`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as CasCheckResult | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async createSourceSnapshot(args: { readonly path: { readonly sessionId: string }; readonly body: CasSnapshotRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<CasSnapshotResult | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/source/cas/snapshot`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as CasSnapshotResult | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async readSourceSnapshotPage(args: { readonly path: { readonly sessionId: string }; readonly body: CasSnapshotPageRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<CasSnapshotPageResult | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/source/cas/snapshot/page`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as CasSnapshotPageResult | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async fastApplySourceCas(args: { readonly path: { readonly sessionId: string }; readonly body: CasFastApplyRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<CasFastApplyResult | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/source/cas/fast`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as CasFastApplyResult | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async createSourcePull(args: { readonly path: { readonly sessionId: string }; readonly body: CasPullRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<CasPullResult | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/source/cas/pull`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as CasPullResult | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async listSourceManifests(args: { readonly path: { readonly sessionId: string }; readonly query?: { readonly cursor?: string; readonly limit?: number }; readonly signal?: AbortSignal }): Promise<ApiResult<SourceManifestPage | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/source/manifests`)
      if (args?.query !== undefined) {
        if (args.query.cursor !== undefined) url.searchParams.set("cursor", String(args.query.cursor))
        if (args.query.limit !== undefined) url.searchParams.set("limit", String(args.query.limit))
      }
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as SourceManifestPage | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async createSourceManifest(args: { readonly path: { readonly sessionId: string }; readonly body: CreateSourceManifestRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<SourceManifest | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/sessions/${encodeURIComponent(String(args.path.sessionId))}/source/manifests`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as SourceManifest | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async uploadSourceChunk(args: { readonly path: { readonly manifestId: string; readonly chunkIndex: number }; readonly body: UploadSourceChunkRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<ChunkReceipt | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/source/manifests/${encodeURIComponent(String(args.path.manifestId))}/chunks/${encodeURIComponent(String(args.path.chunkIndex))}`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "PUT",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as ChunkReceipt | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async verifySourceChecksum(args: { readonly path: { readonly manifestId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<SourceVerification | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/source/manifests/${encodeURIComponent(String(args.path.manifestId))}/checksum`)
      const headers: Record<string, string> = { ...defaultHeaders }
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as SourceVerification | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async listSecretReferences(args: { readonly path: { readonly environmentId: string }; readonly query?: { readonly cursor?: string; readonly limit?: number }; readonly signal?: AbortSignal }): Promise<ApiResult<SecretReferencePage | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/environments/${encodeURIComponent(String(args.path.environmentId))}/secret-references`)
      if (args?.query !== undefined) {
        if (args.query.cursor !== undefined) url.searchParams.set("cursor", String(args.query.cursor))
        if (args.query.limit !== undefined) url.searchParams.set("limit", String(args.query.limit))
      }
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as SecretReferencePage | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async createSecretReference(args: { readonly path: { readonly environmentId: string }; readonly body: CreateSecretReferenceRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<SecretReference | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/environments/${encodeURIComponent(String(args.path.environmentId))}/secret-references`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as SecretReference | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async getSecretReference(args: { readonly path: { readonly secretReferenceId: string }; readonly signal?: AbortSignal }): Promise<ApiResult<SecretReference | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/secret-references/${encodeURIComponent(String(args.path.secretReferenceId))}`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as SecretReference | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async deleteSecretReference(args: { readonly path: { readonly secretReferenceId: string }; readonly body?: DeleteSecretReferenceRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<SecretReference | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/secret-references/${encodeURIComponent(String(args.path.secretReferenceId))}`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "DELETE",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as SecretReference | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async rotateSecretReference(args: { readonly path: { readonly secretReferenceId: string }; readonly body: RotateSecretReferenceRequest; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<SecretReference | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/secret-references/${encodeURIComponent(String(args.path.secretReferenceId))}/rotate`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as SecretReference | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async reconcileSecretReference(args: { readonly path: { readonly secretReferenceId: string }; readonly idempotencyKey: string; readonly signal?: AbortSignal }): Promise<ApiResult<SecretReference | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/secret-references/${encodeURIComponent(String(args.path.secretReferenceId))}/reconcile`)
      const headers: Record<string, string> = { ...defaultHeaders }
      headers['idempotency-key'] = args.idempotencyKey
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as SecretReference | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async getBilling(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<BillingState | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/billing`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as BillingState | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async createBillingCheckout(args: { readonly body: BillingCheckoutRequest; readonly signal?: AbortSignal }): Promise<ApiResult<BillingUrl | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/billing/checkout`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as BillingUrl | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async createBillingPortal(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<BillingUrl | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/billing/portal`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as BillingUrl | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async createBillingLimitRequest(args: { readonly body: BillingLimitRequestCreate; readonly signal?: AbortSignal }): Promise<ApiResult<BillingLimitRequestAccepted | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/billing/limit-requests`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as BillingLimitRequestAccepted | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async getMe(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<ActorResponse | ErrorEnvelope | AuthRefusal>> {
      const url = new URL(`${normalizedBase}/v1/me`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as ActorResponse | ErrorEnvelope | AuthRefusal,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async getMeta(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<ApiMeta | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/meta`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as ApiMeta | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async readAuthSession(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<SessionRead | null | ErrorEnvelope | AuthRefusal>> {
      const url = new URL(`${normalizedBase}/v1/auth/get-session`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as SessionRead | null | ErrorEnvelope | AuthRefusal,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async readAuthSessionByPost(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<unknown>> {
      const url = new URL(`${normalizedBase}/v1/auth/get-session`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as unknown,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async listAuthSessions(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<readonly SessionRecord[] | ErrorEnvelope | AuthRefusal>> {
      const url = new URL(`${normalizedBase}/v1/auth/list-sessions`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as readonly SessionRecord[] | ErrorEnvelope | AuthRefusal,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async listLinkedAccounts(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<readonly Record<string, unknown>[] | ErrorEnvelope | AuthRefusal>> {
      const url = new URL(`${normalizedBase}/v1/auth/list-accounts`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as readonly Record<string, unknown>[] | ErrorEnvelope | AuthRefusal,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async revokeAllSessions(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<{ readonly status: boolean } | ErrorEnvelope | AuthRefusal>> {
      const url = new URL(`${normalizedBase}/v1/auth/revoke-sessions`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as { readonly status: boolean } | ErrorEnvelope | AuthRefusal,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async revokeOtherSessions(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<{ readonly status: boolean } | ErrorEnvelope | AuthRefusal>> {
      const url = new URL(`${normalizedBase}/v1/auth/revoke-other-sessions`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as { readonly status: boolean } | ErrorEnvelope | AuthRefusal,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async authorizeOAuth(args?: { readonly query?: { readonly response_type?: string; readonly client_id?: string; readonly redirect_uri?: string; readonly scope?: string; readonly state?: string; readonly code_challenge?: string; readonly code_challenge_method?: string; readonly resource?: string; readonly prompt?: string }; readonly signal?: AbortSignal }): Promise<ApiResult<AuthorizeHop | ErrorEnvelope>> {
      const url = new URL(`${normalizedBase}/v1/auth/oauth2/authorize`)
      if (args?.query !== undefined) {
        if (args.query.response_type !== undefined) url.searchParams.set("response_type", String(args.query.response_type))
        if (args.query.client_id !== undefined) url.searchParams.set("client_id", String(args.query.client_id))
        if (args.query.redirect_uri !== undefined) url.searchParams.set("redirect_uri", String(args.query.redirect_uri))
        if (args.query.scope !== undefined) url.searchParams.set("scope", String(args.query.scope))
        if (args.query.state !== undefined) url.searchParams.set("state", String(args.query.state))
        if (args.query.code_challenge !== undefined) url.searchParams.set("code_challenge", String(args.query.code_challenge))
        if (args.query.code_challenge_method !== undefined) url.searchParams.set("code_challenge_method", String(args.query.code_challenge_method))
        if (args.query.resource !== undefined) url.searchParams.set("resource", String(args.query.resource))
        if (args.query.prompt !== undefined) url.searchParams.set("prompt", String(args.query.prompt))
      }
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "GET",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as AuthorizeHop | ErrorEnvelope,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async authorizeOAuthForm(args: { readonly body: AuthorizeRequest; readonly signal?: AbortSignal }): Promise<ApiResult<AuthorizeHop | ErrorEnvelope | AuthRefusal>> {
      const url = new URL(`${normalizedBase}/v1/auth/oauth2/authorize`)
      const headers: Record<string, string> = { ...defaultHeaders }
      headers['content-type'] = "application/x-www-form-urlencoded"
      const form = new URLSearchParams()
      if (args.body.response_type !== undefined) form.set("response_type", String(args.body.response_type))
      if (args.body.client_id !== undefined) form.set("client_id", String(args.body.client_id))
      if (args.body.redirect_uri !== undefined) form.set("redirect_uri", String(args.body.redirect_uri))
      if (args.body.scope !== undefined) form.set("scope", String(args.body.scope))
      if (args.body.state !== undefined) form.set("state", String(args.body.state))
      if (args.body.code_challenge !== undefined) form.set("code_challenge", String(args.body.code_challenge))
      if (args.body.code_challenge_method !== undefined) form.set("code_challenge_method", String(args.body.code_challenge_method))
      if (args.body.resource !== undefined) form.set("resource", String(args.body.resource))
      if (args.body.prompt !== undefined) form.set("prompt", String(args.body.prompt))
      if (args.body.oauth_query !== undefined) form.set("oauth_query", String(args.body.oauth_query))
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        body: form.toString(),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as AuthorizeHop | ErrorEnvelope | AuthRefusal,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async exchangeOAuthToken(args: { readonly body: OAuthTokenRequest; readonly signal?: AbortSignal }): Promise<ApiResult<OAuthTokenResponse | ErrorEnvelope | OAuthTokenError | AuthRefusal>> {
      const url = new URL(`${normalizedBase}/v1/auth/oauth2/token`)
      const headers: Record<string, string> = { ...defaultHeaders }
      headers['content-type'] = "application/x-www-form-urlencoded"
      const form = new URLSearchParams()
      if (args.body.grant_type !== undefined) form.set("grant_type", String(args.body.grant_type))
      if (args.body.client_id !== undefined) form.set("client_id", String(args.body.client_id))
      if (args.body.client_secret !== undefined) form.set("client_secret", String(args.body.client_secret))
      if (args.body.code !== undefined) form.set("code", String(args.body.code))
      if (args.body.code_verifier !== undefined) form.set("code_verifier", String(args.body.code_verifier))
      if (args.body.redirect_uri !== undefined) form.set("redirect_uri", String(args.body.redirect_uri))
      if (args.body.refresh_token !== undefined) form.set("refresh_token", String(args.body.refresh_token))
      if (args.body.resource !== undefined) form.set("resource", String(args.body.resource))
      if (args.body.scope !== undefined) form.set("scope", String(args.body.scope))
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        body: form.toString(),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as OAuthTokenResponse | ErrorEnvelope | OAuthTokenError | AuthRefusal,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async revokeOAuthToken(args: { readonly body: OAuthRevokeRequest; readonly signal?: AbortSignal }): Promise<ApiResult<null | ErrorEnvelope | OAuthTokenError | AuthRefusal>> {
      const url = new URL(`${normalizedBase}/v1/auth/oauth2/revoke`)
      const headers: Record<string, string> = { ...defaultHeaders }
      headers['content-type'] = "application/x-www-form-urlencoded"
      const form = new URLSearchParams()
      if (args.body.client_id !== undefined) form.set("client_id", String(args.body.client_id))
      if (args.body.client_secret !== undefined) form.set("client_secret", String(args.body.client_secret))
      if (args.body.token !== undefined) form.set("token", String(args.body.token))
      if (args.body.token_type_hint !== undefined) form.set("token_type_hint", String(args.body.token_type_hint))
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        body: form.toString(),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as null | ErrorEnvelope | OAuthTokenError | AuthRefusal,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async registerOAuthClient(args: { readonly body: OAuthClientRegistrationRequest; readonly signal?: AbortSignal }): Promise<ApiResult<OAuthClientRegistration | ErrorEnvelope | OAuthTokenError | AuthRefusal | OAuthClientRegistrationRateLimitedError | OAuthClientRegistrationFailure>> {
      const url = new URL(`${normalizedBase}/v1/auth/oauth2/register`)
      const headers: Record<string, string> = { ...defaultHeaders }
      if (args?.body !== undefined) headers['content-type'] = 'application/json'
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.body === undefined ? {} : { body: JSON.stringify(args.body) }),
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as OAuthClientRegistration | ErrorEnvelope | OAuthTokenError | AuthRefusal | OAuthClientRegistrationRateLimitedError | OAuthClientRegistrationFailure,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
    async signOut(args?: { readonly signal?: AbortSignal }): Promise<ApiResult<SignOutResult | ErrorEnvelope | AuthRefusal>> {
      const url = new URL(`${normalizedBase}/v1/auth/sign-out`)
      const headers: Record<string, string> = { ...defaultHeaders }
      const response = await transport.fetch(url, {
        method: "POST",
        headers,
        ...(args?.signal === undefined ? {} : { signal: args.signal }),
      })
      const text = await response.text()
      const parsed: unknown = text.length === 0 ? null : JSON.parse(text)
      return {
        body: parsed as SignOutResult | ErrorEnvelope | AuthRefusal,
        requestId: response.headers.get('x-request-id'),
        replay: response.headers.get('idempotency-replayed') === 'true',
        retryAfter: response.headers.get('retry-after'),
        status: response.status,
      }
    },
  }
}
