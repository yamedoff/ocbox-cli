# CLI metadata, configuration and capabilities

## What it does

Project, environment, Session, execution, operation, size and GPU commands use the public metadata client without requiring a selected Sandbox. `ocbox init` performs local configuration onboarding and may list or create a hosted project; provider diagnostics and configuration/spec validation are other entry points. Snapshot commands use the same client for the Session snapshot routes, which the vendored contract publishes (`listSnapshots`, `createSnapshot`, `restoreSnapshot`, `deleteSnapshot`). Other provider operations remain capability-gated.

## Inside

- **Metadata dispatch** (`src/metadata/`): the issuer-bound client, the strict per-action schemas, pagination and idempotency, plus the shared command base.
- **Commands** (`src/commands/project/`, `src/commands/environment/`, `src/commands/sizes.ts`, `src/commands/gpu/`, `src/commands/session/`, `src/commands/execution/`, `src/commands/logs.ts`, `src/commands/operation/`, `src/commands/snapshot/`): flag parsing and output for the hosted reads and CRUD actions.
- **Hosted readers** (`src/hosted/`, `src/api/client/client.ts`): strict-shape readers plus the handwritten boundary methods (`/v1/me`, `/v1/billing`, `/v1/sizes`, `/v1/gpu-check`, the project Session list and the Session snapshot routes) that keep the CLI's `ApiResult` shape and shared failure mapping over operations the generated client also publishes.
- **Hidden features** (`src/hosted/unavailable.ts`): the local refusal for commands the CLI does not send yet.

`createMetadataClient` builds an issuer-bound authenticated client. `dispatchMetadataAction` covers project list/create/get/update/delete and environment list/create/get/update; generated-client response shapes are checked again at the metadata boundary, and server request ids and replay facts are retained safely. `runMetadataAction` turns an unexpected transport or parse failure into `INTERNAL` (or `OPERATION_CANCELLED` when the signal aborted) so raw response bytes never reach the caller. Only the projects route publishes `order`, so its query schema is the one that accepts it.

Command classes parse identifiers, names, pagination and idempotency flags before dispatch. Names are 1–200 characters and list limits 1–100. Mutations carry a supplied idempotency key or a new UUID; create requires HTTP 201, update/get 200, project delete 202. `project get` resolves its target as `--project-id`, then `--project`, then `projectId` in `opencloudbox.toml`; with none of the three it refuses locally with `CONFIG_INVALID` and a `nextStep` naming `ocbox init`, and sends nothing. `project delete` needs `--yes` or an interactive `y`, answers no on a non-terminal stream, and refuses with `CONFIG_INVALID` when no project id is known.

`ocbox init` writes the starter `opencloudbox.toml` exclusively with mode 0600 or validates and completes an existing file. With `--provider ocbox` (the default after login) it lists hosted projects page by page looking for one named like the folder, aborts on a repeated cursor, and creates the project (201) when none matches; the project id is written to the file. The fake provider keeps its placeholders for offline validation.

Read-only inspection commands share one shape: `sizes`, `gpu check`, `session list`, `session get`, `execution get`, `logs`, `operation get`, `operation cancel` and the four snapshot commands all resolve through `parseHostedResponse` and print one line or envelope. `ocbox gpu check` exits 1 when the answer is "not possible", so a script can gate on it. `ocbox session list` prints the account-wide list when `--project-id` is omitted, the project page otherwise, and prints the follow-up command for a `nextCursor`. `ocbox sizes` lists cpu, memory, disk, maximum lifetime and hourly price; `ocbox gpu check` asks before anything is created; `ocbox project list` takes `--order newest|oldest` (a cursor is bound to the order it was minted for); `ocbox project delete` needs `--yes` or an interactive `y` and returns a durable Operation; `--confirm-in-use` is an additional compatibility flag that only adds `{confirmInUse: true}` to the request body and never replaces that confirmation. `ocbox wallet get` reads the account's billing state from `GET /v1/billing` (plan, credit and box-hours this month) and turns a deployment's 404 into a local `cli_billing_not_enabled` refusal. `preview create` is advertised in help but refuses locally with `CAPABILITY_UNSUPPORTED` because the hosted service serves no preview route yet; the hidden `usage list` refuses the same way because the service no longer publishes billing usage events. Neither sends a request.

## Data it keeps

Project configuration, selected ids and public metadata response views. The hosted service remains authoritative for remote project/environment ownership. The generated client is pinned to the vendored OpenAPI provenance; this repo contains no server implementation.

## States

Parsed configuration → validated public request → typed API result or refusal. Mutations carry an idempotency key. Read/list commands do not mutate the hosted workspace. Initialization creates its owned configuration file exclusively or validates/completes an existing one; it can also create a hosted project.

## Limits and config

Metadata names are 1–200 characters; list limits are 1–100. The selected API base and deployment subpath govern where credentials may be sent. `--config`/`--json`/`--jsonl`/`--no-color`/`--state-dir` are the shared runtime flags; hosted reads do not accept the resource overrides `start` and `exec` carry.

## When it fails

Invalid identifiers, bad response shape, authentication/ownership failure, capability refusal and transport cancellation remain typed errors. A malformed response fails `INTERNAL` without exposing the body. A hidden feature refuses locally and sends nothing. Preview create/revoke remain callable provider ports that refuse locally; `preview create` is the advertised CLI command over the create port, and `cancelHostedOperation` is an exported helper no CLI command calls.

## Code evidence

CRUD dispatch and strict schemas: `src/metadata/client.ts:109–285` (`createMetadataClient`, `runMetadataAction` and `dispatchMetadataAction`). Command base and flags: `src/metadata/command.ts:64–108`. Project get precedence and local refusal: `src/commands/project/get.ts:17–34`. Onboarding: `src/cli/runtime.ts:420–568`. Hosted reads: `src/hosted/session.ts:51–125`, `src/hosted/execution.ts:77–169`, `src/hosted/operation.ts:14–62`, `src/hosted/gpu.ts:54–93`, `src/hosted/billing.ts:46–104`, `src/metadata/sizes.ts:26–75`, `src/commands/snapshot/index.ts:193–199,371–405`. Hidden-feature refusal: `src/hosted/unavailable.ts:10–16`.

Verified against yamedoff/ocbox-cli @ 75b1f1c0da8296ca0bbef33956a84b71fbbb7466
