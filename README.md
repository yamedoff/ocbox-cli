# OpenCloudBox CLI

`ocbox` is the public command-line interface for OpenCloudBox. The current v0.1
surface contains the oclif shell, provider-neutral domain and adapter contracts,
the execution engine/helper boundary, the manifest-based `sync diff|push|pull`
source transport, and OAuth 2.1 PKCE CLI authentication. Hosted lifecycle commands use the issuer-bound login credential.

## Install

`ocbox` installs from the published GitHub release. Installing and running it
needs Node.js 22 or newer: that is the minimum `package.json` `engines.node`
declares, and the oldest runtime CI runs the unit and CLI test suites on.
Development in this repository uses Node.js 24.20.0, which `package.json` pins
in `devEngines`, so `pnpm install --frozen-lockfile` warns on any other one.

### Script install (macOS and Linux)

The primary install path downloads the latest release, verifies its SHA-256,
and installs `ocbox` into `~/.ocbox`:

```sh
curl -fsSL https://raw.githubusercontent.com/yamedoff/ocbox-cli/main/install.sh | sh
```

The script reads `LATEST`, `SHA256SUMS`, and `ocbox-0.1.2.tgz` from
`https://github.com/yamedoff/ocbox-cli/releases/latest/download`, refuses to
install a tarball that does not match `SHA256SUMS`, and prints the
`export PATH=...` line that adds `~/.ocbox/bin` to your shell when it is not
already there. The script is served from the repository, not from the release
assets.

On Windows, run the PowerShell install script from the same repository:

```powershell
irm https://raw.githubusercontent.com/yamedoff/ocbox-cli/main/install.ps1 | iex
```

### npm from the release tarball

If npm should manage the install, point it at the release tarball:

```sh
npm install -g https://github.com/yamedoff/ocbox-cli/releases/download/v0.1.2/ocbox-0.1.2.tgz
```

npm does not check the release checksum, so verify the download first (next
section) when that matters to you.

### Verify the download

Each release publishes `SHA256SUMS` beside the tarball. Download both and check:

```sh
curl -fsSLO https://github.com/yamedoff/ocbox-cli/releases/download/v0.1.2/ocbox-0.1.2.tgz
curl -fsSLO https://github.com/yamedoff/ocbox-cli/releases/download/v0.1.2/SHA256SUMS
sha256sum --check SHA256SUMS
```

On macOS use `shasum -a 256 --check SHA256SUMS` instead. A matching line ends
in `OK`, and `install.sh` performs the same check and refuses to install on a
mismatch. To install the checked file instead of the URL, run
`npm install -g ./ocbox-0.1.2.tgz`.

### Build from source

To run a checkout, or when a release download is impossible, build the release
files and install them with the same scripts a published release uses.

macOS and Linux:

```sh
git clone https://github.com/yamedoff/ocbox-cli.git
cd ocbox-cli
pnpm install --frozen-lockfile
pnpm run pack:release
OCBOX_RELEASE_BASE="$PWD/dist/release" sh install.sh
```

Windows (PowerShell):

```powershell
git clone https://github.com/yamedoff/ocbox-cli.git
cd ocbox-cli
pnpm install --frozen-lockfile
pnpm run pack:release
$env:OCBOX_RELEASE_BASE = "$PWD\dist\release"
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

`pnpm run pack:release` writes `ocbox-0.1.2.tgz`, `SHA256SUMS`, and `LATEST` to
`dist/release`. The install script verifies the release checksum and places
`ocbox` in `~/.ocbox` (`%LOCALAPPDATA%\ocbox` on Windows), adding the bin folder
to PATH (printing the line to add on macOS and Linux when it is not already
there).

### Package state

The package is `opencloudbox@0.1.2`. It is not published to npm, so there is no
registry install path: the tarball URL above is a GitHub release asset, not an
npm registry package. `package.json` is configured for a public release
(`publishConfig.access` is `public`, with provenance) and carries no `private`
field.

The `opencloudbox` command is also available as an alias for `ocbox`.

## Update

`ocbox update` replaces an installed `ocbox` with the latest release from the
same source the install script uses: a GitHub release (`latest/download`), a
mirror's `LATEST`, or a local `OCBOX_RELEASE_BASE` directory. It downloads the
tarball and `SHA256SUMS`, verifies the SHA-256 before npm reads the tarball,
installs into a temporary prefix beside the real one, checks that copy's
version and that it runs, then swaps the package directory by rename with a
backup. An older release is never installed over a newer one unless
`OCBOX_VERSION` pins it explicitly.

```sh
ocbox update --check   # report the latest release without installing it
ocbox update           # download, verify, and install the latest release
```

`--check` prints the latest release (and says when the running copy is already
up to date) and exits without touching the install. `--json` and `--jsonl`
emit the shared result envelope. A checksum mismatch refuses to install and
leaves the running copy in place.

The checksum covers the release tarball only. `ocbox update` always installs
that tarball, so the checked bytes are the bytes it installs — but npm then
resolves the package's dependencies (`@oclif/core`, `smol-toml`, `zod`) from
the npm registry and does not check them against `SHA256SUMS`. Pinning the
release does not pin its dependency tree: what those packages contain is what
the registry serves at update time.

Only a global install can be replaced in place: one the install script made
into `~/.ocbox` (`%LOCALAPPDATA%\ocbox` on Windows), or one `npm install -g`
made into npm's global prefix. A source checkout, a pnpm store, and a project's
own `node_modules/opencloudbox` copy are never touched: `ocbox update` refuses
and gives the step that applies instead (the Install section above for a
checkout, and for a local dependency an `npm install` of the release tarball,
which names the exact version).

Library consumers import the side-effect-free contract entrypoint without
starting the CLI:

```ts
import { SandboxSpecSchema, type SandboxProvider } from 'opencloudbox/contracts'
```

See [docs/contracts.md](docs/contracts.md) for lifecycle, specification,
idempotency, execution, file, preview, and error invariants. See
[docs/execution.md](docs/execution.md) for command grammar, streaming, cancellation,
exit behavior, and the deliberately local fake-provider harness. See
[docs/sync.md](docs/sync.md) for the manifest, path/secret policy, three-way
planner, deletion confirmation, and the atomic apply/recovery contract. See
[docs/auth.md](docs/auth.md) for the OAuth 2.1 PKCE login/logout/status contract,
token lifecycle, and the pinned hosted OpenAPI artifact. See
[docs/claude-code-adapter.md](docs/claude-code-adapter.md) for the Claude Code
routing adapter's setup/remove behavior and its manifest-loss reconstruction
limits. See [docs/codex-adapter.md](docs/codex-adapter.md) for the Codex
routing adapter's plan/apply setup, remove/restore behavior, manifest
recovery, hook exit contract, Windows discovery, and byte-preserving edits.

## Your first box

This walkthrough takes a new project from the install command above to a
destroyed box. It uses the hosted service at the default API.

### 1. Check the install

Install with the command for your platform above, then confirm the CLI runs:

```sh
ocbox --version
```

```text
opencloudbox/0.1.2 linux-x64 node-v24.20.0
```

### 2. Sign in

```sh
ocbox auth login
```

The browser opens the consent page. After you approve access:

```text
Logged in issuer=https://api.opencloudbox.dev audience=cli scopes=source:read product:read product:edit product:run expires=2026-12-01T09:00:00.000Z (browser opened)
```

### 3. Initialize the project

Create or enter the project you want to run, then initialize it:

```sh
mkdir hello-box && cd hello-box
ocbox init
```

```text
Created project prj_7f3c2a1b9d ("hello-box") and wrote opencloudbox.toml
Using the hosted OpenCloudBox provider (https://api.opencloudbox.dev).
```

`init` reuses a hosted project with the current directory's name, or creates
one and saves its ID in `opencloudbox.toml`.

### 4. Start the box

```sh
ocbox start
```

```text
* session=3f2b8c1e-4a5d-4e6f-8a9b-0c1d2e3f4a5b state=active project=prj_7f3c2a1b9d provider=running raw=running
Next: ocbox sync push
```

`start` creates a box for the project, or resumes the selected one. The `Next:`
line points at the source push the new box is waiting for.

If a create's answer is lost — a timeout, a dropped connection, a 5xx, or the
process being killed — the box may exist on the server while this machine has
no record of it. The next `ocbox start` finds it by re-sending the create with
the **same** `Idempotency-Key` and the exact request body first sent, which the
CLI stored before that first send; the server answers with the original box
instead of making a second one. The key and body survive config or flag changes
between the two commands. If the stored body ever diverges from the one the
server recorded, the replay is refused with a conflict naming the box you may
already have (`ocbox use ses_...`), and no new box is made. A box is only ever
found this way, never by matching specs. If the box is still starting, `ocbox
start` says it is pending and the next run resumes the same create. A create
the service never answers is retried a bounded number of times, then cleared
with a message naming the box (if one was seen) and how to start fresh.

### 5. Push the source

```sh
printf 'hello from the box\n' > hello.txt
ocbox sync push
```

```text
Source synced: 1 addition(s), 0 modification(s), 0 deletion(s); uploaded 1 blob(s), 19 bytes.
hello.txt
```

Dependency and build folders such as `node_modules` are left out on purpose.
The push names them (`Left out: node_modules (dependencies)`), says
`Dependencies are not uploaded; install them on the box.`, and, when a root
lockfile is pushed, ends with the install step for the box (`Next: ocbox exec --
npm ci` for npm).

After the first push, `ocbox exec --sync -- <command>` does both steps at once:
small edits travel with the command in one request, and larger changes are pushed
first (see [docs/execution.md](docs/execution.md)).

### 6. Run a command and read its output

Run a program with `--` and an argument vector:

```sh
ocbox exec --timeout-seconds 60 -- cat hello.txt
```

```text
execution exe_9d6b3eb74aae3741801b93a37e4ff2 accepted
hello from the box
```

`--timeout-seconds 60` bounds the run at 60 seconds. Tokens after `--` are passed
to the program as separate arguments; they are not evaluated by a shell. After a
disconnect, the execution ID lets you check the run with
`ocbox execution get <id>`.

Hosted commands run by default in the box's workspace folder, where `sync push`
put the files. Ask the box to print that working directory with:

```sh
ocbox exec -- pwd
```

For a shell pipeline or redirection, invoke a shell explicitly and quote its
whole command string:

```sh
ocbox exec -- sh -c 'printf "one\ntwo\n" | grep two > picked.txt'
ocbox exec -- cat picked.txt
```

The second command prints `two`. `--shell COMMAND` is the explicit Bash
alternative; it runs the command with `/bin/bash -lc`.

### 7. Read stored logs

```sh
ocbox logs exe_9d6b3eb74aae3741801b93a37e4ff2
```

```text
hello from the box
```

`logs` re-reads a finished execution's stored stdout and stderr, so an agent
that lost the live stream still sees the run's output. A pending or running
execution is refused with its state; use `ocbox execution get <id>` for the
execution record.

`ocbox execution events <id>` reads the retained event stream (started, stdout,
stderr, then completed, failed or cancelled) while the command still runs.

```sh
ocbox execution events exe_9d6b3eb74aae3741801b93a37e4ff2 --after-sequence 0
```

The sequence cursor works like the hosted MCP `execution_events` read: each
call returns events after the last sequence already read, so a long command can
be tailed with `--after-sequence`.

### 8. Pull a change back from the box

`sync pull` copies changes made in the box's workspace back to the local project:

```sh
ocbox exec -- sh -c 'printf "from the box\n" >> hello.txt'
ocbox sync pull
```

If the same file changed locally and on the box since the last sync, pull refuses
the conflict. Keep the local copy with `--keep-local`, or take the box copy with
`--overwrite-local`. Local paths absent from the box are kept unless you pass
`--delete`; deleting them also needs interactive confirmation, or `--yes` in
noninteractive use. Accepting box deletions that conflict with local edits needs
`--overwrite-local --delete --yes`.

### 9. Save and restore a snapshot

Take a snapshot, list the box's snapshots, restore one, and delete one:

```sh
ocbox snapshot save
ocbox snapshot list
ocbox snapshot restore <snapshot-id>
ocbox snapshot delete <snapshot-id> --yes
```

Use an ID from `snapshot list` for restore and delete. `snapshot save` waits for
the Operation; `--no-wait` returns after creation is accepted and prints its
operation ID. Restore and delete also wait for their Operations. Deletion needs
`--yes` or confirmation at its interactive prompt.

Every snapshot command defaults to the selected Session. Its optional `<box>`
argument accepts a local Session ID, a hosted `ses_` ID, or a hosted `bnd_` box
ID.

### 10. Stop the box

```sh
ocbox stop
```

```text
* session=3f2b8c1e-4a5d-4e6f-8a9b-0c1d2e3f4a5b state=stopped project=prj_7f3c2a1b9d provider=stopped raw=stopped
```

Stopping keeps the box's filesystem. Start it again with `ocbox start`.

### 11. Destroy the box

```sh
ocbox destroy --yes
```

```text
  session=3f2b8c1e-4a5d-4e6f-8a9b-0c1d2e3f4a5b state=destroyed project=prj_7f3c2a1b9d provider=unbound raw=unbound
```

Destroying discards the box and its filesystem. To start a fresh box, run
`ocbox start` again.

## If a Session is in error

`ocbox start` does not resume a selected Session whose state is `error`. It
refuses with the recovery choices:

```text
Session <id> is in state error; run `ocbox start --new` to create a new Session, or `ocbox destroy --yes` to remove it.
```

`ocbox start --new` creates and selects a new Session without deleting the old
one:

```sh
ocbox start --new
```

To remove the errored Session instead, run `ocbox destroy --yes`, then
`ocbox start` to create a fresh box:

```sh
ocbox destroy --yes
ocbox start
```

## Sync to a hosted sandbox

After `ocbox init` and `ocbox start`, upload your current project before running it:

```sh
ocbox sync push
ocbox exec -- cat a.txt
ocbox sync push --exclude 'fixtures/**' --exclude large.bin
```

For a small explicit change, `ocbox sync push --files <path>…` sends only the
listed files in one call (at most 200 files and 2 MiB decoded), the same
request as the hosted MCP `source_push_files` tool; the server applies exactly
that tree, so files an earlier push wrote and this list leaves out are removed.

Hosted push uses the selected sandbox's persisted session mapping and the
content-addressed v2 sync API, with the v3 fast apply when the server supports
it. The server delivers the files into the selected box's workspace folder; hosted
commands run there by default. `ocbox exec -- pwd` asks the box to print that
working directory. Push reports uploaded paths and file bytes, and an unchanged
push sends no blobs. The retired archive and manifest/chunk upload route is no
longer used.

Hosted sync limits are 100,000 entries, 1 GiB per file and 2 GiB total
content; manifest pages hold 512 entries and 512 KiB. Oversized or unsafe paths
fail before upload and identify paths to exclude with `--exclude` or
`.opencloudboxignore`. Existing ignore, secret, and path rules also apply.

Hosted `sync pull` and `sync diff` use the CAS snapshot API. Hosted
`sync recover` is not supported. `--remote-dir` is available for the offline
fake provider only, which retains its local workspace, three-way planning, and
recovery behavior.

## Hosted project and environment onboarding

Log in once, then initialize and run a hosted sandbox without environment variables:

```sh
ocbox auth login
ocbox init
ocbox start
ocbox exec -- node --version
```

The default API is `https://api.opencloudbox.dev` (`DEFAULT_API_URL`);
`--api-url` and `OCBOX_API_URL` override it. `init` reuses a project named
after the current directory or creates one and saves its ID in
`opencloudbox.toml`. Project selection is `--project`,
then `OCBOX_PROJECT_ID`, then the saved ID. Use `ocbox init --provider fake` for
the offline harness. Hosted configs omit resource overrides by default so the
server chooses the free tier. Optional `--cpu` (cores), `--memory` (bytes),
`--image`, `--region`, and `--runtime` request explicit resources.

Metadata commands also use the protected login credential:

```sh
ocbox project list --limit 20 --json
ocbox project create --name "My project" --idempotency-key onboarding-project-001 --json
ocbox project get --project-id PROJECT_ID --json
ocbox project update --project-id PROJECT_ID --name "My renamed project" --json
ocbox environment list --project-id PROJECT_ID --json
ocbox environment create --project-id PROJECT_ID --name development --json
ocbox environment get --environment-id ENVIRONMENT_ID --json
ocbox environment update --environment-id ENVIRONMENT_ID --selected true --json
```

Replace the ID placeholders with the IDs returned by create/list. List commands
return one bounded page; pass its `nextCursor` to `--cursor` for the next page.
Mutation commands accept `--idempotency-key` for a safe retry across invocations;
otherwise they generate a new UUID per invocation. Environment update accepts
`--name`, `--selected true`, or `--selected false` and requires at least one.

Use `--state-dir` consistently with login if you override the auth state root.

## Privacy and telemetry

This CLI sends no telemetry. It has no analytics, crash reporting, usage
events, tracing export, or experience-improvement program, and it does not
invent request identifiers: every request carries only the fields the API needs
to serve it. The default build makes no network request that the command you
typed does not need, other than the version check described below.

In one sentence: `DO_NOT_TRACK=1` stops the warm-session daemon and the
background version check on purely local commands, but it does not stop the
version check that rides along with a command that talks to the service, and it
does not stop an explicit `ocbox update --check`.

The only requests the CLI can make are:

| What | Where | When |
| --- | --- | --- |
| The commands you run | The hosted API you are signed in to, and its OAuth endpoints for login, refresh, and logout | While the command runs |
| Login browser page | The authorization page of the API you are signing in to | Only for `ocbox auth login`, until you approve |
| Version gate | `GET /v1/meta` on that same API | At most once every five minutes; it carries only the client version and never a credential |
| Release check | The public GitHub release page and the GitHub API; for a real `ocbox update` (not `--check`), the npm registry as well, with npm's audit, fund and update-notifier checks disabled | Only for `ocbox update` and `ocbox update --check` |
| Warm-session daemon | A local socket; the daemon itself reads the hosted Session from the same API | Started by `ocbox exec`, exits after ten idle minutes |

There is no background update check: the CLI only asks about releases when you
run `ocbox update`.

### Turning background work off

Set either variable, or both:

```sh
export DO_NOT_TRACK=1          # the cross-tool convention
export OCBOX_TELEMETRY=0       # the CLI-specific spelling
```

You can also set it per project in `opencloudbox.toml`:

```toml
[privacy]
background = false
```

This project-file switch governs the warm-session daemon only. It starts no
daemon in that project, and it does not change the version gate; only the two
environment variables do that. It does not stop a daemon that is already
running, either: set one of the environment variables when you want that. It is
also the lowest layer of the precedence list below, so an environment variable
that says `1` keeps the daemon on despite it.

With either environment variable on, the CLI starts no warm-session daemon. Any
invocation that loads the CLI proper (that is, everything except `ocbox
--version`, `ocbox --help`, a bare `ocbox`, and `ocbox auth status`, which
answer from local files without loading it) also stops a daemon left by an
earlier command, as long as it can resolve the same API, project, and state
directory that daemon was started with. Those variables also skip the version
gate for commands that are purely local (such as `ocbox sync diff`), so those
invocations reach the network only for the work you asked for.

The switch never turns off the command you ran. `DO_NOT_TRACK` and
`OCBOX_TELEMETRY` describe background work, not the API call a command exists
to make: `ocbox status` still reads your Session, and `ocbox update --check`
still asks about releases because you asked it to. The version gate stays on
the commands that talk to the service anyway, since it is the check that tells
you when this CLI is too old to talk to your API.

Precedence, highest first. Both variables take the same set of values, `0`,
`false`, `off`, or `no`, or anything else, but an opt-out variable reads a
value differently from a telemetry switch:

1. `DO_NOT_TRACK` — off for any non-empty value other than `0`, `false`, `off`,
   or `no`. That is the standard's convention: the variable only ever opts out.
2. `OCBOX_TELEMETRY` — off when it is `0`, `false`, `off`, or `no`; any other
   non-empty value keeps background work on.
3. `[privacy] background = false` in `opencloudbox.toml` (the warm daemon only).
4. Otherwise, background work is on.

The first layer that gives an answer decides. A `DO_NOT_TRACK=0` is not an
answer — it is the documented way to leave the standard variable at its
default — so `OCBOX_TELEMETRY=0` still turns background work off when it is
set, and `OCBOX_TELEMETRY=1` keeps the daemon on even under a project file
that says `background = false`.

## Toolchain

- Node.js `24.20.0`
- Corepack `0.36.0`
- pnpm `11.24.0`

Install the exact Corepack release, activate the pinned package manager, and use
the committed lockfile:

```sh
npm install --global corepack@0.36.0
corepack enable
corepack prepare pnpm@11.24.0 --activate
pnpm install --frozen-lockfile
```

GitHub Codespaces uses the committed `.devcontainer` configuration to install
and verify this exact toolchain, enable `gh codespace ssh`, and run the frozen
install automatically whenever a codespace is created or rebuilt.

The package is named `opencloudbox` at version `0.1.2`; see
[Install](#install) for the release install paths and their Node.js minimum.
Both `ocbox` and `opencloudbox` resolve to the same built entrypoint.

## Validate

```sh
pnpm run api:check
pnpm run typecheck
pnpm run lint
pnpm run format:check
pnpm run test
pnpm run build
pnpm run cli:smoke
pnpm run dependencies:check
pnpm run licenses:check
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the contribution workflow and
[docs/dependency-policy.md](docs/dependency-policy.md) for pinning policy.

The installed-CLI acceptance harness packs and installs the CLI into an isolated
directory and exercises login and the hosted journey. Its offline self-test uses
a local HTTP fixture:

```sh
node scripts/accept-installed.mjs --self-test
node scripts/accept-installed.mjs --api-url https://api.example.test
```

To run against the hosted service with a test mailbox, set
`OCB_TEST_MAILBOX_API_KEY`, `OCB_TEST_MAILBOX_NAMESPACE`,
`OCB_TEST_MAILBOX_API_URL`, `OCB_TEST_MAILBOX_DOMAIN`, and
`OCB_ACCEPT_WEB_ORIGIN`, then run
`node scripts/accept-installed.mjs --api-url <hosted API origin>`.
The test mailbox adapter polls tagged messages from the email provider.
Without the mailbox credentials, login waits for manual browser authorization.
Add `--verbose` to print sub-step methods, paths without query values, statuses,
and durations to stderr. Credentials and mailbox bodies stay out of evidence
and the installed CLI's environment.

Use `ocbox cancel [execution-id] [--sandbox <local-id>]` from any terminal to cancel an execution; `--wait-timeout` bounds the wait in milliseconds.
