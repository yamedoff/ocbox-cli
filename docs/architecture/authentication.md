# CLI authentication and credential lifecycle

## What it does

AuthSessionService implements a browser authorization-code login with S256 PKCE. CliOAuthClient exchanges and rotates credentials against the configured authorization endpoints; HostedTokenManager coordinates credential generations across processes; AuthenticatedHttpClient attaches bearer material only to the configured API origin and deployment subpath. `GET /v1/me` answers `{actor: {userId, …}}`, and `actor.userId` is the subject used to scope local lifecycle state. With `--verify`, `auth status` asks `/v1/me` and prefers the actor's expiry when the response parses; otherwise it keeps the stored expiry.

## Inside

- **Login and session service** (`src/auth/service.ts`): PKCE login, the cross-process commit/rollback, status and logout.
- **Loopback listener** (`src/auth/loopback.ts`): the single-use `127.0.0.1` callback with host, method, state and parameter checks.
- **Protocol endpoints** (`src/auth/config.ts`, `src/auth/runtime.ts`, `src/auth/oauth-client.ts`): issuer normalization, endpoint derivation and the OAuth token/revoke posts.
- **Credentials and generations** (`src/auth/token-manager.ts`, `src/credentials/`): protected storage, binding checks and rotation under the gate.
- **Authenticated transport** (`src/auth/authenticated-client.ts`, `src/auth/hosted-client.ts`): origin/subpath binding, the single 401 replay, timeout and response bounds.
- **Identity and local status** (`src/auth/identity.ts`, `src/cli/fast-auth-status.ts`): `/v1/me`, subject scoping and the fast local `auth status`. The handwritten `getMe` requests `/v1/me`; the pinned generated client still names the retired `/v1/auth/me`, so identity reads use the handwritten route.

Login generates a code verifier and state, binds `127.0.0.1` on an OS-chosen port at `/callback`, opens (or prints) the browser authorization page, and accepts exactly one matching callback before exchanging the code. The listener rejects a wrong method, path or Host header (DNS rebinding), duplicated security parameters, an ambiguous `code`+`error` callback and a wrong state; it answers the browser with a small HTML page and closes on every completion path, including the five-minute login deadline.

The authorization page defaults to `/v1/auth/oauth2/authorize` under the configured API base; `--authorize-url`/`OCBOX_AUTHORIZE_URL` may name a separate browser origin because only public parameters travel there. The token and revocation endpoints are `POST /v1/auth/oauth2/token` and `/v1/auth/oauth2/revoke` (RFC 6749 form posts) and must stay inside the configured API base; both are validated as absolute, uncredentialed, query-free https URLs (cleartext only on loopback), never followed through a redirect, and their response bodies are read with a 64 KiB ceiling.

`createSessionGate` holds `auth.state.lock` across processes. Login holds it for the state commit, not while waiting for the browser: the token pair and the non-secret metadata are written together, and a failed metadata commit restores the previous generation of both. Refresh re-reads the credential inside the gate, so a waiter adopts a newer generation instead of reusing a superseded refresh token; a 401-triggered refresh only happens for a request that is safe to replay (an idempotent method or any method carrying a valid idempotency key), and the retried request clears local material only when no concurrent actor has rotated it. A briefly contended lock gets a second bounded acquisition attempt and then a retryable `OPERATION_CONFLICT` whose next step says to wait and rerun.

## Data it keeps

The credential store holds the token pair (access token, optional refresh token, scope list, expiry). `auth.json` holds the credential reference, issuer, client id, scopes and expiry, never the token pair. Once read, the `/v1/me` subject is cached there so later commands can pick the account directory without another network call; a new login writes metadata without a subject so a second account cannot inherit the previous one. The default runtime wires an unavailable OS-adapter port and selects the protected-file store; an available adapter failure never silently downgrades to a file.

## States

Signed out → browser authorization pending → validated credential generation → rotated generation or signed out. Status checks both stores without a network call, except that an expired access token with a stored refresh token is rotated and committed first (one token request). With `--verify` it also asks `/v1/me` for the live expiry and keeps the stored facts when that call is unavailable or its body does not parse. Logout revokes the refresh token and the access token as two best-effort calls and still clears local material if either fails; a local cleanup failure remains an error. A plain local login, or no login at all, is answered by the fast entry without loading oclif; every other state (including `--verify`, an expired token or an unrecognised flag) runs the real command.

## Limits and config

Defaults: client `ocb_cli`; requested scopes `source:read`, `product:read`, `product:edit`, `product:run` and `offline_access` (the last is not required of a stored credential); callback `/callback` on `127.0.0.1`. Login deadline 5 minutes, HTTP deadline 30 s, proactive refresh skew 30 s, OAuth response read ceiling 64 KiB, bounded credential strings in the store schema. HTTP redirects are disabled and cleartext transport is limited to loopback hosts.

## When it fails

Only replay-safe requests may refresh and retry once after 401. A rejected second generation is compare-deleted without erasing another process's newer login. Refresh reuse or revocation becomes `AUTH_REQUIRED`. A binding mismatch (issuer, client or account) fails before any credential use, and a configured API address that differs from the stored login names the mismatch without echoing either address. Lock contention or cancellation and rollback failure produce explicit conflict, cancellation or `INVALID_STATE` errors.

Status treats the access-token expiry as detail, not as the signed-in decision: when the access token has expired and a refresh token is stored, `auth status` performs the same rotation as other commands inside the state gate, persists the new generation and reports `loggedIn: true`. It reports `loggedIn: false` only when no credential exists or the refresh is rejected, and a rejected refresh carries a reason code. A transient refresh failure keeps the session reported as signed in because it does not prove revocation.

Sign-in errors map closed public server reasons to static text and retain a well-formed server reference. The five-minute loopback deadline reports when the browser never returned. The auth command boundary records the last 100 failures (at most seven days) in `auth-failures.json` through the atomic store, keyed by local request id and reason code; it stores no error text or sign-in material.

## Code evidence

Browser login/commit/status/logout: `src/auth/service.ts:163–505`. Loopback listener: `src/auth/loopback.ts:99–311`. Endpoint derivation and validation: `src/auth/config.ts:73–259`, `src/auth/runtime.ts:86–119`. Protocol client: `src/auth/oauth-client.ts:281–420`. Credential generations and origin binding: `src/auth/token-manager.ts:322–413`, `src/auth/authenticated-client.ts:230–330`. Local status fast path: `src/cli/fast-auth-status.ts:303–392` (`localAuthStatus` and `runFastAuthStatus`). Failure journal: `src/auth/diagnostics.ts:18–54`.

Verified against yamedoff/ocbox-cli @ c7f63865632e4dfb651d6dd5125b5bb5d33b6806
