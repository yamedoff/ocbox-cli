import { z } from 'zod'
import type { OcboxApiClient } from '../api/client/client.js'
import { OcboxError } from '../errors/index.js'
import { createMetadataClient } from '../metadata/client.js'
import { newRequestId } from './errors.js'
import type { AuthCommandFlags } from './runtime.js'

/**
 * The public `GET /v1/me` shape: `{actor: {userId, email, role, via, clientId,
 * scopes, expiresAt?}}`. `expiresAt` is an ISO-8601 instant (the server writes
 * `new Date(exp * 1000).toISOString()`) and is present only for a bearer call;
 * a browser session has no bearer to expire. The body carries no token or
 * secret.
 */
export const ServerActorSchema = z.object({
  userId: z.string().min(1).max(128),
  /** Required and 1–254 characters by the server's `Actor` contract. */
  email: z.string().min(1).max(254).optional(),
  role: z.string().min(1).max(64).optional(),
  via: z.enum(['session', 'bearer']).optional(),
  /** Present for a bearer call; a browser session omits it. */
  clientId: z.string().min(1).max(128).optional(),
  /** Required by the server's `Actor` contract: `all` for a browser session. */
  scopes: z.union([z.literal('all'), z.array(z.string().min(1).max(128)).max(256)]),
  /** ISO-8601; present only for a bearer call. */
  expiresAt: z.iso.datetime({ offset: true }).optional(),
})
export const ServerMeSchema = z.object({ actor: ServerActorSchema })
export type ServerMe = z.infer<typeof ServerMeSchema>

export interface AuthIdentity {
  /** The authorization server's stable account id (`actor.userId`). */
  readonly subject: string
  /** The token's scopes; empty for a browser session, which holds `all`. */
  readonly scopes: readonly string[]
  /** The live access-token expiry, when the server names one. */
  readonly expiresAt: string | null
}

/**
 * The identity endpoint answered something this CLI does not understand. It is
 * a distinct type so `auth status --verify` can name the refusal instead of
 * silently printing a stored expiry that may be wrong.
 */
export class UnreadableIdentityError extends OcboxError {
  constructor() {
    super({
      code: 'PROVIDER_AUTH',
      message:
        'The hosted service answered the identity check with an unreadable body (expected {actor} with an optional ISO-8601 expiresAt)',
      requestId: newRequestId(),
    })
    this.name = 'UnreadableIdentityError'
  }
}

/** Maps the server's `{actor}` body onto the CLI's identity view. */
export function identityFromMe(body: unknown): AuthIdentity {
  const parsed = ServerMeSchema.safeParse(body)
  if (!parsed.success) throw new UnreadableIdentityError()
  const { actor } = parsed.data
  const expiresAt = actor.expiresAt === undefined ? null : new Date(actor.expiresAt)
  if (expiresAt !== null && Number.isNaN(expiresAt.getTime())) throw new UnreadableIdentityError()
  return {
    expiresAt: expiresAt === null ? null : expiresAt.toISOString(),
    scopes: actor.scopes === 'all' ? [] : actor.scopes,
    subject: actor.userId,
  }
}

/** Reads the identity of the presented bearer token through the bound client. */
export async function readAuthIdentity(
  api: OcboxApiClient,
  signal?: AbortSignal,
): Promise<AuthIdentity> {
  const result = await api.getMe(signal)
  const body = api.assertSuccess('getMe', result, [200]).body
  return identityFromMe(body)
}

/** Builds the bound client for the configured hosted API and reads `/v1/me`. */
export function readHostedIdentity(
  flags: AuthCommandFlags,
  environment: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<AuthIdentity> {
  return readAuthIdentity(createMetadataClient(flags, environment), signal)
}
