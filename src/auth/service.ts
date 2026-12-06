import type {
  CredentialStore,
  HostedOAuthCredential,
  HostedOAuthCredentialKey,
} from '../credentials/store.js'
import { OcboxError } from '../errors/index.js'
import type { ClockPort } from './clock.js'
import {
  type AuthEndpoints,
  buildAuthorizationUrl,
  DEFAULT_CLIENT_ID,
  type HostedProtocolEndpoints,
  normalizeIssuer,
  protocolEndpointsFromIssuer,
} from './config.js'
import type { EntropyPort } from './entropy.js'
import { isLoginRequired, newRequestId } from './errors.js'
import type { LoopbackListener, LoopbackListenerFactory } from './loopback.js'
import {
  type AuthMetadata,
  type AuthMetadataRepository,
  AuthMetadataSchema,
  isPersistableAuthMetadata,
} from './metadata.js'
import type { CliOAuthClientPort } from './oauth-client.js'
import { codeChallengeS256, generateCodeVerifier, generateState } from './pkce.js'
import type { BrowserOpenerPort } from './ports.js'
import type { SessionGate } from './session-gate.js'
import { credentialFromTokenPair } from './token-manager.js'

export interface AuthStatusView {
  readonly loggedIn: boolean
  readonly issuer: string | null
  readonly scopes: readonly string[]
  readonly expiresAt: string | null
  /** The access token's own expiry; it never decides `loggedIn` by itself. */
  readonly accessTokenExpiresAt: string | null
  readonly expired: boolean
  /** Present when a stored session cannot be used and the user must sign in again. */
  readonly reasonCode?: string
}

export interface AuthLoginView extends AuthStatusView {
  readonly browserOpened: boolean
  /**
   * The login committed without the account subject (the identity read failed
   * or the metadata guards refused it). The next hosted command must then read
   * `/v1/me` itself, which needs the network.
   */
  readonly accountUnconfirmed: boolean
}

/**
 * The one-line notice `ocbox auth login` prints on stderr when it committed
 * without a subject. Human guidance only: structured modes keep stderr for
 * error envelopes. The login still succeeded; the next hosted command reads
 * the identity over the network, and an offline one fails closed.
 */
export function unconfirmedAccountNotice(view: AuthLoginView): string | null {
  return view.accountUnconfirmed
    ? 'The login worked, but the account could not be confirmed, so the next command needs the network.'
    : null
}

export interface AuthLogoutView {
  readonly loggedOut: true
  readonly revocationAttempted: boolean
  readonly revoked: boolean
  readonly revocationReason: RevocationReason
}

export type RevocationReason =
  | 'revoked'
  | 'no_local_credential'
  | 'metadata_missing'
  | 'metadata_unreadable'
  | 'credential_unreadable'
  | 'identity_mismatch'
  | 'endpoint_invalid'
  | 'remote_failed'

export interface AuthLoginOptions {
  readonly signal?: AbortSignal | undefined
  readonly openBrowser?: boolean | undefined
  readonly onAuthorizationUrl?: ((url: string, opened: boolean) => void) | undefined
}

export interface AuthSessionServiceOptions {
  /** Null for status/logout, which derive the issuer from stored metadata. */
  readonly endpoints: AuthEndpoints | null
  readonly credentialStore: CredentialStore
  readonly credentialKey: HostedOAuthCredentialKey
  readonly metadataStore: AuthMetadataRepository
  readonly oauth: (endpoints: HostedProtocolEndpoints) => CliOAuthClientPort
  readonly entropy: EntropyPort
  readonly clock: ClockPort
  readonly browser: BrowserOpenerPort
  readonly listenerFactory: LoopbackListenerFactory
  readonly loginTimeoutMilliseconds: number
  /** Serializes session lifecycle snapshot-and-commit sections across processes. */
  readonly sessionGate?: SessionGate | undefined
  /**
   * Reads the new token's `/v1/me` subject so later commands can pick the
   * account directory without a network call. Best effort: the read carries
   * the login's own cancellation signal and its own deadline, a failure leaves
   * the metadata without a subject, as before, and never fails or delays the
   * login beyond that deadline.
   */
  readonly readIdentity?:
    | ((accessToken: string, signal?: AbortSignal | undefined) => Promise<string | null>)
    | undefined
}

function statusFrom(
  metadata: { issuer: string; scopes: readonly string[] } | null,
  credential: { scopes: readonly string[]; expiresAt: string | null } | null,
  now: number,
  options: { loggedIn?: boolean; reasonCode?: string } = {},
): AuthStatusView {
  if (metadata === null || credential === null) {
    return {
      expired: false,
      expiresAt: null,
      accessTokenExpiresAt: null,
      issuer: null,
      loggedIn: false,
      scopes: [],
      ...(options.reasonCode === undefined ? {} : { reasonCode: options.reasonCode }),
    }
  }
  const expiry = credential.expiresAt === null ? null : Date.parse(credential.expiresAt)
  const expired = expiry !== null && (Number.isNaN(expiry) || expiry <= now)
  return {
    expired,
    expiresAt: credential.expiresAt,
    accessTokenExpiresAt: credential.expiresAt,
    issuer: metadata.issuer,
    loggedIn: options.loggedIn ?? !expired,
    scopes: credential.scopes,
    ...(options.reasonCode === undefined ? {} : { reasonCode: options.reasonCode }),
  }
}

function reasonCodeOf(error: unknown): string | undefined {
  if (!(error instanceof OcboxError)) return undefined
  // biome-ignore lint/complexity/useLiteralKeys: Record index signature access
  const value = error.details?.['reasonCode']
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,127}$/.test(value) ? value : undefined
}

function isRejectedRefresh(error: unknown): boolean {
  return (
    isLoginRequired(error) ||
    (error instanceof OcboxError &&
      (error.code === 'AUTH_EXPIRED' || error.code === 'AUTH_FORBIDDEN'))
  )
}

function staleStateError(message: string, reasonCode: string): OcboxError {
  return new OcboxError({
    code: 'INVALID_STATE',
    details: {
      reasonCode,
      nextStep: 'Run `ocbox auth logout` then `ocbox auth login` using the same state directory.',
    },
    message,
    requestId: newRequestId(),
  })
}

function sameIdentity(a: HostedOAuthCredentialKey, b: HostedOAuthCredentialKey): boolean {
  return a.kind === b.kind && a.provider === b.provider && a.accountId === b.accountId
}

function sameScopes(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const expected = new Set(a)
  if (expected.size !== a.length || new Set(b).size !== b.length) return false
  return b.every((scope) => expected.has(scope))
}

/** Orchestrates the public-client login, status, and logout lifecycle. */
export class AuthSessionService {
  readonly #options: AuthSessionServiceOptions

  constructor(options: AuthSessionServiceOptions) {
    this.#options = options
  }

  /** Runs `action` under the injected cross-process session gate when present. */
  #gated<Result>(action: () => Promise<Result>, signal?: AbortSignal | undefined): Promise<Result> {
    const gate = this.#options.sessionGate
    return gate === undefined ? action() : gate(action, signal)
  }

  async login(options: AuthLoginOptions = {}): Promise<AuthLoginView> {
    const endpoints = this.#options.endpoints
    if (endpoints === null) throw new TypeError('Login requires resolved auth endpoints')
    const codeVerifier = generateCodeVerifier(this.#options.entropy)
    const codeChallenge = codeChallengeS256(codeVerifier)
    const state = generateState(this.#options.entropy)
    const listener: LoopbackListener = await this.#options.listenerFactory({
      expectedState: state,
      timeoutMilliseconds: this.#options.loginTimeoutMilliseconds,
    })
    // Everything after the listener bind is inside try/finally: a failure at
    // any later step (including reading prior state) must close the listener
    // and release the ephemeral port.
    try {
      const authorizationUrl = buildAuthorizationUrl(endpoints, {
        codeChallenge,
        redirectUri: listener.redirectUri,
        state,
      })
      const opened =
        options.openBrowser === false
          ? false
          : await this.#options.browser.open(authorizationUrl).catch(() => false)
      options.onAuthorizationUrl?.(authorizationUrl, opened)
      const callback = await listener.waitForCallback(options.signal)
      const pair = await this.#options.oauth(endpoints).exchangeAuthorizationCode({
        code: callback.code,
        codeVerifier,
        redirectUri: listener.redirectUri,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      const now = this.#options.clock.now()
      const credential = credentialFromTokenPair(pair, now)
      // The token exchange carries no subject, so it takes one `/v1/me` read
      // with the fresh token before the commit. Without it the first hosted
      // command after login would have to learn the account over the network,
      // and an offline first command would be unable to name it at all. The
      // read gets the login's cancellation signal, and any failure (a timeout,
      // a cancel, a refusal) leaves the subject out instead of failing or
      // delaying the login. Ctrl+C therefore still cancels the login here.
      const subject =
        (await this.#options
          .readIdentity?.(credential.accessToken, options.signal)
          .catch(() => null)) ?? null
      // A cancel that arrived during the read is not a failed subject: Ctrl+C
      // stops the login here, before anything is committed.
      if (options.signal?.aborted === true) {
        throw new OcboxError({
          code: 'OPERATION_CANCELLED',
          message: 'The login was cancelled',
          requestId: newRequestId(),
        })
      }
      // Prior state is snapshotted under the session gate immediately before
      // the commit so a failed metadata commit restores exactly what was on
      // disk for this generation instead of leaving a half-written pair.
      const withoutSubject = {
        clientId: endpoints.clientId,
        expiresAt: credential.expiresAt,
        identity: this.#options.credentialKey,
        issuer: endpoints.issuer,
        schemaVersion: 1 as const,
        scopes: credential.scopes,
        updatedAt: new Date(now).toISOString(),
      }
      const candidate = AuthMetadataSchema.parse({
        ...withoutSubject,
        ...(subject === null ? {} : { subject }),
      })
      // The subject is optional bookkeeping: if the metadata guards would
      // refuse it (a path-shaped server user id, for example), the login must
      // still commit. Dropping the subject leaves exactly the metadata earlier
      // versions wrote; the account resolver reads `/v1/me` later as before.
      const metadata =
        candidate.subject !== undefined && !isPersistableAuthMetadata(candidate)
          ? AuthMetadataSchema.parse(withoutSubject)
          : candidate
      await this.#gated(() => this.#commit(credential, metadata, options.signal), options.signal)
      const status = statusFrom(metadata, credential, now)
      return {
        ...status,
        accountUnconfirmed: metadata.subject === undefined,
        browserOpened: opened,
      }
    } finally {
      await listener.close().catch(() => undefined)
    }
  }

  /**
   * Snapshots prior state, commits the new credential/metadata pair, and rolls
   * both stores back on a failed metadata commit. The gate is held across the
   * snapshot/commit/rollback so a concurrent CLI process cannot interleave a
   * login, logout, or refresh with this critical section. If restoration
   * itself fails, a typed invalid-state error replaces the original commit
   * error so callers are never told rollback succeeded while credential and
   * metadata generations may disagree.
   */
  async #commit(
    credential: HostedOAuthCredential,
    metadata: AuthMetadata,
    signal?: AbortSignal,
  ): Promise<void> {
    const previousCredential = await this.#options.credentialStore.get(this.#options.credentialKey)
    const previousMetadata = await this.#options.metadataStore.load(signal)
    await this.#options.credentialStore.set(this.#options.credentialKey, credential)
    try {
      await this.#options.metadataStore.save(metadata, signal)
    } catch (error) {
      const restored = await this.#restore(previousCredential, previousMetadata)
      if (!restored) {
        throw staleStateError(
          'Login could not commit or restore local authentication state; ' +
            'run `ocbox auth logout` and inspect the state directory',
          'cli_auth_commit_restore_failed',
        )
      }
      throw error
    }
  }

  /** Restores both halves and reports whether the pre-login state is exact. */
  async #restore(
    previousCredential: HostedOAuthCredential | null,
    previousMetadata: AuthMetadata | null,
  ): Promise<boolean> {
    let restored = true
    try {
      if (previousCredential === null) {
        await this.#options.credentialStore.delete(this.#options.credentialKey)
      } else {
        await this.#options.credentialStore.set(this.#options.credentialKey, previousCredential)
      }
    } catch {
      restored = false
    }
    try {
      if (previousMetadata === null) await this.#options.metadataStore.clear()
      else await this.#options.metadataStore.save(previousMetadata)
    } catch {
      restored = false
    }
    return restored
  }

  async status(): Promise<AuthStatusView> {
    return this.#gated(async () => {
      let metadata: AuthMetadata | null
      let credential: HostedOAuthCredential | null
      try {
        metadata = await this.#options.metadataStore.load()
        credential = await this.#options.credentialStore.get(this.#options.credentialKey)
      } catch {
        throw staleStateError(
          'Stored authentication state could not be validated; run `ocbox auth logout`',
          'cli_auth_state_unreadable',
        )
      }
      if (metadata === null) {
        if (credential !== null) {
          throw staleStateError(
            'The secret store has a login but the selected state directory has no login metadata. This can follow an interrupted login or moving local state. Run `ocbox auth logout` then `ocbox auth login` using the same state directory.',
            'cli_auth_metadata_missing',
          )
        }
        return statusFrom(null, null, this.#options.clock.now())
      }
      if (!sameIdentity(metadata.identity, this.#options.credentialKey)) {
        throw staleStateError(
          'Stored login metadata points to an unexpected credential identity; ' +
            'run `ocbox auth logout`',
          'cli_auth_identity_mismatch',
        )
      }
      if (credential === null) {
        // Stale metadata for a missing credential is cleared under the gate; a
        // failed clear surfaces as a typed failure instead of a false
        // logged-out claim while stale state remains on disk.
        try {
          await this.#options.metadataStore.clear()
        } catch {
          throw staleStateError(
            'Stored authentication metadata is stale and could not be cleared; ' +
              'run `ocbox auth logout` again and inspect the state directory',
            'cli_auth_stale_metadata_cleanup_failed',
          )
        }
        return statusFrom(null, null, this.#options.clock.now())
      }
      const expectedClientId = this.#options.endpoints?.clientId ?? DEFAULT_CLIENT_ID
      let canonicalIssuer: string
      try {
        canonicalIssuer = normalizeIssuer(metadata.issuer)
      } catch {
        throw staleStateError(
          'Stored login metadata contains an invalid hosted API URL; run `ocbox auth logout`',
          'cli_auth_issuer_invalid',
        )
      }
      if (
        canonicalIssuer !== metadata.issuer ||
        metadata.clientId !== expectedClientId ||
        !sameScopes(metadata.scopes, credential.scopes)
      ) {
        throw staleStateError(
          'Stored login metadata does not match the credential generation; ' +
            'run `ocbox auth logout` then `ocbox auth login`',
          'cli_auth_generation_mismatch',
        )
      }
      const now = this.#options.clock.now()
      const expiry = credential.expiresAt === null ? null : Date.parse(credential.expiresAt)
      const expired = expiry !== null && (Number.isNaN(expiry) || expiry <= now)
      if (!expired) return statusFrom(metadata, credential, now)
      if (credential.refreshToken === undefined) {
        return statusFrom(metadata, credential, now, {
          loggedIn: false,
          reasonCode: 'cli_auth_refresh_missing',
        })
      }
      // The access token has expired but the refresh token can still mint a
      // new one. Run the same rotation other commands use instead of telling
      // the user to sign in again.
      let pair: Awaited<ReturnType<CliOAuthClientPort['refresh']>>
      try {
        const endpoints = protocolEndpointsFromIssuer(metadata.issuer, {
          clientId: metadata.clientId,
          scopes: metadata.scopes,
        })
        pair = await this.#options.oauth(endpoints).refresh({
          refreshToken: credential.refreshToken,
        })
      } catch (error) {
        if (isRejectedRefresh(error)) {
          return statusFrom(metadata, credential, now, {
            loggedIn: false,
            reasonCode: reasonCodeOf(error) ?? 'cli_auth_refresh_rejected',
          })
        }
        // A transient failure does not prove the session was revoked.
        return statusFrom(metadata, credential, now, { loggedIn: true })
      }
      const next = credentialFromTokenPair(pair, now)
      const nextMetadata = AuthMetadataSchema.parse({
        ...metadata,
        expiresAt: next.expiresAt,
        scopes: next.scopes,
        updatedAt: new Date(now).toISOString(),
      })
      await this.#commit(next, nextMetadata)
      return statusFrom(nextMetadata, next, now)
    })
  }

  async logout(options: { signal?: AbortSignal | undefined } = {}): Promise<AuthLogoutView> {
    return this.#gated(async () => {
      // Once the state gate is acquired, local cleanup is unconditional. The
      // caller signal still cancels the remote revoke, but cannot interrupt
      // deletion halfway and leave a credential/metadata split.
      let metadata: AuthMetadata | null = null
      let credential: HostedOAuthCredential | null = null
      let metadataUnreadable = false
      let credentialUnreadable = false
      try {
        metadata = await this.#options.metadataStore.load()
      } catch {
        metadataUnreadable = true
        // A malformed/unreadable metadata record cannot identify a safe remote
        // endpoint, but it must not prevent local credential deletion.
      }
      // Always target the configured CLI slot. Untrusted/stale metadata must
      // never redirect local deletion to a different credential identity.
      try {
        credential = await this.#options.credentialStore.get(this.#options.credentialKey)
      } catch {
        credentialUnreadable = true
        // Cleanup below still attempts the store's delete operation directly.
      }
      let revocationAttempted = false
      let revoked = false
      let revocationReason: RevocationReason = metadataUnreadable
        ? 'metadata_unreadable'
        : credentialUnreadable
          ? 'credential_unreadable'
          : credential === null
            ? 'no_local_credential'
            : metadata === null
              ? 'metadata_missing'
              : 'identity_mismatch'
      if (
        credential !== null &&
        metadata !== null &&
        sameIdentity(metadata.identity, this.#options.credentialKey)
      ) {
        let client: CliOAuthClientPort | null = null
        try {
          client = this.#options.oauth(this.#logoutEndpoints(metadata))
          revocationAttempted = true
        } catch {
          revocationReason = 'endpoint_invalid'
        }
        if (client !== null) {
          // Revoke both halves as two best-effort calls. The refresh token ends the whole
          // login on the server: revoking it revokes its family, and the family revocation
          // deletes the access tokens linked to it. The access token is then revoked as a
          // best-effort extra, so it stops working even when no refresh token was ever
          // issued. A failure of one call does not skip the other, and neither blocks the
          // local cleanup below.
          //
          // The refresh token's revocation is the authoritative one. When it succeeds the
          // login is dead server-side, and the access-token call's failure must not be
          // reported as a remote failure: the family revocation has usually already deleted
          // that token, so the server answers `invalid_request` for a token that is gone
          // precisely because the logout worked. Only when no refresh token was stored does
          // the access token's own revocation decide. A failed refresh revocation still
          // reports `remote_failed` even if the access token was revoked, because the
          // refresh token may remain live and mint new access tokens.
          const refreshToken = credential.refreshToken
          const accessToken = credential.accessToken
          const hasRefreshToken = typeof refreshToken === 'string' && refreshToken.length > 0
          let refreshRevoked = false
          let accessRevoked = false
          if (hasRefreshToken) {
            try {
              await client.revoke({
                token: refreshToken,
                ...(options.signal === undefined ? {} : { signal: options.signal }),
              })
              refreshRevoked = true
            } catch {
              // A failed refresh revocation leaves the family possibly live; the access
              // token is still attempted below, and the reason stays truthful.
            }
          }
          if (accessToken.length > 0) {
            try {
              await client.revoke({
                token: accessToken,
                ...(options.signal === undefined ? {} : { signal: options.signal }),
              })
              accessRevoked = true
            } catch {
              // Expected after a successful family revocation: the access token was
              // deleted with its refresh row. It only decides the outcome when no
              // refresh token was stored.
            }
          }
          revoked = hasRefreshToken ? refreshRevoked : accessRevoked
          revocationReason = revoked ? 'revoked' : 'remote_failed'
        }
      }
      // Both deletions target exactly the generation that was read above; the
      // gate prevents a concurrent login/logout/refresh from interleaving a
      // different generation between the read and the delete. Every cleanup
      // step is attempted even after an earlier failure; a failed step is
      // reported truthfully instead of claiming the material was cleared.
      let cleanupError: unknown = null
      try {
        await this.#options.credentialStore.delete(this.#options.credentialKey)
      } catch (error) {
        cleanupError ??= error
      }
      try {
        await this.#options.metadataStore.clear()
      } catch (error) {
        cleanupError ??= error
      }
      if (cleanupError !== null) {
        throw staleStateError(
          'Local authentication material could not be fully cleared; ' +
            'run `ocbox auth logout` again and inspect the state directory',
          'cli_auth_cleanup_failed',
        )
      }
      return { loggedOut: true, revocationAttempted, revoked, revocationReason }
    }, options.signal)
  }

  /** Resolves a revocation endpoint only when it agrees with stored binding facts. */
  #logoutEndpoints(metadata: AuthMetadata): HostedProtocolEndpoints {
    const configured = this.#options.endpoints
    if (configured !== null) {
      if (configured.issuer !== metadata.issuer || configured.clientId !== metadata.clientId) {
        throw staleStateError(
          'Configured authentication endpoints do not match the stored login',
          'cli_auth_endpoint_mismatch',
        )
      }
      return configured
    }
    if (metadata.clientId !== DEFAULT_CLIENT_ID) {
      throw staleStateError(
        'Stored login metadata names an unexpected OAuth client',
        'cli_auth_client_mismatch',
      )
    }
    return protocolEndpointsFromIssuer(metadata.issuer, {
      clientId: metadata.clientId,
      scopes: metadata.scopes,
    })
  }
}
