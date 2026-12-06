# Private beta acceptance

Status: **draft**. This defines done for private beta. Nothing here has been run or signed off:
every checkbox is unchecked and every evidence field is `<pending>`. This is a checklist, not a
report.

## What beta means

For one version and one commit: release files built from that commit and installed with the real
installers, with the CLI pointed at staging by an explicitly supplied staging API configuration;
real OAuth consent completed in a headless browser against staging; then the installed CLI's
journeys against staging. No person completes authorization, and no planted or static
bearer/refresh token is used anywhere in the required path. A run that seeds a credential store,
reuses a captured token, or replays consent over HTTP is not evidence.

Four proof tracks must pass, plus a separate live paid-plan track: **offline** checks;
**source-build staging** (build from the commit, install with the real installers, drive staging
with real consent); **fresh consent** (real headless-browser consent, full installed journey on
fresh OS); and **published assets** (released GitHub assets, independent SHA-256, exact-tag
install).

**Release channel: GitHub release assets only.** A release publishes `ocbox-<version>.tgz`,
`SHA256SUMS` and `LATEST`. Nothing is published to the npm registry, and no item may assume a
registry install. `npm install -g <release tarball URL>` is an npm-client install of a GitHub
asset, not a registry package.

Not in scope, and not to be added to make a check pass: npm registry publishing, a free-plan
bypass, card or billing automation in the CLI, provider or infrastructure changes.

## Recording results

- Use the same `Version`, `Commit` and `Owner` on every track. Record per item the command or run,
  OS and architecture, Node version, date, exit status, and external OAuth-actions run URL. Before
  publication, also record the publish gate's `cli_sha` and the peeled-tag command that proves it
  names the same commit.
- Treat every captured log as hostile and scrub it before recording: no tokens, authorization
  codes, cookies, mailbox bodies, account emails, raw response bodies, or host machine paths. A
  secret found in captured evidence fails the track even when the check passed.
- A failed item blocks beta. Fix it, then re-run the track from its first item on a fresh machine
  where required; a partial rerun does not check a box.
- Redact the way `scripts/accept-installed.mjs` does: labels and statuses only.

| Track | Owner | Verification | Result |
| --- | --- | --- | --- |
| 1. Offline | `<owner>` | `<pending>` | `pending` |
| 2. Source-build staging | `<owner>` | `<pending>` | `pending` |
| 3. Fresh consent and journey | `<owner>` | `<pending>` | `pending` |
| 4. Published assets | `<owner>` | `<pending>` | `pending` |
| Live. Invited paid plan and card gate | `<owner>` | `<pending>` | `pending` |

Sign-off: `Owner: <name>`, `Version: <version>`, `Commit: <sha>`, `Date: <YYYY-MM-DD>`,
`All tracks: pass`.

## Track 1: offline checks

No hosted account and no hosted API call. Prerequisites: the README toolchain (Node 24.20.0,
Corepack 0.36.0, pnpm 11.24.0) and a clean checkout of `<commit>`. `pnpm install` and the audit
inside `dependencies:check` reach the package registry; nothing else here needs the network.

```sh
pnpm install --frozen-lockfile
pnpm run api:check && pnpm run typecheck && pnpm run lint && pnpm run format:check
pnpm run test && pnpm run build && pnpm run cli:smoke
pnpm run dependencies:check && pnpm run licenses:check
node --test scripts/staging-smoke.test.mjs && node scripts/staging-smoke.mjs --self-test
node --test scripts/accept-installed.test.mjs && node scripts/accept-installed.mjs --self-test
```

- [ ] every command exits 0 — Evidence: `<pending>`
- [ ] `pnpm run test` ran the suites it chains (API contract check, unit tests, image verifier,
      build, CLI suites), not a subset — Evidence: `<pending>`
- [ ] test and self-test runs used local fixtures only: no hosted API, no account, no browser —
      Evidence: `<pending>`

## Track 2: source-build staging gate

The required check is `.github/workflows/release-smoke.yml` changed to this shape: build the
release files from `<commit>` with `pnpm run pack:release`; install them with the repository's
real `install.sh` and `install.ps1` on Ubuntu, macOS and Windows; export the explicitly supplied
staging API base as `OCBOX_API_URL` for every CLI command; complete real hosted OAuth consent in
a headless-browser driver; then run the installed journey against staging with no planted
credential and no person.

- [ ] the run's head SHA equals `<commit>` and the three OS jobs succeed — Evidence: `<run URL>`
- [ ] each job installed the source-built release from `dist/release` and printed the installed
      `--version` line — Evidence: `<log lines>`
- [ ] each job completed real staging consent with no `OCB_STAGING_CLI_TOKEN`, no seeded
      credential and no person, then ran login → init → `auth status --verify` → start → exec →
      ls → destroy → logout; a failure after start still destroyed, and logout still ran —
      Evidence: `<log lines>`
- [ ] logs and artifacts show no secret value after the hostile scrub; the gate reports only
      whether its staging configuration is present, never values — Evidence: `<reviewed log URL>`

The legacy static path does not meet this track. It writes `OCB_STAGING_CLI_TOKEN` into the protected
credential store, checks `auth status --verify` before `init`, then drives sizes → start → exec →
ls → destroy. It does not authorize through a browser, and its shared non-dedicated credential is
not logged out. That static-credential workaround is not evidence, so the boxes stay unchecked
until the gate runs the real-OAuth flow.

## Track 3: fresh consent and installed journey

Run once per fresh Ubuntu, macOS and Windows. Fresh means no prior `ocbox` install (no `~/.ocbox`
or `%LOCALAPPDATA%\ocbox`), no platform state, credential or config directory for the CLI, and no
CLI metadata. Prerequisites: Node.js 22 or newer and npm (the installers refuse without them); npm
registry reachability for the tarball's runtime dependencies; reachability of the staging API base
and its browser sign-in page. The owner supplies the staging API base and the test account out of
band; never record the account address or password.

Export `OCBOX_API_URL=<staging API base>` for every command. That is the CLI's documented API
setting; `--api-url` on a command that supports it is equivalent. If staging serves the browser
sign-in page on another origin, also set `OCBOX_AUTHORIZE_URL` or pass `--authorize-url`; token
and revocation calls stay under the API base. Every command must carry the staging base: omitting
it falls back to the CLI's built-in default, which is not a staging target, and a credential
minted by staging is refused when presented to a different issuer.

Install the same release files as Track 2: build `dist/release` from a checkout of `<commit>` (or
reuse Track 2's files), copy `install.sh` or `install.ps1` from the repository at that commit, and
run the README source-build install with `OCBOX_RELEASE_BASE` pointed at the copied directory.
Record the tarball's SHA-256 on each machine.

Before login:

- [ ] `ocbox auth status` exits 1 and prints `Not logged in`; no bearer or refresh token, no
      `OCB_STAGING_CLI_TOKEN`, no seeded credential and no CLI metadata exists — Evidence: `<pending>`

Journey, in this order, on each OS:

| Step | Command | Pass criteria | Ubuntu | macOS | Windows |
| --- | --- | --- | --- | --- | --- |
| Login | `ocbox auth login --no-browser` | Prints `Open this URL to authorize the CLI:` and keeps the loopback listener active; the headless driver opens the URL, completes hosted sign-in, and approves consent with no human click; the CLI prints `Logged in issuer=… scopes=… expires=… (manual authorization URL printed)`; no token appears in output | `<pending>` | `<pending>` | `<pending>` |
| Init | `mkdir <project> && cd <project> && ocbox init` | Writes `opencloudbox.toml` with a project ID; reports the created or reused project | `<pending>` | `<pending>` | `<pending>` |
| Auth status | `ocbox auth status --verify` | Exits 0 and reports logged in with no secret printed; the invocation attempted the authenticated `GET /v1/me` identity call and that call itself answered 200 — an exit 0 reached through a transport fallback that kept the stored facts is not a pass, see below | `<pending>` | `<pending>` | `<pending>` |
| Start | `ocbox start` | Reports a Session for the project with its provider state, or a pending box it will resume; prints the next step | `<pending>` | `<pending>` | `<pending>` |
| Exec | `ocbox exec --timeout-seconds 60 -- echo <run-marker>` | Streams the marker, exits 0, and reports no infrastructure error | `<pending>` | `<pending>` | `<pending>` |
| Ls | `ocbox ls` | Lists the started Session as active for the project | `<pending>` | `<pending>` | `<pending>` |
| Destroy | `ocbox destroy --yes` | Reports the Session destroyed; `ocbox ls` no longer lists it, and `ocbox ls --all` lists it destroyed | `<pending>` | `<pending>` | `<pending>` |
| Logout | `ocbox auth logout` | Prints the truthful revocation outcome and clears local credential material; a following `ocbox auth status` exits 1 and prints `Not logged in` | `<pending>` | `<pending>` | `<pending>` |

- [ ] any Session left by a failed step was destroyed with `ocbox destroy --yes` before logout —
      Evidence: `<pending>`

**`auth status --verify` proof boundary.** At `<commit>` (`src/commands/auth/status.ts`,
`src/auth/identity.ts`), `--verify` reads the stored facts first and then attempts one authenticated
`GET /v1/me` through the same authenticated transport every hosted command uses. A 401 on the
presented token triggers the transport's single rotate-and-retry; only a 401 repeated after that
retry clears the credential and fails the command. The command exits 1 when the identity call raises
an error it does not treat as a transport fallback — an answered 4xx/refusal status, an unreadable
`{actor}` body, or an unexpected redirect — and it also exits 1 when `status()` reports the session
as signed out, for example after a rejected proactive refresh before the identity call.

What the command cannot show on its own is immediate server acceptance, because `isIdentityCheckUnavailable`
(`src/commands/auth/status.ts`) maps three codes to "keep the stored facts, exit 0": offline
transport (`PROVIDER_UNAVAILABLE`), `PROVIDER_TIMEOUT` and `OPERATION_CANCELLED`. At this commit
`PROVIDER_UNAVAILABLE` is not only a connection failure: a server 5xx (including 503) and a
response body that fails mid-read map to the same code (`src/api/client/errors.ts`,
`src/auth/hosted-client.ts`), so an identity call that was answered with a server error, or whose
body never arrived, also keeps the stored facts and exits 0. Exit 0 alone therefore proves the
stored facts, not that `/v1/me` answered 200: `src/auth/service.ts` can rotate an expired access
token before the identity call, `--verify` sends no marker in its `--json`/`--jsonl` result, and
every fallback above reports the same exit 0 as a 200. A run whose only evidence is exit 0, or the
exit-0 check in `scripts/staging-smoke.mjs`, has not yet shown that the identity call was answered
with success.

The acceptance check must record the identity call's own response, not only the command's exit
status. One way to capture it without a new probe is the CLI's own opt-in request trace: run
`OCBOX_TRACE=1 ocbox auth status --verify` and record the trace line for the identity request. The
trace writes one stderr line per HTTP request (`src/cli/trace.ts`) as
`ocbox-trace phase=http elapsed_ms=… duration_ms=… method=GET path=/v1/me status=<code>`, with
identifiers and query strings redacted; `status=200` on that line is the identity call answering. A
`status=0` line (no response arrived), a non-200 status, or no `/v1/me` line at all does not count,
so the check fails on unavailable, timed-out or cancelled transport instead of accepting the
fallback. Only the `/v1/me` line is the evidence for this row; `/v1/meta` lines from the startup
version gate, `:external` lines and token requests are not.

Where the identity response is not separately recorded (no trace line to cite), it cannot prove
immediate acceptance by itself. Real `init` and the subsequent lifecycle commands then provide the
independent acceptance evidence, because the hosted service only answers them successfully when it
accepts the credential: `ocbox init` performs authenticated `GET /v1/projects` (`src/cli/runtime.ts`)
and, when it creates a new project, an authenticated `POST /v1/projects` (`src/metadata/client.ts`);
`start`, `exec` and `ls` use authenticated session routes (`src/providers/ocbox/provider.ts`, for
example `POST /v1/projects/{projectId}/sessions`, `POST /v1/sessions/{sessionId}/executions` and
`GET /v1/projects/{projectId}/sessions`). A real `init` that reports a created or reused project,
and the later journey steps that succeed, therefore mean the hosted service answered those
authenticated calls with success and did not refuse the credential. Record which evidence path was
used. If neither the identity response nor a successful real `init`/lifecycle response can be
recorded, the row is `<pending>`, never a pass. The live OAuth consent, the installed journey and
the exact-commit/tag requirements are unchanged by this boundary.

`--no-browser` only forces the manual-open path: the URL is printed and the loopback listener
stays active, so a headless driver can complete it. It does not bypass consent. The browser driver
is test tooling supplied for the run; the CLI ships no browser automation. The real browser must
complete the deployment's own sign-in and consent pages; a replay over fetch, a pasted code, or a
supplied token is not evidence.

Logout, as the source behaves at `<commit>` (`src/auth/service.ts`, `src/auth/views.ts`): it
attempts an OAuth revocation of the refresh token and then the access token as two best-effort
calls. The refresh token's revocation is authoritative: revoking it ends the login's family and
deletes the access tokens linked to it, so the follow-up access-token call may answer
`invalid_request` for a token that is gone because the logout worked, and that still reports
`revoked`. Only when no refresh token was stored does the access token's own revocation decide.
It always deletes local credential and metadata, and otherwise states the reason (`remote_failed`,
or a skipped revocation because no local credential or metadata existed). Record that line; do not
claim server-side revocation unless the CLI reported it. A local cleanup failure is a typed error,
not a pass.

## Publish evidence binding

Before a maintainer dispatches `Publish release`, record the external staging Actions run URL. All
three OS jobs in that run must be green for the exact commit that will be published. A legacy run
in this repository cannot certify itself, and another tag carrying the same version cannot take its
place. The run must show the real headless login, installed journey, cleanup and no static bearer
token; the maintainer verifies those facts rather than assuming the public workflow can read the
external run's conclusion.

- [ ] the three OS staging jobs are green for `<commit>` and their run URL is recorded —
      Evidence: `<external run URL>`
- [ ] `git rev-parse --verify "refs/tags/v<version>^{commit}"` equals `<commit>` and the publish
      checkout's HEAD equals it too; the tag is peeled to a commit, not matched by its object SHA —
      Evidence: `<cli_sha and command output>`

Initial publication is manual-only and uses that external run URL plus the exact tag commit. Do not
add a staging-controlled repository dispatch. Publication then starts a separate installed-asset
acceptance check, whose result is not inferred from the green publish step.

## Track 4: published assets and exact-tag install

Starts only after the owner publishes the GitHub release for `v<version>` with `Publish release`.
It is not a pre-release gate: it proves the bytes users actually download. On fresh Ubuntu, macOS
and Windows with no prior install:

- [ ] the release page for tag `v<version>` carries exactly the three uploaded assets
      `ocbox-<version>.tgz`, `SHA256SUMS` and `LATEST` (GitHub's auto-generated source archives
      aside), and `LATEST` contains `<version>` — Evidence: `<release URL>`
- [ ] the tarball and `SHA256SUMS` came from the exact tag URL
      `https://github.com/yamedoff/ocbox-cli/releases/download/v<version>/…`, not from
      `latest/download` — Evidence: `<commands>`
- [ ] an independent SHA-256 of the downloaded tarball, computed on the fresh machine
      (`sha256sum`, `shasum -a 256`, or Windows `certutil -hashfile <tarball> SHA256` /
      `Get-FileHash`), equals the line in `SHA256SUMS`; record the tarball digest and the digest
      of `SHA256SUMS` itself — Evidence: `<digests>`
- [ ] the exact-tag one-line install below installs and prints `opencloudbox/<version>
      <platform>-<arch> node-<node>`; invoking the same `install.sh`/`install.ps1` from a checkout
      at that commit with the same two variables is equivalent — Evidence: `<transcript>`
- [ ] `ocbox --version` and `opencloudbox --version` exit 0 and report exactly `<version>`;
      `ocbox --help` exits 0 — Evidence: `<transcript>`
- [ ] the install targeted the GitHub asset URL; no `npm install -g opencloudbox` registry form
      was used — Evidence: `<commands>`

Exact-tag one-line install, macOS and Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/yamedoff/ocbox-cli/main/install.sh | OCBOX_RELEASE_BASE="https://github.com/yamedoff/ocbox-cli/releases/download/v<version>" OCBOX_VERSION="<version>" sh
```

Exact-tag one-line install, Windows:

```powershell
$env:OCBOX_RELEASE_BASE='https://github.com/yamedoff/ocbox-cli/releases/download/v<version>'; $env:OCBOX_VERSION='<version>'; irm https://raw.githubusercontent.com/yamedoff/ocbox-cli/main/install.ps1 | iex
```

Both installers verify the tarball against `SHA256SUMS` and refuse a mismatch. Under `iex`,
`install.ps1` reports a failure but sets no non-zero process status, so the Windows check is the
printed version, not the exit code alone. The install resolves runtime dependencies from the npm
registry; only the tarball comes from the GitHub asset and only the tarball is covered by
`SHA256SUMS`. This exact-tag shape is the reference for the acceptance check after publication, not
`latest/download`.

## Live track: invited paid plan and card gate

Live product acceptance, recorded separately from the four proof tracks. Owner direction:
invited users link a card and choose a paid plan. The CLI has no free-plan bypass, no trial
switch, no card entry and no plan-override flag; no free-plan bypass is added.

- [ ] an invited account is required to link a card and choose a paid plan in the hosted browser
      flow; record the gate's step and exact user-visible message, and confirm nothing in the CLI
      path skipped it — Evidence: `<pending>`
- [ ] after the paid plan is chosen, `ocbox auth login` then `ocbox start` succeed within the
      plan; `ocbox wallet get` reports plan and billing facts where the deployment serves billing,
      and the documented `CAPABILITY_UNSUPPORTED` / `cli_billing_not_enabled` answer where it
      does not — Evidence: `<pending>`
- [ ] a gate refusal surfaced through the CLI is a typed error with a next step and no secret in
      output; a crash or untyped failure is a CLI defect and blocks beta — Evidence: `<pending>`
- [ ] no CLI command, flag, environment variable or local edit was used to avoid the gate —
      Evidence: `<pending>`

Pass means the gate is visible and no bypass exists; disagreements about it are product findings,
not CLI fixes, and must not be resolved by adding a bypass.

## Why the tracks cannot substitute

Each track omits a property another proves. Track 1 and the locally packed CI install jobs never
leave CI. Track 2 proves the source-built staging gate and its installed journey, not a fresh
machine or a published byte. Track 3 proves real consent and the full journey on fresh machines,
not the published artifact. Track 4 proves the published bytes and checksum after publication.
The live track proves invited paid-plan behavior. None may be dropped or replaced; beta is done
only when every track passes on the same version and commit.
