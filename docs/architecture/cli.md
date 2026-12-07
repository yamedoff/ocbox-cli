# ocbox CLI: architecture and boundaries

## What it does

The CLI is an application on the developer's machine. It signs in to OpenCloudBox, keeps a local project/Session selection, pushes source and runs commands in a hosted box, and can install owned coding-agent hooks that route a shell command into the box. It contains client orchestration, not the service implementation. Its only network dependency for product work is the public OpenCloudBox API at the base URL it ships; `ocbox update` also reads the public release channel (a release API and asset host, a local directory, or a mirror) and the npm CLI installs the verified tarball.

## Installing and updating the CLI

`install.sh` and `install.ps1` install a published release into `~/.ocbox` (`%LOCALAPPDATA%\ocbox` on Windows). `OCBOX_VERSION` wins when set. Otherwise the version comes from the release base, by three separate paths: a local directory must hold exactly one `ocbox-*.tgz` and the version is read from that file name; a non-default remote mirror serves its version in a `LATEST` file; the default base asks the GitHub release API for the latest tag. The scripts then download `ocbox-<version>.tgz` and `SHA256SUMS` and refuse a checksum mismatch. `pnpm run pack:release` builds the CLI and writes that tarball, `SHA256SUMS` and `LATEST` under `dist/release`.

`ocbox update` does the same from inside the installed CLI: it resolves the latest version, downloads the tarball and `SHA256SUMS` (5-minute timeout per request), verifies the SHA-256 before npm reads the tarball, installs into a temporary prefix beside the real one, verifies the staged version and that the command runs (30 s), then swaps the package directory by rename with a backup. Only a global layout is replaced: the install script's prefix and whatever `npm prefix -g` reports are the accepted prefixes, and a project-local copy or a pnpm store is refused. A project-local refusal names the release tarball its dependency update should point at. `--check` reports the comparison without installing, and an empty release channel names `npm i -g opencloudbox` as the way to install. A pinned `OCBOX_VERSION` may move to an older version on purpose; without a pin an older release is never installed. A swap that fails past the point of return reports the backup path and the exact rename that restores it; an earlier run killed mid-swap leaves the same facts, and `--json`/`--jsonl` carry them in the envelope or an `update.backup` event.

## Entry and startup

`src/index.ts` is the process entry for both binary names. It answers a bare invocation, `--help`/`help`, `--version`/`version`/`-v` and the plain `auth status` from local files without loading @oclif/core, zod or the API client; everything else falls through to oclif, which owns flag parsing, help and exit codes. Every other invocation also starts one bounded, unauthenticated `GET /v1/meta` (500 ms) beside the command to learn the minimum supported CLI version; a successful answer is cached for the answer's own `Cache-Control` lifetime, capped at the contract's five minutes; a 401, 404 or other error is never cached. Only a well-formed answer naming an older CLI prints one stderr line, and help, `--version` and `OCBOX_DISABLE_VERSION_GATE=1` skip it. With `DO_NOT_TRACK=1` or `OCBOX_TELEMETRY=0` the gate runs only for a command that calls the service anyway, and a warm daemon a previous command started is stopped. `OCBOX_TRACE=1` prints one timing line per startup phase and API request without printing URLs or tokens.

## Inside

One active application building (`cli`, `src/`) with fourteen areas. The old Local state building is deprecated and kept for its human notes; coding agents remain an outside caller.

- **Commands and configuration** (`src/commands/`): every `ocbox` command, the shared output/error boundary, project selection and runtime composition.
- **Authentication** (`src/auth/`): browser PKCE login, credential-bound HTTP transport and serialized token rotation.
- **Session lifecycle** (`src/lifecycle/`): local Session state, the one Session resolver and reconciliation with the hosted Session.
- **Command execution** (`src/execution/`): the exec grammar, target validation, streaming, Ctrl-C and exit codes, plus the helper protocol for the fake provider.
- **Source synchronization** (`src/sync/`): manifest scanning, the v3 check/fast apply, the paged v2 cycle, hosted snapshot/diff/pull and the local transfer journal.
- **Coding-agent adapters** (`src/agents/`): owned settings, version gates, setup/doctor/remove plans and command hooks.
- **Local state and credentials** (`src/state/`, `src/credentials/`, `src/platform/`): platform paths, file locks, atomic replace and protected credential files.
- **Public API client** (`src/api/`, `src/providers/ocbox/`, `src/hosted/`, `src/metadata/`): the generated client, the handwritten boundary, the hosted provider, polling and hosted read helpers.
- **Provider contract and fixtures** (`src/providers/contract/`, `src/providers/fake/`): the capability interface plus the contract and fake providers used for local validation.
- **Domain and validation** (`src/domain/`): local specification, Session state, Operation transitions and branded identifiers.
- **Project configuration** (`src/config/`): `opencloudbox.toml` schema, parsing, migration and value precedence.
- **Output envelopes** (`src/output/`): one writer for human, JSON and JSON-lines output with redaction.
- **Typed errors** (`src/errors/`): the public error catalogue with codes, retryability and redacted details.
- **Redaction and path safety** (`src/security/`): secret and host-path redaction, sensitive-material scans and the symlink-escape path boundary.

The command runtime builds a LifecycleService, an authenticated client and the selected provider. The registry wires the hosted ocbox provider and a fake provider used for local validation. Provider interfaces describe capabilities; having a method in an interface does not prove the service serves it. The hosted provider advertises streaming, cancellable execution, no memory pause and one Sandbox per Session, so `ocbox pause` refuses before sending anything.

The CLI is a client, not a server: it registers no HTTP routes. Its request surface is the public OpenCloudBox API, reached through a generated client built from the vendored `openapi/openapi.yaml` (66 operations, 89 schemas, 49 responses) plus a small handwritten boundary that keeps the CLI's `ApiResult` shape and shared failure mapping for `/v1/me`, `/v1/billing`, `/v1/sizes`, `/v1/gpu-check`, the project Session list and the Session snapshot routes. The generated client publishes each of those routes too, so the boundary is a shape and failure-mapping seam, not a stand-in for an unpublished path. Every request goes through one authenticated transport that attaches the bearer only to the configured API origin and deployment subpath, never follows redirects, and maps failures to the typed error catalogue.

## Warm session cache

`ocbox exec` may start one optional local daemon on first use. On Unix it listens on an owner-only socket in the user's runtime directory; on Windows it listens on a named pipe whose name includes 128 random bits and publishes that pipe name plus a random connection secret in an owner-only file under the per-user state directory. The first client message must carry that secret; a missing or wrong secret closes the connection without a reply, so the command falls back to the direct API path. It keeps one owned hosted Session observation and its authenticated client warm, and exits after a 10-minute idle period. The first command reads the Session once; a later command reuses the observation. If the socket is absent, stale, or slow (200 ms connect, 2 s request), or `OCBOX_WARM=0` is set, or background work is off (`DO_NOT_TRACK=1`, `OCBOX_TELEMETRY=0`, or `[privacy] background = false` in the project file), the command falls back to the direct API path. A cached observation is advisory: the execution start remains authoritative for a state change the daemon has not seen. The daemon never writes session state or credentials to disk.

## Data it keeps

Project configuration is separate from machine metadata, protected OAuth credentials, Session mappings, operation checkpoints, agent ownership manifests and local transfer journals. Remote product records belong to the API. Local files never contain the server's provider credentials or implementation configuration.

## States

Login establishes an issuer- and client-bound credential generation. A selected local Session is reconciled with the hosted Session before execution. Hosted execution uses the API directly; only the fake provider uses the local helper. Explicit shell mode rejects a known non-Linux OS and defers unknown effective OS compatibility to the remote executor. Upload and execution are asynchronous: requests return handles, and bounded observations converge to a result. An unknown outcome remains recoverable rather than being labelled successful.

## Limits and config

The vendored OpenAPI file and generated client define the server contract; provenance and `api:check` detect drift. Runtime configuration selects API base, hosted project, state directory and resource request. Source push uses the v3 check and fast apply for a small delta and the paged v2 cycle otherwise, including its fallback when the server lacks the newer routes. Caps and refusals are detailed in Source and sync. The shared map engine has no vendor catalogue; repository-owned dependency declarations classify every imported package.

## When it fails

Invalid configuration, unsupported capabilities, stale credentials, an absent Session and incomplete remote work have distinct typed errors. General command envelopes are redacted. Exec separately streams command bytes, or base64 in JSON/JSONL, and includes only curated error details. `preview create` is advertised in help but refuses locally with `CAPABILITY_UNSUPPORTED` and sends nothing because the hosted service does not serve previews yet; the hidden `usage list` refuses the same way because the service no longer publishes billing usage events. `wallet get` reads the account's billing state from `GET /v1/billing` instead. The public repo explains what its client sends and observes; the service implementation is not described here.

Opaque source upload and download endpoints are an outside building: their capability URLs prove a direct PUT/GET path, without identifying infrastructure.

`ocbox logs <execution-id>` re-reads a terminal execution's stored result and writes stdout and stderr to the terminal unchanged, so an agent that lost the live stream still sees the run's output. Human output bypasses the general redactor like `ocbox exec`. `--json`/`--jsonl` carry each stream in the same base64 shape `exec --json` uses (`encoding`, `data`, `retainedBytes`, `totalBytes`, `truncated`); only secret-shaped values inside the decoded stream are redacted, not the whole stream. A pending or running execution is refused with its state.

## Read and play

Start with Sign in from the CLI, Start a box from the CLI, List box sizes and check a GPU request, Push local files to the box and Run a command from the CLI. `ocbox exec` may also answer from the warm session daemon (the warm session story). Public API connection IDs bridge these client stories to server journeys. This guide describes source behavior at the commit below; it is not a live product acceptance report.

## Code evidence

Entry and startup: `src/index.ts:1–154` (`runFastEntry` at 58–85), `src/cli/fast-help.ts:244–360`, `src/cli/fast-auth-status.ts:306–396` (`localAuthStatus` and `runFastAuthStatus`), `src/version/startup.ts:78–91,215–225` (`versionGateSkipped` and `startStartupVersionGate`), `src/version/gate.ts:136–194,264–316` (`checkCliVersionGate` and `checkCliVersionGateCached`), `src/cli/trace.ts:230–274`. Composition: `src/cli/runtime.ts:185–195,213–228,281–347,357–406` (`loadProjectConfig`, `createRegistry`, `resolveAccountStateDirectory`, `createLifecycleService`), `src/commands/exec.ts:169–218`. Update: `src/release/update.ts:58–150`, `src/release/release.ts:191–279,399–409`, `src/release/install.ts:437–483`. Warm session cache: `src/warm/client.ts:116–359`, `src/warm/daemon.ts:93–440`. Client boundary: `src/api/client/client.ts:124–484` (`OcboxApiClient`), `src/auth/authenticated-client.ts:311–350`, `src/api/client/errors.ts:265–464`.

Verified against yamedoff/ocbox-cli @ 75b1f1c0da8296ca0bbef33956a84b71fbbb7466
