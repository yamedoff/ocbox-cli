# CLI authentication and credential lifecycle

## What it does

AuthSessionService implements browser authorization-code login with S256 PKCE. CliOAuthClient exchanges and rotates credentials; HostedTokenManager coordinates credential generations. AuthenticatedHttpClient attaches bearer material only to the configured API origin and deployment subpath. `GET /v1/me` answers `{actor: {userId, …}}`; `actor.userId` is the subject. `auth status` is local by default and makes no network call; with `--verify` it asks `/v1/me` and uses the actor's `expiresAt` for expiry when the server sends one, falling back to the local `expires_in` derivation. Local Session state is keyed by the subject.

## Inside

Login generates a verifier and state, binds 127.0.0.1 on an OS-selected port at /callback, opens or prints the browser URL, accepts one matching callback and exchanges the code. The listener rejects unexpected host/path/method, duplicated protocol parameters and replayed/wrong state. It closes on every completion path.

createSessionGate uses auth.state.lock across processes. Login holds it for the state commit, not while waiting for the browser. Refresh re-reads the credential inside the gate: a waiter adopts a newer generation instead of reusing the superseded refresh token. A failed metadata commit restores the prior credential/metadata pair. A briefly contended lock gets a second bounded acquisition attempt; when it still cannot be acquired, the caller gets a retryable `OPERATION_CONFLICT` whose next step says to wait and rerun the command.

## Data it keeps

CredentialStore holds token pairs. auth.json holds the credential reference, issuer, client, scopes and expiry, never the token pair. Once read, the `/v1/me` subject is also cached there so later commands can select the account directory without another network call; a new login writes metadata without a subject, so a different account cannot inherit the previous one. The default runtime supplies an unavailable OS-adapter port and selects ProtectedFileCredentialStore; the interface supports a real OS adapter if one is wired. An available adapter failure never silently downgrades to a file.

## States

Signed out → browser authorization pending → validated credential generation → rotated generation or signed out. Status checks both stores without a network call; with `--verify` it also asks `/v1/me` for the live expiry and keeps the stored facts when that call is unavailable. Logout revokes the refresh token and the access token as two best-effort calls and still clears local material if either call fails; local cleanup failure remains an error.

## Limits and config

Source defaults: client ocb_cli; requested scopes source:read/product:read/product:edit/product:run/offline_access (the last is not required of a credential); callback /callback on loopback. Token, refresh and revoke are RFC 6749 form posts to `/v1/auth/oauth2/{token,revoke}`; the token answer is snake_case and `refresh_token` is optional. Login deadline 5 minutes, HTTP deadline 30 seconds, proactive refresh skew 30 seconds. OAuth response reads are bounded at 64 KiB. HTTP redirects are disabled; cleartext transport is limited to loopback.

## When it fails

Only replay-safe requests may refresh and retry once after 401. A rejected second generation is compare-deleted without erasing another process's newer login. Refresh revocation/reuse becomes AUTH_REQUIRED. Binding mismatch fails before credential use. State-lock contention/cancellation and rollback failure produce explicit conflict, cancellation or INVALID_STATE errors.

Status also treats the access-token expiry as detail, not as the signed-in decision. When the access token has expired and a refresh token is stored, `auth status` performs the same rotation as other commands inside the state gate, persists the new generation, and reports `loggedIn: true`. It reports `loggedIn: false` only when no credential exists or the refresh is rejected; a rejected refresh carries a reason code. A transient refresh failure keeps the session reported as signed in because it does not prove revocation.

## Code evidence

Browser login/commit/status/logout: `src/auth/service.ts:127–415`. Origin binding and replay: `src/auth/authenticated-client.ts:85–119,184–288`. Credential generations: `src/auth/token-manager.ts:223–371`. Authenticated response bounds: `src/auth/hosted-client.ts:106–284`; default credential wiring: `src/auth/runtime.ts:142–153`. Identity read and status expiry: `src/auth/identity.ts:8–41`, `src/commands/auth/status.ts:11–31`, `src/auth/metadata.ts:10–20`.

Verified against ocbox-cli @ d949442bca48a5e84b7f0a26c51a1f83b07bd202

Sign-in errors map closed public server reasons to static text and retain the server reference. The five-minute loopback deadline reports when the browser never returned. Local status errors distinguish missing metadata, unreadable state and mismatched identity/generation; the fix is logout then login using the same state directory. Logout returns revocationReason, including missing/unreadable state and invalid endpoint cases. The auth command boundary stores the last 100 failure references (at most seven days) in auth-failures.json through the atomic store; it stores no error text or sign-in material. Look up a local reference in that file; server references belong to the public API support flow.

Verified against ocbox-cli @ cd231a4 plus auth failure reporting changes.

A sign-in started from another site has a distinct public reason and asks the user to return to the authorization page.

Verified against ocbox-cli @ 59510fc plus the public reason addition.

With `--verify`, status reads the token's live expiry from `/v1/me` when the actor names one; the default is local. Lifecycle state is selected by the cached subject. A new login clears the cached subject so a second account starts in its own directory.

Verified against ocbox-cli @ b604910 plus the identity and subject-scoping change.

`auth status` refreshes an expired access token before deciding `loggedIn`, keeps the access-token expiry as `accessTokenExpiresAt`, and names the reason code when the refresh is rejected.

Verified against ocbox-cli @ 872e6f2 plus the status-refresh change.

The auth-state lock gets a brief second acquisition attempt; a lock that stays held returns retryable `OPERATION_CONFLICT` with a next step to wait and rerun.

Verified against ocbox-cli @ 3f83349 plus the K5-4 lock retry.

A configured API address that differs from the address a stored login was issued for is refused with a message that names the mismatch and offers the matching `--api-url` or a fresh `ocbox auth login`; neither address is echoed. A credential minted for a different client or account keeps its own message.

Verified against ocbox-cli @ 00aed4b plus the K5-P1 address-mismatch message.

`auth status` is local by default: it reads `auth.json` and the protected credential and makes no network call. That is safe because status itself grants no server access, and every real API call is still checked by the hosted service. `--verify` opts into the `GET /v1/me` request and the live actor expiry. The plain local cases are also answered by the fast entry (`src/cli/fast-auth-status.ts`), which prints the same line and envelope without loading oclif; anything it will not interpret runs the command.

Verified against ocbox-cli @ 8d78bb8 plus the S12 1C local-status change.
