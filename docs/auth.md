# CLI authentication

`ocbox auth` implements the public-client lane of OpenCloudBox identity. It uses
an OAuth 2.1 authorization-code flow with S256 PKCE, a loopback redirect, and
rotated bearer/refresh material stored only through the T3 credential port.
There is no static API-token launch path and no client secret.

## CLI usage

```sh
ocbox auth login --api-url https://api.example --authorize-url https://hosted/authorize [--no-browser]
ocbox auth status [--verify]
ocbox auth logout
```

`--api-url` (or `OCBOX_API_URL`) is the hosted API base URL. All protocol
endpoints are derived from it: the value is normalized (a trailing `/v1` is
removed first, exactly like the generated client) and the protocol endpoints are
served under `/v1/auth/oauth2/...` (see the endpoint table below). Cleartext
`http` is only accepted for literal loopback hosts (`127.0.0.1`, `localhost`,
`[::1]`), so codes, PKCE verifiers, and token pairs never cross a non-loopback
network hop in cleartext. Programmatic token and revocation endpoint overrides
must stay under the configured API base: those endpoints receive codes,
verifiers, refresh tokens, and revoke tokens. The browser authorization URL
(`--authorize-url`) may use a separate origin, because only public parameters
(client id, redirect URI, state, PKCE challenge) travel to the browser page. The
registered public client is `ocb_cli`; it requests `source:read`, `product:read`,
`product:edit`, `product:run` and `offline_access` (the last is what makes the
server issue a refresh token). The authorized redirect is exactly
`http://127.0.0.1:{randomPort}/callback`.

### Endpoints and fields

| Step | Request | Fields |
|---|---|---|
| Authorize (browser) | `GET /v1/auth/oauth2/authorize` | `response_type=code`, `client_id=ocb_cli`, `redirect_uri`, `scope`, `state`, `code_challenge`, `code_challenge_method=S256` |
| Token | `POST /v1/auth/oauth2/token` (form) | `grant_type=authorization_code`, `client_id`, `code`, `redirect_uri`, `code_verifier` |
| Refresh | `POST /v1/auth/oauth2/token` (form) | `grant_type=refresh_token`, `client_id`, `refresh_token` |
| Revoke | `POST /v1/auth/oauth2/revoke` (form) | `client_id`, `token` |
| Identity | `GET /v1/me` (bearer) | — |

The token answer is RFC 6749 snake_case:
`{access_token, token_type, expires_in, scope, refresh_token?}`. Unknown fields
are ignored and `refresh_token` is optional, so a server addition cannot break
an installed CLI. Access tokens live 15 minutes (`expires_in` 900); refresh
tokens rotate and presenting a used one ends the whole login. The identity
answer is `{actor: {userId, email, role, via, clientId, scopes, expiresAt?}}`;
`actor.userId` is the subject local state is keyed by, and `expiresAt` (Unix
seconds) is optional until the server publishes it. Auth errors carry a
top-level RFC 6749 `error` string plus `reasonCode`, `message`, `nextStep` and
`requestId`; the CLI maps every known `reasonCode` to fixed text and never
shows the server's own wording.

**Browser page (S12-5).** The authorization endpoint serves the browser page
itself: a request without a browser session is sent on to the product's sign-in
page and resumes at the authorization endpoint, and consent is shown the first
time and remembered afterwards. `login` therefore defaults `--authorize-url`
(or `OCBOX_AUTHORIZE_URL`) to that endpoint under the configured deployment
base, preserving subpaths exactly like the generated client
(`{base}/v1/auth/oauth2/authorize`); an explicit override may still name a
separate browser origin and is validated to be an absolute, uncredentialed,
query/fragment-free http(s) (https off-loopback) endpoint. The CLI appends the
OAuth query `response_type`, `client_id`, `redirect_uri`, `scope`, `state`,
`code_challenge`, `code_challenge_method=S256`. A denial comes back as
`error=access_denied&state=…` with no reason code and is reported as the
consent refusal.

`login` prints/opens the authorization URL and waits for the loopback callback.
After the token exchange it makes one `GET /v1/me` call with the new token
(through the same authenticated transport, deadline and response-size ceiling
as every other call, and never through the credential store) to record
`actor.userId` in the metadata. That read is best effort: a timeout or any
other failure leaves the metadata without a subject and does not fail the
login. Ctrl+C during the read cancels the login, and nothing is saved. A subject the
metadata guards would refuse (for example a path-shaped user id) is dropped,
so the login still commits. In both those cases the login succeeded but the
account is unconfirmed: the human output prints one line on stderr saying the
next command needs the network (structured output stays one clean envelope).
`--no-browser` forces the manual-open path, which prints the same safe
authorization URL and keeps the listener active. `status` reports only
logged-in/expiry/scope facts; when the access token has expired it
attempts the stored refresh token before deciding `loggedIn`, and reports
`accessTokenExpiresAt` plus a reason code if the refresh is rejected. `status`
is local by default: it reads the stored metadata and credential and makes no
network call, which is safe because it grants no server access — every real
API call is still checked by the hosted service. Pass `--verify` to ask
`GET /v1/me` whether the stored token is still accepted; it then uses the
server's `actor.expiresAt` for `expires` when present (otherwise the expiry
derived locally from `expires_in`). A signed-out `status` exits 1 and prints
`Not logged in` (or the expiry/reason detail) followed by a `Next:` line naming
`ocbox auth login`, the same next step the other unauthenticated commands print;
the `--json`/`--jsonl` envelope keeps the facts and gains no field. `logout` revokes the refresh token
and then the access token as two best-effort calls and always clears local material; the refresh
token's revocation is authoritative (it ends the family and deletes the linked access tokens), so
a follow-up access-token refusal for an already-deleted token still reports `revoked`. All three support
`--json`/`--jsonl` and never emit secret values.

## Flow and listener

1. Generate a 43-character verifier, its S256 challenge, and an opaque `state`
   from the OS CSPRNG.
2. Bind an HTTP listener to `127.0.0.1` on an OS-selected port with the exact
   `/callback` path. Only `GET /callback` on the exact `127.0.0.1:{port}` Host is
   accepted; wrong method/path/host, missing/wrong/replayed state, malformed
   codes, and provider `error` responses are refused and never resolve a code.
   A callback carrying both `code` and `error` is refused as mutually
   ambiguous, and duplicated occurrences of security-relevant callback
   parameters (`code`, `state`, `error`, `iss`, `client_id`,
   `code_challenge`, `error_description`, `error_uri`) are refused, because a
   duplicated value would leave which copy governs undefined. The `state`
   comparison is timing-safe. Exactly one short-lived callback is accepted;
   the listener times out and releases the port on completion, cancellation,
   Ctrl+C, or failure.
3. Open the authorization URL with a platform process invocation that passes the
   URL as one argv item and never invokes a shell (`rundll32` on Windows, `open`
   on macOS, `xdg-open` on Linux). If opening fails, the authorization URL is
   printed for manual use while the loopback listener stays active.
4. Exchange the code with the original verifier, redirect URI, and client as an
   RFC 6749 form post, validating the response shape before persisting.

There is deliberately no out-of-band or pasted-code fallback.

## Token lifecycle

Access material is attached only as `Authorization: Bearer`, only to the
mandatory configured API base. A foreign origin or same-origin sibling outside
a configured deployment subpath is refused before the credential is read.
Requests use manual redirect mode, applied by the auth layer so credentials are
never replayed across a 3xx. The configured base is validated like the issuer.
An idempotency key is validated against the pinned contract constraint (1-128
characters from `[A-Za-z0-9._:-]`) before it can reach the wire or justify a
retry. On a 401, rotation and the single retry occur only for replay-safe calls
(idempotent methods or a call with a contract-valid idempotency key).
Concurrent readers serialize through the state-directory lock; a waiter adopts
a fresher generation another process already rotated instead of presenting the
same refresh token. A 401-triggered rotation remains forced only while the
store holds the rejected access token. Lock waits are cancellable. A terminal
second 401 compare-deletes only the generation it used, under that same lock.
Refresh reuse or revocation clears matching local material and returns
`AUTH_REQUIRED`. OAuth protocol response reads are bounded at 64 KiB on success
and error paths; generated hosted-client response reads default to a 16 MiB
ceiling. Both reads cover streaming bodies and never echo the body. Caller
cancellation is `OPERATION_CANCELLED`; a transport deadline is
`PROVIDER_TIMEOUT`. Issuer, client, credential identity, and the exact
permission-scope set must match the machine-level metadata before the credential
is used, otherwise the client fails with `AUTH_FORBIDDEN`. `offline_access` is
requested but not required: a credential stays usable without it, it only
controls whether a refresh token exists.

## Concurrency

Authenticated credential reads, refresh rotation, login commits, status
reconciliation, and logout all use one bounded cross-process state lock in the selected state
directory (`auth.state.lock`). This prevents a fresh read from crossing a
login/logout commit and prevents two processes from presenting one rotating
refresh token. A brief contention gets a second bounded acquisition attempt;
if the lock is still held, the command fails with retryable
`OPERATION_CONFLICT` and a next step to wait and rerun. Cancellation while
waiting is `OPERATION_CANCELLED`. The state lock is always outermost and each
store keeps its own internal lock, so lock acquisition has one order. Login
holds the state lock only for its state commit, not while the user is in the
browser.

Local cleanup failures on logout, and a failed metadata clear on status,
surface a typed `INVALID_STATE` failure rather than a false success. If login's
rollback itself fails after a failed metadata commit, callers receive a typed
`INVALID_STATE` error because the credential and metadata generations may no
longer agree; running `ocbox auth logout` clears both stores regardless. The
metadata store reports a cleared file only after its absence has been
confirmed; transient sharing violations are retried with backoff instead of
being silently treated as success.

## Storage boundary

Bearer/refresh material lives only in the T3 `CredentialStore` (OS adapter when
available, otherwise the user-only protected file). The machine-level auth
metadata file holds only the non-secret credential reference plus issuer,
client, scope, and expiry; it never contains tokens, codes, or verifiers. Project state is not extended with secret material.

## Hosted contract

The public client/types are generated deterministically from the reviewable
public OpenAPI artifact pinned in [`openapi/PROVENANCE.json`](../openapi/PROVENANCE.json).
That artifact is the hosted product's own sanitised export of its contract
(`openapi/public/openapi.yaml` there), which drops server-only operations and
neutralises vendor and deployment names before it is vendored here; the
provenance file records the product commit it came from. `pnpm run api:check`
verifies the SHA-256 checksum, regenerates the client to detect drift, and
compares the committed `openapi/SURFACE.json` snapshot against the artifact so
an added, removed or renamed operation is visible in review; it runs in CI and
in `pnpm run test`. `pnpm run api:surface` rewrites the snapshot, and
`pnpm run api:drift --canonical <path>` (or `OCB_CANONICAL_OPENAPI`) requires
the vendored artifact to be byte-identical to a checkout of the product's
canonical `openapi/public/openapi.yaml`. Byte equality is the gate because the
surface names operations and schemas but cannot see a changed enum value, a new
required field or a narrowed type inside a schema that keeps its name; the
surface diff is printed only as the diagnostic that names what moved. The
check is zero-secret and zero-network, so it runs the same on a laptop and a
runner; the cross-repository comparison against the private product repository
belongs on the product side.

## Hosted provider composition (T14)

The hosted data plane consumes one composed surface so login, token use, and
the generated client can never disagree:

- **One API base.** `protocolEndpointsFromIssuer` and the generated
  `createClient` normalize the base identically (a trailing `/v1` is stripped
  once, then `/v1/...` is appended per call). `createHostedApiClient` passes
  the protocol issuer through untouched, keeping the generated client's
  normalization the single URL model.
- **One state directory.** `resolveAuthStateDirectory` (explicit directory,
  then `--state-dir`/`OCBOX_STATE_DIR`, then the platform default) locates the
  `auth.json` metadata and the `auth.state.lock` for both login and
  `createHostedTokenManager`. Bearer material itself stays in the T3 platform
  credential directory, never in the state directory.
- **One credential identity.** The single CLI identity is the `hosted-oauth`
  key (`ocbox`/`default`); the machine-level metadata stores that reference
  plus issuer, client, scopes, and expiry — never tokens, codes, or verifiers.
  A stored credential minted by another issuer or for another client is refused
  before use.
- **One transport.** `createAuthenticatedTransport` adapts
  `AuthenticatedHttpClient` to the generated client's `ApiTransport` port:
  bearer-only `Authorization`, origin _and_ base-subpath binding, manual
  redirects, bounded response bodies and timeouts, and the single serialized
  refresh-and-retry for replayable requests (idempotent methods or calls
  carrying an `Idempotency-Key`). Per-operation keys flow through from the generated
  client; `AbortSignal`s propagate; `ApiResult` request IDs and replay flags
  surface per call. HTTP/auth error-to-catalogue mapping stays with the hosted
  provider layer.
- **One output contract.** Auth commands emit facts only
  (logged-in/expiry/scopes) through the shared JSON/JSONL/human envelopes;
  secret values never reach stdout, stderr, diagnostics, fixtures, or project
  state.

## Request deadline

One hosted API request waits for its response headers for up to 10 s
(`DEFAULT_API_TIMEOUT_MILLISECONDS` in `src/auth/config.ts`); a response body
read has its own 30 s total budget from the headers onward. The server's
documented waits are shorter than the request deadline: `createSession`
answers within an 8 second provisioning budget (`openapi/openapi.yaml:378`) and
`createExecution` with `wait: true` answers within its 8000 ms completion
window (`openapi/openapi.yaml:4086`). There is no environment variable or CLI
flag that raises the 10 s header deadline: the value is a compile-time constant,
and every production caller (`src/api/client/client.ts:130`,
`src/auth/hosted-client.ts:280`, `src/auth/hosted-client.ts:366`,
`src/auth/runtime.ts:339`) falls back to it without an override, so a caller
that needs a longer wait must change the code and rebuild.

The login's one `GET /v1/me` read is a hosted API data call, so it takes the
same 10 s deadline and the same 30 s body budget
(`src/auth/hosted-client.ts:366`). The longer 30 s OAuth budget
(`DEFAULT_HTTP_TIMEOUT_MILLISECONDS`) covers the protocol exchanges only: token
exchange, refresh and revoke.

## Integration gate

The non-production host integration (a real browser completing login against a
real hosted server) remains explicitly blocked here. Automated coverage uses
mocked browser/HTTP/listener/clock/entropy/credential boundaries plus a
Windows/Linux CLI subprocess smoke with a local mock server and no real browser,
network, or account.

## Lock contention

The state lock retries a briefly held lock once. If it stays held, the command
returns retryable `OPERATION_CONFLICT` with a next step to wait a moment and
rerun, instead of an unclassified failure.

Verified against ocbox-cli @ 3f83349 plus the K5-4 lock retry.
