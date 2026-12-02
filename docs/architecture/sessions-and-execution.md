# CLI Sessions and hosted command execution

## What it does

LifecycleService keeps the local Session view and its Operations, and reconciles them with the hosted Session. OcboxSandboxProvider maps local ids to hosted Session ids and implements the public API contract. ExecutionService validates a provider target and consumes its event/result handle; the hosted adapter calls the API directly and the fake adapter starts the local helper process.

## Inside

- **Session lifecycle** (`src/lifecycle/`): local Session state, start/create/continue/refresh, the one resolver, adoption and the local-only destroy.
- **Hosted provider** (`src/providers/ocbox/`): create/get/list/mutations, the run-waiter and polling, exec and cancel, Session mapping and the bounded pre-wait.
- **Execution** (`src/execution/`): the exec grammar, target validation, event consumption, Ctrl-C state machine and exit policy; the fake provider's local helper shares the same event contract.
- **Hosted reads** (`src/hosted/`): strict-shape readers for Session, execution, operation and the shared Session-id resolver.

`start` reads the selected local Session and branches on its state: a destroyed Session is replaced (`startedNewAfterDestroy`), a `creating` one continues its create, an `active` one is reconciled, a paused/stopped one takes its matching mutation, and an in-flight pause/stop/resume replays that operation. `--new` always creates; the create-only flags (`--size`, `--cpu`, `--memory`, `--image`, `--region`, `--runtime`, `--lifetime`) are refused with `INVALID_SPEC` on an existing box unless `--new` is given. A failed start is recorded; an `error` Session names `ocbox start --new` and `ocbox destroy --yes`.

Before any create request, `ocbox start` compares `--lifetime` with the selected size's `maxLifetimeSeconds` from `ocbox sizes`. For a known size that is too long it refuses with the flag name, the size maximum and the value given, so no Session is reserved and no waiting message is printed. The provider then sends `createSession` with only the resources named in the config or flags, under the stored idempotency key, and persists the hosted Session id as soon as the response names it, so a refused or timed-out create still leaves a destroyable mapping. A definite hosted refusal (size, lifetime, admission or field validation) removes the reserved Session only after the server proves no unmapped Session holds the requested spec (`hostedCreateEvidence` reads the project's Session list); a box the server kept but this login never mapped stays as a selected error Session, and a failed check also keeps it. An ambiguous outcome keeps the recoverable intent.

Every lifecycle wait — operation polling and Session observation — asks at 125 ms first and grows by 1.6× to a 1-second ceiling while the server answers cleanly; a failure or `Retry-After` hint backs off through the retry policy (250 ms doubling to 30 s, up to 20% jitter). Each mutation has a 5-minute deadline that also covers the project check and owned-Session read before the mutation, so a stalled pre-wait request fails with `OPERATION_TIMEOUT` instead of hanging the command. Destroy confirms a deleted hosted Session with no primary binding (or a 404) before marking the mapping deleted; a Session with no hosted mapping is removed locally in one step, and a destroyed Session keeps its history. Start/resume, stop and destroy all send their idempotency key and reconcile the hosted Session afterwards.

One resolver serves every Session-taking command (`status`, `pause`, `stop`, `destroy`, `exec`, `use`, `session get`, the snapshot commands, and `sync` through `status`). It accepts a local UUID/ULID (a Session, the Sandbox id from `start --json`, or a mapping's local id), a hosted `ses_` Session id, or a hosted `bnd_` box id. A `ses_` id resolves through the login-scoped mapping and an unknown one is read from the API and adopted; a `bnd_` id is looked up through the project Session list and resolves to the Session whose primary binding runs it, is adopted the same way, and never creates a Session. Resolving is never selecting: adoption moves the selection only when `use` asks for it. `session get` and the snapshot commands share `resolveHostedSessionRef`, which passes a `ses_` id through untouched (a read-only command writes no state for it) and sends an untracked local-shape id to the API so the user sees the API's own not-found reason.

Execution validates the target before dispatch: the Session must be active, have one running primary Sandbox bound to it, and the provider must advertise streaming and cancellation; an explicit timeout must fit the provider limit (3,600,000 ms). `--shell` rejects a known non-Linux effective OS, while an unobserved effective specification is left to the remote executor. The hosted provider submits `createExecution` under an idempotency key with the command string (argv shell-quoted, shell mode sent directly) and a timeout rounded up to whole seconds within 1–3600; `--cwd` and `--env` are refused with `CAPABILITY_UNSUPPORTED` before dispatch because the hosted route cannot carry them. Adapter-owned recursion markers are tolerated but not transmitted.

`collectExecutionEvents` polls event pages (100 per page) with a cursor, orders by sequence, drops duplicates and resets a stale cursor instead of failing; after more than three consecutive retryable failures since the last good page it falls back to Execution/result polling. Its deadline is the requested timeout, else the provider maximum, else 5 minutes, plus 30 s of grace, so a long command is not cut off while it is still running.

## Data it keeps

Local Session state, selection, login-scoped local-to-hosted mappings, pending Operations and operation checkpoints (`ocbox-operation-checkpoints.json`). A hosted mapping is written as soon as the create response names the hosted Session, before a primary binding exists, and records both the CLI-local and hosted execution ids. Hosted Execution and Sandbox observations arrive through the public API. The execution path reads the owned hosted Session once per command (a warm-session daemon may serve it to later commands); lifecycle mutations always read the hosted Session directly.

## States

Local create/mutation intent → dispatched → observed terminal result → reconciled Session view. Execution pending/running → command success/failure or cancellation. An elapsed client deadline does not prove the server effect was undone. Destroy marks the hosted mapping deleted and retains local Session/Operation history with released bindings. A checkpointed Operation that is terminal is returned with no network call on a restart; a non-terminal one continues from its attempt count.

## Limits and config

Operation wait defaults to 5 minutes with the 125 ms→1 s healthy cadence. Event collection defaults to a 5-minute wait, 250 ms polling and pages of 100, and falls back after more than three consecutive retryable failures since the last good page. Execution keeps the first 64 KiB per stream in human and JSON modes (up to 1 MiB per stream allowed). The hosted provider advertises `maxExecutionMilliseconds` 3,600,000 and one Sandbox per Session, and `supportsMemoryPause=false`.

## When it fails

Unsupported capabilities fail before pretending to perform an action: the hosted provider refuses memory pause, `--cwd`/`--env`, and file operations. Lost replies preserve recovery evidence. Cancellation requires a terminal observation or reports incomplete convergence. Exit codes are the remote command's own code, 124 on timeout, 125 for an infrastructure failure, 130 when cancelled, and 1 for an `INVALID_SPEC` argument error; the first Ctrl-C asks the provider to cancel, and a repeated one exits at once as cancelled. A cancelled run is reported as cancelled rather than as a timeout, even when the result route has not caught up.

Execution failures after an accepted start carry the same safe typed code/message as failures before start. Human output prints the safe message; JSON and JSONL add the optional error detail. Output carries the server's truncation facts (`truncated`, `outputBytes`, `outputLimitBytes`), `exec --json` reports them, and human mode adds one stderr line naming `ocbox logs <execution-id>`. A server-authored `nextStep` or message that names an MCP tool is rewritten to the CLI command that does the same work before it reaches the user.

## Code evidence

Selection and transitions: `src/lifecycle/service.ts:113–168` (start), `280–303` (use and adoption), `384–401` (status), `531–539` (list), `676–807` (run mutation), `886–960` (failure record and server check), `1022–1113` (the one resolver and box lookup). Size/lifetime pre-check and refusal classification: `src/commands/start.ts:28–82`, `src/providers/ocbox/requested-spec.ts:85–99,156–173`. Hosted lifecycle/exec: `src/providers/ocbox/provider.ts:875–893,930–1085` (create), `1087–1140` (get/list), `1140–1470` (mutations), `1610–1688` (cancel wait), `1690–1831` (execute); create evidence `768–800`; bounded pre-wait `1259–1291`. Output collection: `src/providers/ocbox/executions.ts:104–483`. Execution flow and exit policy: `src/execution/command-runner.ts:159–304`, `src/execution/exit-policy.ts:50–63`, `src/execution/service.ts:58–104`.

Verified against yamedoff/ocbox-cli @ c7f63865632e4dfb651d6dd5125b5bb5d33b6806
