# Architecture-map refresh audit

This file records the last full rebuild of `map.json` and the guides at a fixed commit. It is a local, offline source reading, not deployed-product or installed-agent acceptance.

## Result at `cc1dace17f122022f48ff912edbbc2ae5e8305ab`

- Map: 4 buildings (1 application, 2 outside systems/callers, 1 deprecated historical grouping), 38 connections, 363 code entries, 46 journeys, 8 guides.
- `node tools/map/cli.mjs check`: 0 errors, 4 documented warnings (below).
- `git diff --check`: clean.
- All 10 `tools/map/dependencies.test.mjs` tests pass.
- Every code entry's `lines` were re-anchored to the symbol's definition at this commit; one remaining anchor warning is a checker limitation, described below.
- No building or journey id was renamed. Six code ids and four connection ids were removed: four code ids and the four connections described the legacy hosted upload path, which no longer exists in the code, and two duplicate code entries were folded into the entries that already covered the same definitions (see "Dropped ids").

## What changed in this refresh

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
4. `other`: `codexDoctor` is anchored at 1329 and runs to 1571, but the checker's anchor stops at line 1329 because the declaration's inline object return type spans lines before the body opens. The map keeps the full body; the anchor cannot express it.

## Application findings left unchanged

Source-verified limits, not live reproductions: the CAS state/cache writers request private modes but do not perform the credential store's Windows ACL verification or fsync; the event collector's fallback tail drain is best-effort, so a terminal result is not proof that every output event was recovered; hosted `sync recover` is refused because a hosted box keeps no local transfer journal.

Verified against yamedoff/ocbox-cli @ cc1dace17f122022f48ff912edbbc2ae5e8305ab
