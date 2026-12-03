import { randomUUID } from 'node:crypto'
import { type RequestId, RequestIdSchema } from '../domain/ids.js'
import { OcboxError } from '../errors/index.js'

export function newRequestId(): RequestId {
  return RequestIdSchema.parse(randomUUID())
}

/** Typed "the user must run `ocbox auth login` again" failure. */
export class LoginRequiredError extends OcboxError {
  constructor(
    requestId: RequestId = newRequestId(),
    message = 'Authentication is required; run `ocbox auth login`',
  ) {
    super({ code: 'AUTH_REQUIRED', message, requestId })
    this.name = 'LoginRequiredError'
  }
}

/** AUDIENCE/scope binding failure: a credential exists but is not usable here. */
export class AuthBindingError extends OcboxError {
  constructor(
    requestId: RequestId = newRequestId(),
    message = 'The stored credential is not valid for this client or scope',
  ) {
    super({ code: 'AUTH_FORBIDDEN', message, requestId })
    this.name = 'AuthBindingError'
  }
}

export function isLoginRequired(error: unknown): boolean {
  return error instanceof OcboxError && error.code === 'AUTH_REQUIRED'
}

/**
 * The honest wording for a 401 on a presented bearer: the saved login is dead,
 * so a fresh login is needed. The generic "Authentication is required" reads
 * like nobody signed in. The server refuses a bearer only when it is missing,
 * expired, revoked, or belongs to a deleted session, client, or account (the
 * product's `resolveActor`/`bearerActor`), and the authenticated transport has
 * already spent its one refresh-and-retry before a caller sees this.
 */
export const SAVED_LOGIN_REFUSED_MESSAGE =
  'The saved login is no longer valid; run `ocbox auth login` again'
