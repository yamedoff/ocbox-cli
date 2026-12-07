# CLI local state and protected credentials

## What it does

State is an area inside the CLI application, not a separate network service. LifecycleStore (on top of AtomicJsonStore) tracks the selected Session, Sessions, Sandboxes and Operations for the working folder; CredentialStore isolates bearer material. LocalStateStore is a similar per-project store exported for embedding; no command in this repository calls it. Separate locks keep concurrent processes from corrupting file state or reusing rotating credentials.

## Inside

- **Lifecycle store and atomic writes** (`src/lifecycle/atomic-json-store.ts`, `src/lifecycle/store.ts`, `src/lifecycle/schema.ts`): schema-validated project state written through a lock and an atomic replace.
- **Locks** (`src/state/exclusive-file-lock.ts`): ownership evidence, bounded waits and stale-lock recovery shared by lifecycle, sync and auth.
- **Platform paths** (`src/platform/paths.ts`): per-OS state, cache and credential directories, including the "no safe folder" case.
- **Credentials** (`src/credentials/`, `src/auth/metadata.ts`): protected-file bearer storage with POSIX and Windows ACL checks, and non-secret auth metadata.

Local records validate their schema and project identity before use. Atomic replacement writes a completed file before changing the visible destination. ExclusiveFileLock uses ownership evidence and bounded stale-lock recovery. Auth uses an outer `auth.state.lock` and inner store locks in a fixed order.

Hosted lifecycle state is selected by the token subject: login writes the subject it read from `/v1/me` into `auth.json`, and every hosted command resolves a hash-named account directory from it. The first account to resolve claims the shared `lifecycle/` directory once, moving it under the account directory; a claim that cannot complete fails closed rather than falling back. A command whose subject is unknown (no cached subject and `/v1/me` unreachable) refuses with `UnconfirmedAccountError` instead of writing to the shared root, so an offline first command cannot leave a box record the next account would inherit. HostedOAuthCredentialStore selects an available OS adapter or the protected-file fallback before an operation; the default runtime wires the fallback. POSIX protection and Windows ACL verification enforce user-only access; an unsafe path or unprovable protection fails rather than returning usable credentials.

## Data it keeps

Configuration/state: selected Session, login-scoped local-to-hosted mappings and pending operations (`accounts/<subject-hash>/lifecycle/<project>.json` for a hosted login; the shared `lifecycle/<project>.json` is moved there by the first claim), operation checkpoints (`ocbox-operation-checkpoints.json`), sync baselines (`sync/<project>/<session>/baseline/<root-hash>/`, one per local root), fake-provider state (`providers/fake.json`) and Codex manifests (`agents/codex/`). A hosted mapping may retain both the CLI-local execution id and the hosted id used on the wire. Secret store: access/refresh material. Auth metadata contains only identity/binding/expiry facts, including the cached `/v1/me` subject.

The CAS sync path stores unsigned pending/success pages and source blobs under `sync/<project>/<session>/cas/<scope-hash>/`, bound to API/hosted Session/local root. Capability URLs are never persisted, and the state subtree is excluded before scanning. Its writers request 0600 files and 0700 directories but do not use the credential store's Windows ACL verification or the AtomicJsonStore fsync protocol. None of these is a copy of the server database.

## States

For lifecycle/auth JSON: unlocked → lock acquired → validated read/update → atomic replacement → lock released. CAS writes happen under the Session sync lock through their own rename-based writer. Auth generations rotate under the shared gate. Corrupt or unsafe records are refused or quarantined according to the store; they are not silently treated as an empty valid project.

## Limits and config

State-directory flags/environment choose where machine state lives. Credential storage has its own platform directory. Lock waits are bounded (5 s, polling every 25 ms, taking over a lock older than 30 s whose process is gone) and cancellable; the auth-state lock gets a brief second acquisition attempt before it reports a retryable conflict. Credential schemas bound token strings and validate account/provider identity before selecting the store.

## When it fails

Lock conflict, cancellation, schema corruption, stale generation and protection failure have typed errors. Logout and login rollback report failed cleanup. The deprecated Local state map record preserves earlier human notes while active code entries point to the CLI state area.

## Code evidence

Atomic JSON/locks: `src/lifecycle/atomic-json-store.ts:56–221` (`AtomicJsonStore`), `src/state/exclusive-file-lock.ts:75–80,89–308` (`replaceFileAtomically` and `ExclusiveFileLock`). Credential protection: `src/credentials/protected-file.ts:196–256`; hosted mapping scope: `src/providers/ocbox/factory.ts:59–170` (`createOcboxProvider`); account directory selection and the shared-state claim: `src/cli/runtime.ts:281–347`, `src/lifecycle/account-claim.ts:1–416` (`claimSharedLifecycleState` at 266–313), `src/auth/identity.ts:58–88`; CAS state: `src/sync/cas-push.ts:65–94` (`CasStatePaths` and `casStatePaths`), `src/sync/cas-snapshot.ts:37–81`; per-root baseline: `src/sync/baseline-store.ts:49–169`.

Verified against yamedoff/ocbox-cli @ 75b1f1c0da8296ca0bbef33956a84b71fbbb7466
