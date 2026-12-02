# Architecture-map refresh audit

This file records the last full rebuild of `map.json` and the guides at a fixed commit, and the review round applied afterwards. It is a local, offline source reading, not live-product or installed-agent acceptance.

## Result after the review round

- Map: 9 buildings (1 application, 4 outside callers or services, 3 outside hosted endpoints, 1 deprecated historical grouping), 47 connections, 365 code entries, 51 journeys, 8 guides.
- `node tools/map/cli.mjs check --base origin/main`: 0 errors, 4 documented warnings (below).
- `git diff --check`: clean.
- All `tools/map/dependencies.test.mjs` tests pass.
- No id was renamed. New ids were added for the missing calls and flows (see "What the review round changed").

## What the review round changed

Four review reports were applied against the code at this commit, each finding re-checked before it was accepted.

- Code entries: eight wrong entries were corrected (a function that delegates to a named collector, a re-read apply path, a fixed product cap, refresh-on-expired status, a range ending five lines early, the init provider fallback, a starter file that listed nonexistent settings, an auth schema without an audience). The remaining weak entries gained the limits, statuses, refusals and callee names the stories depend on. The two overlong ranges were re-pointed at the unit they describe.
- Connections: the three OAuth connections no longer claim generated-client operations the CLI never calls; the CLI opens `/v1/auth/oauth2/authorize` in a browser and form-posts to `/v1/auth/oauth2/token` and `/v1/auth/oauth2/revoke`, so they now name the outside OAuth endpoints. New connections were added for `listSizes`, `checkGpuSpec`, `listOwnerSessions`, `deleteProject` and `fastApplySourceCas`, plus outside endpoints for `/v1/me`, the Session snapshot routes, `GET /v1/meta` and the release channel.
- Journeys: new `cli-sizes`, `cli-hosted-sessions`, `cli-warm-session`, `cli-account-directory` and `project-delete`; `cli-snapshots` gained list and restore steps; `cli-auth-status`, `cli-versions`, `cli-update` and `cli-sync-push` now carry the new connections. Four wrong stories were corrected (a local conflict written as HTTP 409, an operation-cancel step that described an uncalled helper, and two init stories that claimed the fake provider was the fallback without a login) and eleven weak stories were tightened.
- Bookkeeping: the metadata client dispatches nine actions, project delete requires 202, idempotency keys are 16–128 characters, and the snapshot waiter uses the default retry policy.
- Wording: statements about server-side behavior were replaced by what the CLI does (refuses locally and sends nothing). The release update source is the public release channel, not npm. The `/v1/me` expiry is described against the public contract, and the CLI's tolerance (keeping the stored expiry when the response does not parse) is stated as CLI behavior.

## Result of the rebuild at `c7f6386`

- Map: 4 buildings, 38 connections, 363 code entries, 46 journeys, 8 guides.
- `node tools/map/cli.mjs check`: 0 errors, 4 documented warnings (below).
- All 10 `tools/map/dependencies.test.mjs` tests pass.
- Every code entry's `lines` were re-anchored to the symbol's definition at this commit; one remaining anchor warning is a checker limitation, described below.

## What changed in the rebuild

The previous map was written before the source-sync refactor. `src/sync/service.ts` no longer contains `runHostedPush` or `HOSTED_SOURCE_LIMITS`, `src/providers/ocbox/source.ts` no longer contains `uploadPreparedSource`, and `OcboxSandboxProvider` no longer has `uploadSource`. The hosted push is now content-addressed end to end: a v3 fingerprint check, a v3 fast apply for a one-request delta, the paged v2 cycle otherwise, and snapshot/diff/pull over the same transport. The CLI also gained read-back commands (`session list/get`, `execution get`, `logs`, `operation get/cancel`, `snapshot list/restore`), the release update flow, the startup version gate and the optional warm-session daemon; those had no code entries or journeys.

New or rewritten code entries cover the v3 check, fast apply, capability upload target, both-changed refusal, hosted baseline save/load, snapshot read, pull download/stage/conflict, CAS state read/write/blob read, the CAS control transport and its refusal table, the hosted apply route, the sync lock and pending-baseline reconcile; the warm-session client, server, listen, idle, dispatch and get; the version gate, its startup race and its cache; the update, release source, install and checksum flow; `sizes`, `gpu check`, `session list/get`, `execution get`, `logs`, `operation get/cancel`, `snapshot list/restore`, `project delete` and the hidden `preview create`/`wallet get`/`usage list`; the handwritten client boundary and its per-route methods, the hosted readers, and the API failure mapping.

New or rewritten journeys: `cli-sync-push` now describes the v3→fast-apply→v2 decision; `cli-cas-sync` describes the v2 cycle only; `cli-sync-diff` and `cli-sync-pull` describe the hosted snapshot/diff/pull path; `cli-update`, `cli-inspect-runs`, `cli-hidden-capabilities` and `cli-versions` are new. `cli-destroy` gained its local-only path.

## Dropped ids

Removed because the code they described was deleted from the repository:

- code `upload-source` (`uploadPreparedSource`, `src/providers/ocbox/source.ts`)
- code `sync-hosted` (`runHostedPush`, `src/sync/service.ts`)
- code `sync-hosted-limits` (`HOSTED_SOURCE_LIMITS`, `src/sync/service.ts`)
- code `provider-upload-source` (`OcboxSandboxProvider.uploadSource`, `src/providers/ocbox/provider.ts`)
- connections `cli-source-manifest`, `cli-source-chunks`, `cli-verify-checksum`, `cli-list-manifests` (the manifest/chunk/verify upload routes the CLI no longer calls)

Removed as duplicates, with the surviving entry unchanged in id, path and symbol:

- code `exec-command-result` (`runExecutionCommandResult`, `src/execution/command-runner.ts`); `exec-runner` already covered the same definition.
- code `cas-context` (`resolveSyncContext`, `src/sync/command.ts`); `sync-command-context` already covered the same definition.

`provider-upload-source` was replaced by `cas-mapping`, which points at `OcboxSandboxProvider.sourceCasTransport` and keeps the same responsibility (resolve the owned running mapping before source work). The connection `cli-cas-upload` is kept as `deprecated`: the v3 fast apply carries its blob PUTs in the same exchange, and the v2 cycle uses the plan/apply connections.

## Warnings intentionally retained

1. C-4: `collectExecutionEvents` spans 380 lines (`src/providers/ocbox/executions.ts:104–483`). Its three readers (events, execution state, result) share one cursor, attempt counter and deadline, so the function is the responsibility being explained; the summary says so.
2. C-4: `planCodexSetup` spans 317 lines (`src/agents/codex/planner.ts:452–768`). One pure plan joins schema/trust checks, desired representations, repairs and the manifest; apply is mapped separately.
3. C-4: `runCasPush` spans 318 lines (`src/sync/cas-push.ts:395–712`). The v3 check, fast apply and v2 fallback are branches of one decision read in order, so the entry stays whole.
4. `other`: `codexDoctor` is anchored at 1329 and runs to 1576, but the checker's anchor stops at line 1329 because the declaration's inline object return type spans lines before the body opens. The map keeps the range the checker accepts; the anchor cannot express the full body.

## Application findings left unchanged

Source-verified limits, not live reproductions: the CAS state/cache writers request private modes but do not perform the credential store's Windows ACL verification or fsync; the event collector's fallback tail drain is best-effort, so a terminal result is not proof that every output event was recovered; hosted `sync recover` is refused because a hosted box keeps no local transfer journal.

Verified against yamedoff/ocbox-cli @ c7f63865632e4dfb651d6dd5125b5bb5d33b6806
