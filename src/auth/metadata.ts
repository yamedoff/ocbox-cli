import { z } from 'zod'
import { HostedOAuthCredentialKeySchema } from '../credentials/store.js'
import { UtcTimestampSchema } from '../domain/timestamps.js'
import { AtomicJsonStore, type AtomicJsonStoreOptions } from '../lifecycle/atomic-json-store.js'
import { findSensitiveMaterial } from '../security/redaction.js'

/**
 * Non-secret hosted-auth metadata. It may retain only the credential
 * reference plus expiry/scope facts; never a token, code, or verifier.
 * The OAuth audience is no longer part of the protocol (the server never reads
 * it and tokens are scoped, not audienced), so it is not stored.
 */
export const AuthMetadataSchema = z.strictObject({
  schemaVersion: z.literal(1),
  issuer: z.string().min(1).max(512),
  clientId: z.string().min(1).max(128),
  /** The token's `/v1/me` subject; absent until the first identity read. */
  subject: z.string().min(1).max(128).optional(),
  scopes: z.array(z.string().min(1).max(256)).max(256).readonly(),
  expiresAt: UtcTimestampSchema.nullable(),
  identity: HostedOAuthCredentialKeySchema,
  updatedAt: UtcTimestampSchema,
})

export type AuthMetadata = z.infer<typeof AuthMetadataSchema>

/** Injectable metadata boundary so login/status/logout orchestration stays testable. */
export interface AuthMetadataRepository {
  load(signal?: AbortSignal): Promise<AuthMetadata | null>
  save(metadata: AuthMetadata, signal?: AbortSignal): Promise<void>
  clear(signal?: AbortSignal): Promise<void>
}

export class UnsafeAuthMetadataError extends Error {
  constructor() {
    super('Auth metadata contains material that cannot be persisted')
    this.name = 'UnsafeAuthMetadataError'
  }
}

function assertSafe(metadata: AuthMetadata): AuthMetadata {
  if (!isPersistableAuthMetadata(metadata)) throw new UnsafeAuthMetadataError()
  return metadata
}

/**
 * True when the metadata passes the guards `save` applies. Login uses it to
 * decide whether an optional `/v1/me` subject may be kept: a subject the
 * guards refuse (for example a path-shaped server user id) must never fail the
 * login, so the login commits without it and the account resolver reads
 * `/v1/me` again later, exactly as it did before the subject was cached.
 */
export function isPersistableAuthMetadata(metadata: AuthMetadata): boolean {
  return findSensitiveMaterial(metadata).length === 0
}

/** Atomic, lock-protected store for the machine-level hosted-auth metadata. */
export class AuthMetadataStore implements AuthMetadataRepository {
  readonly #store: AtomicJsonStore<AuthMetadata>

  constructor(path: string, options: AtomicJsonStoreOptions = {}) {
    this.#store = new AtomicJsonStore(path, AuthMetadataSchema, options)
  }

  async load(signal?: AbortSignal): Promise<AuthMetadata | null> {
    const metadata = await this.#store.load(signal)
    return metadata === null ? null : assertSafe(metadata)
  }

  /** `load` for a caller that already holds the auth-state gate. */
  async loadInsideGate(signal?: AbortSignal): Promise<AuthMetadata | null> {
    const metadata = await this.#store.loadUnderOuterLock(signal)
    return metadata === null ? null : assertSafe(metadata)
  }

  async save(metadata: AuthMetadata, signal?: AbortSignal): Promise<void> {
    const parsed = assertSafe(AuthMetadataSchema.parse(metadata))
    await this.#store.update(
      () => parsed,
      () => parsed,
      signal,
    )
  }

  /** Locked, verified removal through the shared atomic-store contract. */
  async clear(signal?: AbortSignal): Promise<void> {
    await this.#store.delete(signal)
  }
}
