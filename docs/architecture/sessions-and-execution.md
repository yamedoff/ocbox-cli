# CLI Sessions and hosted command execution

## What it does

LifecycleService maintains local Session views and operations. OcboxSandboxProvider maps local IDs to hosted Session IDs and implements the public API contract. ExecutionService validates a provider target and consumes its event/result handle. The hosted adapter calls the API directly; the fake adapter starts the local helper process.

## Inside

Start reuses a suitable selected Session or records an intent before createSession. The provider keeps the returned operation and observes completion. Start/resume, stop and destroy use idempotency keys and then reconcile the hosted Session. Destroy confirms a deleted hosted Session before marking the local mapping deleted; history remains in the lifecycle file. Its calls before the wait (the project check and the owned-Session read) run against the remaining lifecycle deadline, so a stalled pre-wait request fails with `OPERATION_TIMEOUT` instead of hanging the command past its 5-minute bound. When a failed start leaves a current Operation or no primary binding, destroy first gives that Operation one bounded reconcile and then destroys the hosted Session named by the persisted mapping. A Session with no hosted mapping is removed locally, and the human result names that case.

Before any create request, `start` compares `--lifetime` with the selected size's `maxLifetimeSeconds` from `ocbox sizes`. For a known size that is too long, it refuses with the flag name, the size maximum and the value given, so no Session is reserved and no waiting message is printed. A definite hosted refusal during create (size, lifetime, admission or field validation) removes the reserved Session only after the server proves no unmapped Session holds the requested spec (`hostedCreateEvidence` reads `GET /v1/projects/{id}/sessions`). A box the server kept but this login never mapped — a lost response followed by a refusal — stays in local state as a selected error Session, and a check that itself fails also keeps it; only a proven-empty server deletes. The fake provider, which has no server to ask, keeps its local delete. An ambiguous outcome still keeps the recoverable intent. Starting from an errored Session names `ocbox start --new` and `ocbox destroy --yes`.

One resolver serves every Session-taking command (`status`, `pause`, `stop`, `destroy`, `exec`, `use`, `session get`, the snapshot commands, and `sync` through `status`). It accepts a local UUID/ULID (a Session, the Sandbox ID from `start --json`, or a mapping's local id), a hosted `ses_` Session ID, or a hosted `bnd_` box ID. A `ses_` id resolves through the login-scoped mapping, and an unknown one is read from the API and adopted. A `bnd_` id is looked up through the project Session list and resolves to the Session whose primary binding runs the box; it is adopted the same way and never creates a Session, and an unknown box is `SANDBOX_NOT_FOUND` with nothing written. Resolving is never selecting: adoption moves the selection only when `use` asks for it, so resolving a box to inspect, destroy or run on it leaves the user's selected Session alone. `session get` and the snapshot commands share `resolveHostedSessionRef`, which passes a `ses_` id through untouched (a read-only command writes no state for it) and sends an untracked local-shape id to the API so the user sees the API's own not-found reason. `exec --session` pre-resolves a hosted reference before its own grammar. The invalid-id message names all three forms. `cancel` prints the execution ID it was given and the terminal state, not the provider's internal alias.

Explicit shell mode rejects a known non-Linux effective OS. The hosted public view may publish only scalar fields (`cpu`, `memory`, `image`, `region`); the adapter merges those reported fields over the request to form the full effective spec, and a payload that reports none of them stays unobserved. The requested spec is never promoted wholesale to observed metadata. When the local config omits an image or region, the observed value also replaces the local placeholder in the requested view.

A create response that names only the hosted Session ID persists that ID before the wait, so a refused or timed-out create still leaves a destroyable mapping. The requested view shows the observed image and region when the hosted config omitted those fields; the offline schema placeholders never stand in for a server default.

Execution submits createExecution, retains its handle and observes event/result endpoints. collectExecutionEvents polls event pages, orders by sequence, skips duplicates and exposes an optional cursor-checkpoint callback; the provider keeps its cursor in memory. Repeated retryable page failures fall back to Execution/result polling. The fake provider's helper emits framed events. The command's nonzero exit is separate from infrastructure failure. `exec` prints `execution <id> accepted` on stderr when the provider accepts the command in human mode and carries the same `executionId` in the `--json` result. The printed ID is the hosted execution ID on the hosted provider, resolved from the provider's recorded CLI-local-to-hosted mapping, so `execution get` and `cancel` accept it directly; the fake provider prints its local execution ID. A terminal `cancelled` event or cancelled Execution state produces the cancelled outcome without waiting for a result endpoint that may not have caught up.

The execution path reads the owned hosted Session once: `executionTarget` and `ExecutionService.start` share the observation, and an available warm-session daemon can serve it to later commands. A cached observation is advisory; the execution start remains authoritative for state changes the daemon has not seen. Lifecycle mutations still read the hosted Session directly, so a stop or destroy observes the server's current state.

Hosted argv is shell-quoted into the public command string; shell mode sends its string directly. The adapter rounds timeouts up to seconds within 1–3600. Its createExecution body sends command and timeout only; `--cwd` and `--env` are refused with `CAPABILITY_UNSUPPORTED` before dispatch, while adapter-owned recursion markers are tolerated but not transmitted.

Structured and human output separate the two operation ids. A running local Operation's id names nothing on the hosted API. The hosted provider records the hosted Operation a mutation ran on the Session's mapping, paired with the local id; `ocbox ls --json` prints the hosted id as `operation` (null when the provider recorded none) and the local id as `localOperationId`, so `ocbox operation get` and `ocbox operation cancel` receive an id the API accepts.

## Data it keeps

Local Session state, selection, local-to-hosted mappings, pending operations and operation checkpoints. A hosted mapping is written as soon as the create response names the hosted Session, before a primary binding exists. Hosted Execution and sandbox observations arrive through the public API. No server vendor identity is needed by this adapter.

## States

Local create/mutation intent → dispatched → observed terminal result → reconciled Session view. Execution pending/running → command success/failure or cancellation. An elapsed client deadline does not prove the server effect was undone. Destroy marks the hosted mapping deleted and retains local Session/Operation history with released bindings.

## Limits and config

Operation wait defaults to 5 minutes. Event collection defaults to a 5-minute wait, 250 ms polling and event pages of 100; its stream-failure bound defaults to 3. Legacy source-apply healthy polling is 1 second. The event collector falls back after more than three consecutive retryable page failures; non-retryable failures propagate immediately. Retry policy and Retry-After are applied within the remaining deadline.

## When it fails

Unsupported capabilities fail before pretending to perform an action. The hosted adapter advertises supportsMemoryPause=false, so CLI pause refuses before dispatch, even though a direct provider pause method exists. Preview methods exist in the provider but are subject to capability checks; a method's presence is not live deployment evidence. Lost replies preserve recovery evidence. Cancellation requires a terminal observation or reports incomplete convergence.

Execution failures after an accepted start use the same safe typed code/message as failures before start. Human output prints the safe message; JSON and JSONL include the existing optional error detail. Infrastructure failure still exits 125 and remains distinct from a command whose own exit code is 125. Unknown error causes keep the generic envelope and are not serialized. This applies when event/result collection surfaces an error. The existing fallback separately tries to drain remaining events on a best-effort basis, so a terminal result does not prove all output history was recovered.

Execution output carries the server's truncation facts. `getExecutionResult` names `truncated`, `outputBytes` and `outputLimitBytes`; the terminal `ExecResult` carries them, and `ocbox exec --json` reports them on the result and, when truncated, on both captured streams with the server's combined produced total. Human mode adds one stderr line that names `ocbox logs <execution-id>`. The local fake provider streams every byte and reports `truncated: false`.

## Code evidence

Selection and transitions: `src/lifecycle/service.ts:280–303` (use and adoption), `384–401` (status), `676–807` (run mutation), `886–960` (record failure and the server check), `967–976` (hosted operation id), `1022–1113` (the one resolver, box lookup and adoption). Size/lifetime pre-check and refusal classification: `src/commands/start.ts:32–52`, `src/providers/ocbox/requested-spec.ts:130–175`. Hosted lifecycle/exec/preview: `src/providers/ocbox/provider.ts:923–1131` (create, get, list, start), `1161–1201` (destroy), `1343–1452` (mutation), `1673–1814` (execute); hosted box lookup and create evidence `726–787`; bounded pre-wait `1252–1289`. Output collection: `src/providers/ocbox/executions.ts:104–434`; cancellation helper: `src/providers/ocbox/operations.ts:416–504`.

Verified against ocbox-cli @ 6e22448

A hosted create persists the Session ID from the create operation before the wait; `exec` prints the hosted execution ID and `cancel` accepts either the hosted or CLI-local form; a cancelled run is reported as cancelled rather than a timeout.

Verified against ocbox-cli @ 872e6f2 plus the create-ID, execution-ID and cancellation changes.

Warm session cache: `src/warm/client.ts`, `src/warm/daemon.ts`.

Size and lifetime are checked against `ocbox sizes` before create, a definite hosted create refusal leaves no selected error Session, an errored Session names `ocbox start --new` and `ocbox destroy --yes`, `cancel` reports the ID it was given, and lifecycle `--session` flags accept the Sandbox ID from `start --json` (`exec --session` still requires the Session ID).

Verified against ocbox-cli @ 3f83349 plus the K5-4 refusal, recovery and selector changes.

Command output carries the server's truncation facts: `truncated`, `outputBytes` and `outputLimitBytes` travel from the result route onto the terminal `ExecResult`, `exec --json` reports them (both captured streams use the server's combined total when truncated), and human mode adds a line naming `ocbox logs <execution-id>`.

Verified against ocbox-cli @ 00aed4b plus the K5-P1 truncation change.

A server-authored `nextStep` or message that names an MCP tool is rewritten to the CLI command that does the same work before it reaches the user (`session_list` becomes `ocbox session list`, `session_create` becomes `ocbox start --new`, and so on). Only whole known tool names are swapped; unknown or embedded names stay verbatim.

Verified against ocbox-cli @ 00aed4b plus the K5-P1 MCP-name rewrite.

One Session resolver accepts a local UUID/ULID, a hosted `ses_` id and a hosted `bnd_` box id in every Session-taking command; a refused create that the server kept stays in state error; `ls --json` prints the hosted operation id and names the local one; destroy's pre-wait calls obey its deadline; snapshot delete confirms and checks the id, and snapshot save prints the id that appeared.

Verified against ocbox-cli @ 85fcf0b plus the K5-P2 session-state, refusal, operation-id, snapshot and selection changes.
