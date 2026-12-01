import { z } from 'zod'
import type { OcboxApiClient } from '../api/client/client.js'
import { OcboxError } from '../errors/index.js'
import { createMetadataClient } from '../metadata/client.js'
import { newRequestId } from './errors.js'
import type { AuthCommandFlags } from './runtime.js'

/**
 * The public `GET /v1/me` shape: `{actor: {userId, email, role, via, clientId,
 * scopes, expiresAt?}}`. `expiresAt` is optional because it is being added to
 * the server; a caller that needs the live expiry falls back to the stored one.
 * The body carries no token or secret.
 */
export const ServerActorSchema = z.object({
  userId: z.string().min(1).max(128),
  email: z.string().max(320).optional(),
  role: z.string().max(64).optional(),
  via: z.string().max(16).optional(),
  /** Present for a bearer call; a browser session has no OAuth client. */
  clientId: z.string().max(128).nullable().optional(),
  /** `all` for a browser session; an array of scopes for a bearer call. */
  scopes: z.union([z.literal('all'), z.array(z.string().min(1).max(128)).max(256)]).optional(),
  /** Unix seconds; absent until the server's identity route publishes it. */
  expiresAt: z.number().int().nonnegative().optional(),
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

function invalidIdentity(): OcboxError {
  return new OcboxError({
    code: 'PROVIDER_AUTH',
    message: 'The hosted service returned an invalid identity response',
    requestId: newRequestId(),
  })
}

/** Maps the server's `{actor}` body onto the CLI's identity view. */
export function identityFromMe(body: unknown): AuthIdentity {
  const parsed = ServerMeSchema.safeParse(body)
  if (!parsed.success) throw invalidIdentity()
  const { actor } = parsed.data
  const expiresAt = actor.expiresAt === undefined ? null : new Date(actor.expiresAt * 1_000)
  if (expiresAt !== null && Number.isNaN(expiresAt.getTime())) throw invalidIdentity()
  return {
    expiresAt: expiresAt === null ? null : expiresAt.toISOString(),
    scopes: actor.scopes === undefined || actor.scopes === 'all' ? [] : actor.scopes,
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
