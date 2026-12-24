import {
  type CredentialStore,
  type HostedOAuthCredential,
  type HostedOAuthCredentialKey,
  HostedOAuthCredentialSchema,
} from '../credentials/store.js'
import { OcboxError } from '../errors/index.js'
import type { ClockPort } from './clock.js'
import { AuthBindingError, isLoginRequired, LoginRequiredError, newRequestId } from './errors.js'
import type { AuthMetadata, AuthMetadataRepository } from './metadata.js'
import type { CliTokenPair } from './oauth-client.js'

export interface TokenRefreshInput {
  readonly refreshToken: string
  readonly signal?: AbortSignal | undefined
}

export type TokenRefresh = (input: TokenRefreshInput) => Promise<CliTokenPair>

export interface RefreshRequest {
  readonly signal?: AbortSignal | undefined
  /**
   * Set when the refresh is triggered by a 401 for this access token. Rotation
   * is then forced even if the credential is not yet time-expiring, but only
   * while the store still holds exactly this token; a newer generation another
   * process already rotated to is adopted as-is.
   */
  readonly rejectedAccessToken?: string | undefined
}

/**
 * Cross-process refresh coordinator. The in-process operation chain serializes
 * refreshes per object; hosts with a shared state directory inject a bounded
 * coordinator (e.g. the T3 exclusive file lock) so two CLI processes can never
 * present the same rotating refresh token to the server at once, which would
 * be classified as refresh reuse and could revoke the family. The signal makes
 * waiting for another process cancellable.
 */
export type RefreshGate = <Result>(
  action: () => Promise<Result>,
  signal?: AbortSignal | undefined,
) => Promise<Result>

/**
 * Issuance binding facts. A stored credential is only usable when the
 * machine-level metadata attests that it was minted by the same configured
 * issuer for the same client, for exactly this credential
 * identity, and that it covers the required scopes — a credential minted by one
 * deployment cannot be replayed against another configured API.
 */
export interface CredentialBinding {
  readonly expectedIssuer: string
  readonly expectedClientId: string
  readonly metadataRepository: AuthMetadataRepository
}

export interface HostedTokenManagerOptions {
  readonly store: CredentialStore
  readonly key: HostedOAuthCredentialKey
  readonly clock: ClockPort
  readonly refresh: TokenRefresh
  readonly expirySkewMilliseconds: number
  readonly requiredScopes?: readonly string[]
  readonly onRefreshed?: (credential: HostedOAuthCredential) => Promise<void> | void
  readonly refreshGate?: RefreshGate | undefined
  readonly binding?: CredentialBinding | undefined
}

/** Converts a validated token pair into the T3 credential shape. */
export function credentialFromTokenPair(pair: CliTokenPair, now: number): HostedOAuthCredential {
  return HostedOAuthCredentialSchema.parse({
    accessToken: pair.accessToken,
    expiresAt: new Date(now + pair.expiresIn * 1_000).toISOString(),
    ...(pair.refreshToken === undefined ? {} : { refreshToken: pair.refreshToken }),
    scopes: pair.scope.split(' ').filter((scope) => scope.length > 0),
    tokenType: 'Bearer',
  })
}

function sameCredential(a: HostedOAuthCredential, b: HostedOAuthCredential): boolean {
  return (
    a.accessToken === b.accessToken &&
    a.refreshToken === b.refreshToken &&
    a.expiresAt === b.expiresAt &&
    a.tokenType === b.tokenType &&
    a.scopes.length === b.scopes.length &&
    a.scopes.every((scope, index) => scope === b.scopes[index])
  )
}

function sameIdentity(a: HostedOAuthCredentialKey, b: HostedOAuthCredentialKey): boolean {
  return a.kind === b.kind && a.provider === b.provider && a.accountId === b.accountId
}

/** OAuth scopes are an unordered set; duplicate entries are never coherent. */
function sameScopes(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const expected = new Set(a)
  if (expected.size !== a.length || new Set(b).size !== b.length) return false
  return b.every((scope) => expected.has(scope))
}

function cancelledError(): OcboxError {
  return new OcboxError({
    code: 'OPERATION_CANCELLED',
    message: 'The wait for authentication state was cancelled',
    requestId: newRequestId(),
  })
}

function isCancelled(error: unknown): boolean {
  return error instanceof OcboxError && error.code === 'OPERATION_CANCELLED'
}

/**
 * Coordinates security-sensitive access to bearer material. It enforces
 * origin/client/identity/scope binding, serializes concurrent refreshes
 * (in-process, and across processes through the injected state gate), and
 * clears local material on reuse/revocation so callers see a typed login error
 * — but never deletes material that a concurrent actor already replaced.
 */
export class HostedTokenManager {
  readonly #options: HostedTokenManagerOptions
  #inflight: { readonly promise: Promise<HostedOAuthCredential>; readonly forced: boolean } | null =
    null

  constructor(options: HostedTokenManagerOptions) {
    this.#options = options
  }

  read(): Promise<HostedOAuthCredential | null> {
    return this.#options.store.get(this.#options.key)
  }

  async clear(signal?: AbortSignal): Promise<void> {
    await this.#clearIf(() => true, signal)
  }

  /** Null unless the manager was built with a pinned issuance binding. */
  get boundIssuer(): string | undefined {
    return this.#options.binding?.expectedIssuer
  }

  /**
   * Deletes the stored credential only when it is still exactly the snapshot
   * the caller acted on. Returns false when a concurrent actor rotated or
   * replaced it — the caller must not destroy newer material. The comparison
   * and deletion run as one critical section under the cross-process state
   * gate, so no other process can replace the credential in between.
   */
  clearIfToken(token: string, signal?: AbortSignal): Promise<boolean> {
    return this.#clearIf((current) => current.accessToken === token, signal)
  }

  /**
   * Deletes the stored credential only when it still matches the full snapshot
   * used by a failed rotation, preserving anything a concurrent process wrote
   * in the meantime. The comparison and deletion run as one critical section
   * under the cross-process state gate.
   */
  clearIfCredential(snapshot: HostedOAuthCredential, signal?: AbortSignal): Promise<boolean> {
    return this.#clearIf((current) => sameCredential(current, snapshot), signal)
  }

  getValidCredential(signal?: AbortSignal): Promise<HostedOAuthCredential> {
    // Even a fresh read must share the auth-state gate with login/logout and
    // refresh. Otherwise metadata can describe one generation while the
    // credential store concurrently exposes another.
    return this.refresh({ signal })
  }

  /**
   * Proves the stored credential, then runs `read` before the auth-state gate
   * is released, so both see the same login. One gate instead of two.
   */
  async withValidCredential<Result>(
    read: () => Promise<Result>,
    signal?: AbortSignal,
  ): Promise<Result> {
    let result: { readonly value: Result } | undefined
    await this.#refresh({ signal }, async () => {
      result = { value: await read() }
    })
    if (result === undefined) throw new TypeError('The credential read did not run')
    return result.value
  }

  /**
   * Rotates the stored credential at most once per generation.
   *
   * Proactive callers (no `rejectedAccessToken`) re-read the store inside the
   * gate and adopt a fresher generation another process already rotated to
   * instead of burning the current refresh token a second time. Waiting for
   * the cross-process gate is cancellable through `signal`; a bare
   * `AbortSignal` is accepted for convenience.
   */
  refresh(request: RefreshRequest | AbortSignal = {}): Promise<HostedOAuthCredential> {
    return this.#refresh(request instanceof AbortSignal ? { signal: request } : request)
  }

  #refresh(
    options: RefreshRequest,
    insideGate?: () => Promise<void>,
  ): Promise<HostedOAuthCredential> {
    if (options.signal?.aborted === true) return Promise.reject(cancelledError())
    // A caller with its own read inside the gate neither adopts another
    // caller's result nor lends its own: that read must run, and its failure
    // belongs to this caller alone.
    const forced = options.rejectedAccessToken !== undefined || insideGate !== undefined
    const previous = this.#inflight
    // Only proactive callers may adopt an in-flight rotation's result, and
    // only when it is itself proactive: a forced (401-triggered) caller must
    // re-evaluate the store inside the gate instead of inheriting a decision
    // that may have been "no rotation needed".
    if (previous !== null && !forced && !previous.forced) {
      return this.#waitFor(previous.promise, options.signal).catch((error: unknown) => {
        // A coalesced refresh belongs to its initiating caller. If only that
        // caller cancelled, a still-live waiter must re-evaluate the store
        // rather than inheriting an unrelated cancellation.
        if (isCancelled(error) && options.signal?.aborted !== true) return this.refresh(options)
        throw error
      })
    }
    const operation = (async () => {
      if (previous !== null) {
        // Keep the internal chain intact even when this caller cancels. If the
        // cancelled operation replaced #inflight and abandoned this wait, a
        // later caller could start beside `previous` when no file gate was
        // configured and present the same refresh token twice.
        await previous.promise.catch(() => undefined)
        if (options.signal?.aborted === true) throw cancelledError()
      }
      const gate: RefreshGate = (action) =>
        this.#options.refreshGate === undefined
          ? action()
          : this.#options.refreshGate(action, options.signal)
      return gate(async () => {
        const credential = await this.#performRefresh(options)
        await insideGate?.()
        return credential
      })
    })()
    const registered = operation.finally(() => {
      if (this.#inflight?.promise === registered) this.#inflight = null
    })
    this.#inflight = { promise: registered, forced }
    // Callers await the registered promise so its settlement is always
    // observed even when no later operation chains behind it.
    return this.#waitFor(registered, options.signal)
  }

  async #loadBinding(signal?: AbortSignal): Promise<AuthMetadata | null> {
    const binding = this.#options.binding
    if (binding === undefined) return null
    const metadata = await binding.metadataRepository.load(signal)
    if (metadata === null) return null
    if (metadata.issuer !== binding.expectedIssuer) {
      // Error messages cannot carry URLs/hosts (redaction-controlled), so the
      // two addresses are not echoed back; the user fixes it by rerunning with
      // the matching --api-url or logging in against this address.
      throw new AuthBindingError(
        undefined,
        'The configured API address is not the address this login was issued for; ' +
          'pass the matching --api-url, or run `ocbox auth login` again against the ' +
          'configured address',
      )
    }
    if (
      !sameIdentity(metadata.identity, this.#options.key) ||
      metadata.clientId !== binding.expectedClientId
    ) {
      throw new AuthBindingError(
        undefined,
        'The stored credential was minted for a different client or account; ' +
          'run `ocbox auth logout` then `ocbox auth login`',
      )
    }
    for (const scope of this.#options.requiredScopes ?? []) {
      if (!metadata.scopes.includes(scope)) {
        throw new AuthBindingError(
          undefined,
          'The stored login metadata does not attest the required scopes; ' +
            'run `ocbox auth logout` then `ocbox auth login`',
        )
      }
    }
    return metadata
  }

  #assertCredentialBinding(credential: HostedOAuthCredential, metadata: AuthMetadata | null): void {
    for (const scope of this.#options.requiredScopes ?? []) {
      if (!credential.scopes.includes(scope)) throw new AuthBindingError()
    }
    if (this.#options.binding !== undefined && metadata === null) {
      throw new AuthBindingError(
        undefined,
        'No login metadata attests this credential; run `ocbox auth login`',
      )
    }
    if (metadata !== null && !sameScopes(metadata.scopes, credential.scopes)) {
      throw new AuthBindingError(
        undefined,
        'The stored credential scopes do not match the login metadata; ' +
          'run `ocbox auth logout` then `ocbox auth login`',
      )
    }
  }

  #isExpiring(credential: HostedOAuthCredential): boolean {
    if (credential.expiresAt === null) return false
    const expiry = Date.parse(credential.expiresAt)
    if (Number.isNaN(expiry)) return true
    return expiry - this.#options.clock.now() <= this.#options.expirySkewMilliseconds
  }

  /**
   * Compare-and-delete executed as a single critical section. Callers inside
   * the gate action use this directly (the lock is already held); everyone
   * else goes through #clearIf, which acquires the gate.
   */
  async #compareAndDelete(matches: (current: HostedOAuthCredential) => boolean): Promise<boolean> {
    const current = await this.#options.store.get(this.#options.key)
    if (current === null) return true
    if (!matches(current)) return false
    await this.#options.store.delete(this.#options.key)
    return true
  }

  /**
   * Gate-coordinated compare-and-delete. The in-process operation chain is
   * awaited first so the section can never race this manager's own rotation,
   * then the cross-process gate makes the get/delete pair atomic against
   * every other gate-respecting process.
   */
  async #clearIf(
    matches: (current: HostedOAuthCredential) => boolean,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const previous = this.#inflight
    if (previous !== null) {
      await this.#waitFor(
        previous.promise.catch(() => undefined),
        signal,
      )
    }
    const gate = this.#options.refreshGate
    if (gate === undefined) return this.#compareAndDelete(matches)
    return gate(() => this.#compareAndDelete(matches), signal)
  }

  async #performRefresh(options: RefreshRequest): Promise<HostedOAuthCredential> {
    const metadata = await this.#loadBinding(options.signal)
    // Re-read inside the gate so a concurrent coordinator can never be handed
    // a snapshot another process has already rotated.
    const current = await this.#options.store.get(this.#options.key)
    if (current === null) throw new LoginRequiredError()
    this.#assertCredentialBinding(current, metadata)
    if (options.rejectedAccessToken === undefined) {
      // Snapshot-aware proactive path: a concurrent process may have already
      // rotated to a fresh generation while this caller waited for the gate.
      if (!this.#isExpiring(current)) {
        return current
      }
    } else if (current.accessToken !== options.rejectedAccessToken) {
      // The 401 was for a token this store no longer holds; adopt the newer
      // generation instead of burning its refresh family.
      return current
    }
    if (current.refreshToken === undefined) {
      // Only clear what was observed; a concurrent writer must never lose its
      // material to this decision.
      await this.#compareAndDelete((stored) => sameCredential(stored, current))
      throw new LoginRequiredError()
    }
    let pair: CliTokenPair
    try {
      pair = await this.#options.refresh({
        refreshToken: current.refreshToken,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
    } catch (error) {
      if (isLoginRequired(error)) {
        // Reuse/revocation killed the family the snapshot belongs to. Only
        // clear when the stored material is still this snapshot; a concurrent
        // actor that replaced it may have valid material of its own. This runs
        // inside the gate, so the comparison is directly atomic.
        await this.#compareAndDelete((stored) => sameCredential(stored, current))
        throw new LoginRequiredError()
      }
      throw error
    }
    // If another process already rotated the family away from the presented
    // refresh token, keep its material instead of overwriting it with a stale
    // response.
    const latest = await this.#options.store.get(this.#options.key)
    if (latest !== null && latest.refreshToken !== current.refreshToken) {
      this.#assertCredentialBinding(latest, metadata)
      return latest
    }
    const rotated = credentialFromTokenPair(pair, this.#options.clock.now())
    // RFC 6749 §6: a refresh response that carries no new refresh token leaves the
    // presented one in force, so it is carried forward. This server issues `offline_access`
    // refresh tokens on every rotation; the carry-forward only covers an omitted field.
    const next =
      rotated.refreshToken === undefined && current.refreshToken !== undefined
        ? HostedOAuthCredentialSchema.parse({ ...rotated, refreshToken: current.refreshToken })
        : rotated
    // Commit before the scope check: the family has already rotated, so the
    // new refresh token must be preserved even when the grant is unusable.
    await this.#options.store.set(this.#options.key, next)
    this.#assertCredentialBinding(next, metadata)
    await this.#options.onRefreshed?.(next)
    return next
  }

  /**
   * Lets each caller cancel its own wait without cancelling a coalesced
   * refresh that another caller still depends on. Operations started for this
   * caller also receive the same signal at the gate and network boundaries.
   */
  #waitFor<Result>(promise: Promise<Result>, signal?: AbortSignal): Promise<Result> {
    if (signal === undefined) return promise
    if (signal.aborted) return Promise.reject(cancelledError())
    return new Promise<Result>((resolve, reject) => {
      const onAbort = (): void => {
        signal.removeEventListener('abort', onAbort)
        reject(cancelledError())
      }
      signal.addEventListener('abort', onAbort, { once: true })
      void promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
  }
}
