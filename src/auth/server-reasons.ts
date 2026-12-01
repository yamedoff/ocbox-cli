/**
 * Closed public sign-in reasons, as the API Worker's auth refusal catalogue
 * emits them (`workers/api/src/auth/errors.ts` and `workers/api/src/auth/oauth.ts`
 * in the product repo). The server's own message and next step are never
 * displayed; each reason maps to fixed CLI text. Unknown codes fall through to
 * the generic status-based mapping in the OAuth client.
 */
export const SERVER_AUTH_REASONS = {
  auth_grant_invalid: {
    message: 'The sign-in code or refresh token is no longer valid.',
    nextStep: 'Run `ocbox auth login` again.',
  },
  auth_token_invalid: {
    message: 'The sign-in token expired or was revoked.',
    nextStep: 'Run `ocbox auth login` again.',
  },
  auth_scope_missing: {
    message: 'The CLI asked for access this app is not offered.',
    nextStep: 'Run `ocbox update`, then sign in again.',
  },
  auth_client_unknown: {
    message: 'This CLI is not registered with the service.',
    nextStep: 'Run `ocbox update`, then sign in again.',
  },
  auth_request_invalid: {
    message: 'The sign-in request was missing a field or had a wrong one.',
    nextStep: 'Run `ocbox auth login` again.',
  },
  auth_redirect_not_allowed: {
    message: 'The CLI return address is not registered for this app.',
    nextStep: 'Run `ocbox update`, then sign in again.',
  },
  auth_consent_denied: {
    message: 'The account did not allow the CLI to use it.',
    nextStep: 'Start the sign-in again from the CLI if you change your mind.',
  },
  auth_session_required: {
    message: 'The sign-in step needs a signed-in browser session.',
    nextStep: 'Run `ocbox auth login` again and sign in in the same browser.',
  },
  auth_account_suspended: {
    message: 'This account is suspended.',
    nextStep: 'Contact support if you think this is a mistake.',
  },
  auth_unavailable: {
    message: 'Sign-in is not answering right now.',
    nextStep: 'Try again in a minute.',
  },
  auth_rate_limited: {
    message: 'Too many sign-in attempts were made.',
    nextStep: 'Wait a minute, then run `ocbox auth login` again.',
  },
  auth_unexpected: {
    message: 'The sign-in step could not be completed.',
    nextStep: 'Try again. If it keeps happening, contact support.',
  },
  // The product request-bytes cause that shares the sign-in wording.
  api_quota_request_bytes: {
    message: 'The sign-in request body exceeds its accepted size.',
    nextStep: 'Run `ocbox auth login` again.',
  },
} as const

export function serverAuthReason(value: unknown) {
  if (typeof value !== 'string' || !Object.hasOwn(SERVER_AUTH_REASONS, value)) return null
  return { reasonCode: value, ...SERVER_AUTH_REASONS[value as keyof typeof SERVER_AUTH_REASONS] }
}
