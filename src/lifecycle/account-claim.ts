import { randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, copyFile, cp, mkdir, readFile, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { newRequestId } from '../auth/errors.js'
import { OcboxError } from '../errors/index.js'
import { ExclusiveFileLock, replaceFileAtomically } from '../state/exclusive-file-lock.js'
import { AtomicJsonStore } from './atomic-json-store.js'

/**
 * What lives in the shared state root `<state>`, and which entries follow the
 * account directory.
 *
 * Per account, and moved by the claim:
 *
 *   - `lifecycle/<projectId>.json`   sessions, sandboxes, Operations, and the
 *     hosted mappings. This is the only entry `resolveAccountStateDirectory`
 *     governs: `LifecycleStore` receives the resolved directory
 *     (`src/lifecycle/store.ts:18`), and `LifecycleService` binds that same
 *     store to the provider (`src/lifecycle/service.ts:1160`), so the hosted
 *     mappings of these sessions live here too.
 *
 *     Every reader of the shared `lifecycle/` must take the resolved account
 *     directory, or it silently reads a directory the claim has already
 *     emptied:
 *
 *       - `createLifecycleService` and `LifecycleStore` through
 *         `resolveAccountStateDirectory` (`src/cli/runtime.ts:300`,
 *         `src/lifecycle/store.ts:18`) and its callers `exec`
 *         (`src/commands/exec.ts:92`), `sync` (`src/sync/command.ts:38`), and
 *         `resolveHostedSessionRef` (`src/hosted/session-ref.ts:37`)
 *       - `resolveSessionSelection` -> `lifecycleStateFile`, the Codex
 *         adapter's read of the selected Session (`src/agents/codex/io.ts:73,
 *         127`), reached from `agent setup` (`src/commands/agent/setup.ts:73`)
 *         and `agent doctor` (`src/commands/agent/doctor.ts:65`). Both commands
 *         pass the same `resolveAccountStateDirectory` result as the lifecycle
 *         commands.
 *
 *     A new reader belongs in this list and must take the account directory.
 *
 * Not account-scoped, and left in place:
 *
 *   - `auth.json`            machine-level auth metadata, one login (`src/auth/runtime.ts:188`)
 *   - `auth.state.lock`      the cross-process login/refresh gate (`src/auth/session-gate.ts:46`)
 *   - `auth-failures.json`   local diagnostics, no account data (`src/auth/diagnostics.ts:37`)
 *   - `credentials/`         the OS credential slot, one login (`src/platform/paths.ts:101`)
 *   - `agents/`              adapter ownership manifests, a host installation
 *                            (`src/agents/codex/paths.ts:105`, `src/commands/agent/setup.ts:52`)
 *   - `warm/`                the warm-daemon connection file, keyed by the
 *                            socket path built from the shared state directory
 *                            (`src/warm/paths.ts:79`); moving it would leave the
 *                            daemon unable to find its own connection file
 *   - `providers/`           fake-provider state. `createRegistry` builds the
 *                            fake provider with `stateDirectory`, the shared
 *                            root, on every command (`src/cli/runtime.ts:200`),
 *                            so this state is not scoped to an account
 *   - `ocbox-operation-checkpoints.json`
 *                            restart checkpoints, keyed by Operation ID.
 *                            `createLifecycleService` builds the provider
 *                            through `createRegistry` with the shared root and
 *                            does not pass the account directory
 *                            (`src/cli/runtime.ts:322`), so every account
 *                            resolves its checkpoints there by Operation ID;
 *                            moving it would hide them from the restart path
 *   - `sync/<projectId>/…`   `resolveSyncContext` passes the shared root, not
 *                            the account directory, as `stateDirectory`
 *                            (`src/sync/command.ts:37,89`), so sync baselines
 *                            and CAS state are read there by every account
 *
 * The claim runs once, when an account directory has no lifecycle state yet and
 * the shared root holds unclaimed state, and it also runs on a fresh install
 * where there is nothing to move. A marker in the shared root records which
 * account resolved first, so a second account that signs in later starts empty
 * instead of inheriting the first account's sessions, and an unknown-subject
 * run fails closed instead of writing to the shared root, whether or not the
 * root already has an owner: a box record written there before the first
 * marker would be inherited by whichever account claims the folder next.
 */

/**
 * The shared-root entries the claim moves into the account directory. Only
 * `lifecycle/` is account-scoped today; the other state under `<state>` is
 * read and written at the shared root by commands that do not take the account
 * directory, so moving it would make it disappear from those readers. This list
 * is the one place to extend if a reader starts taking the account directory.
 */
export const CLAIMABLE_ENTRIES = ['lifecycle'] as const

const ClaimMarkerSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** The account directory key (`sha256(subject)` truncated), never the subject. */
  owner: z.string().regex(/^[0-9a-f]{32}$/),
  claimedAt: z.string().datetime({ offset: true }),
})

export type ClaimMarker = z.infer<typeof ClaimMarkerSchema>

export const CLAIM_MARKER_FILENAME = 'claimed.json'

export function claimMarkerPath(stateDirectory: string): string {
  return join(stateDirectory, 'accounts', CLAIM_MARKER_FILENAME)
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error
    ? String(error.code)
    : undefined
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    // ENOTDIR: a path component is a file, so this path cannot exist. Treating
    // it as absent lets the claim's own move fail and fall back to the shared
    // root with a reason, instead of throwing out of the existence probes.
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return false
    throw error
  }
}

/**
 * Moves one entry into the account directory without losing it on a crash.
 *
 * Node's `fs.rename` overwrites an existing destination ("In the case that
 * `newPath` already exists, it will be overwritten",
 * https://nodejs.org/api/fs.html#fsrenameoldpath-newpath-callback), and POSIX
 * `rename(2)` is atomic within one filesystem. On Linux the account directory
 * is created beneath the shared root, so the two always share a filesystem and
 * the rename is atomic; macOS has the same single-volume arrangement for a
 * state directory under one volume; and Windows `MoveFileEx` replacement
 * (what `rename` calls) replaces the destination within one volume too.
 *
 * A rename across devices fails with `EXDEV`, which Node does not fall back to
 * a copy (https://nodejs.org/api/fs.html#fspromisesrenameoldpath-newpath). That
 * happens only when the account directory is on another mount, for example a
 * symlinked subdirectory of the state root. There the entry is copied to a
 * unique temporary beside the destination and renamed into place; only after
 * that rename succeeds is the source removed, so a crash leaves either the
 * original or a complete copy, never a partial file under the destination
 * name. A file copy is verified by its size before the source is removed; a
 * directory copy is `fs.cp` and its completion is the rename's success.
 *
 * On Windows a destination directory can be held open briefly by an antivirus
 * scanner or an indexer, and `MoveFileEx` then fails with `EPERM`, `EBUSY` or
 * `EACCES` (https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-movefileexw).
 * The move therefore uses the same bounded retry as `replaceFileAtomically`
 * (`src/state/exclusive-file-lock.ts:57`), for both the direct rename and the
 * EXDEV copy's final rename: atomic replacement, retried, never delete-and-move.
 */
export async function moveIntoAccountDirectory(source: string, destination: string): Promise<void> {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
  try {
    await replaceFileAtomically(source, destination)
    return
  } catch (error) {
    if (errorCode(error) !== 'EXDEV') throw error
  }
  const sourceStat = await stat(source)
  const temporary = `${destination}.claim.${process.pid}.${randomUUID()}`
  try {
    if (sourceStat.isDirectory()) {
      await cp(source, temporary, { errorOnExist: true, force: false, recursive: true })
    } else {
      await copyFile(source, temporary, fsConstants.COPYFILE_EXCL)
      if (process.platform !== 'win32') await chmod(temporary, 0o600)
      const copied = await stat(temporary)
      if (copied.size !== sourceStat.size) throw new Error('Size mismatch after cross-device copy')
    }
    await replaceFileAtomically(temporary, destination)
  } catch (error) {
    await rm(temporary, { force: true, recursive: true }).catch(() => {})
    throw error
  }
  await rm(source, { recursive: true, force: true })
}

export interface ClaimOutcome {
  readonly kind: 'claimed' | 'skipped' | 'failed'
  /**
   * Why the claim was skipped or failed, or that it only wrote the marker; an
   * error code or a short marker, safe to put in a debug line. The typed claim
   * error carries its own fixed `reasonCode`, not this value.
   */
  readonly reason?: string
}

/**
 * The claim could not finish, so this run has no account directory it can
 * trust. The caller must fail closed rather than read or write the shared
 * root: after a partial claim the shared root may be missing the sessions,
 * and state written there now would never be associated with an account.
 */
export class AccountStateClaimError extends OcboxError {
  constructor() {
    super({
      code: 'OPERATION_CONFLICT',
      message:
        "Could not move this machine's saved box list into your account's folder; no state was changed",
      requestId: newRequestId(),
      details: {
        reasonCode: 'account_state_claim_failed',
        // A claim failure is a local filesystem problem (a permissions refusal,
        // a full or read-only disk, a path that is not a directory — including
        // a folder sitting where the marker file belongs), so the next step
        // points at the state folder rather than at login: logging in again
        // would attempt the same move against the same folder.
        nextStep:
          "Check that the state folder's `accounts` subfolder can be created and written by your user account, that nothing is in the way (such as a folder named `claimed.json`), and that the disk has free space, then retry the command.",
      },
    })
    this.name = 'AccountStateClaimError'
  }
}

/**
 * The claim could not name the signed-in account's folder, and a box record is
 * not something a later claim could ever attribute to an account. Reading the
 * shared root would show someone else's sessions, and writing there would strand
 * the record where the next account to claim the folder would inherit it, so
 * the run fails closed with a next step that can actually confirm the account.
 */
export class UnconfirmedAccountError extends OcboxError {
  constructor() {
    super({
      code: 'PROVIDER_UNAVAILABLE',
      message:
        'Could not confirm the signed-in account, and this machine’s saved boxes cannot be attributed to an account yet',
      requestId: newRequestId(),
      details: {
        reasonCode: 'account_state_unconfirmed',
        // Both remedies can name the account: a retry reaches `/v1/me` (or
        // the cached subject) once the network is back, and a fresh login
        // re-reads the identity with the new token, so a subject is committed
        // then. A login that again commits without a subject (offline) still
        // logs the user in; the retry is what writes the marker.
        nextStep:
          'Check your connection and retry; if it keeps failing, run `ocbox auth logout` then `ocbox auth login`.',
      },
    })
    this.name = 'UnconfirmedAccountError'
  }
}

export class ClaimConflictError extends Error {
  constructor() {
    super('Another process is claiming the shared session state')
    this.name = 'ClaimConflictError'
  }
}

export interface ClaimSharedStateOptions {
  /** The resolved shared root that may still hold the legacy state. */
  readonly stateDirectory: string
  /** The resolved account directory the caller is about to read. */
  readonly accountDirectory: string
  /** The account's key, `sha256(subject)[0:32]`; never the subject itself. */
  readonly owner: string
  /** Replaceable so a test can force the failure path. */
  readonly now?: () => number
  readonly lock?: ExclusiveFileLock
}

export async function claimSharedLifecycleState(
  options: ClaimSharedStateOptions,
): Promise<ClaimOutcome> {
  const { stateDirectory, accountDirectory, owner } = options
  // The common case after the first run: the account already holds its
  // sessions. Answer without taking a lock, so a later command never creates
  // a lock file just to learn there is nothing to claim. (A fresh install does
  // take the lock below to write the marker.)
  if (await exists(join(accountDirectory, 'lifecycle'))) {
    return { kind: 'skipped', reason: 'account directory already has state' }
  }
  // A marker owned by another account settles this run without the lock: the
  // shared state belongs to that account, and this one must never claim it.
  // Checking before the lock keeps a second account's commands from waiting on
  // (or creating) a lock that only matters to the owner.
  const marker = await readClaimMarker(stateDirectory)
  if (marker !== null && marker.owner !== owner) {
    return { kind: 'skipped', reason: 'shared state was claimed by another account' }
  }
  // This account already marked the root and there is nothing left in it:
  // answer without a lock, so a later command does not create one.
  if (marker !== null && !(await exists(join(stateDirectory, 'lifecycle')))) {
    return { kind: 'skipped', reason: 'shared state is empty' }
  }
  // Everything else — including a fresh install with nothing to move — runs
  // under the lock, so the first account to resolve writes the marker exactly
  // once, and a second account that resolves at the same time sees the marker
  // and starts empty instead of inheriting the shared state.
  //
  // One claim at a time, across processes: the same `ExclusiveFileLock` the
  // auth gate and the lifecycle stores use. The lock lives in the shared root,
  // not under `accounts/`, so creating it cannot pre-create the account tree.
  const lock =
    options.lock ??
    new ExclusiveFileLock({
      createTimeoutError: () => new ClaimConflictError(),
      createCancelledError: () => new ClaimConflictError(),
    })
  try {
    return await lock.withLock(join(stateDirectory, 'account-claim.lock'), undefined, async () =>
      claimUnderLock(options),
    )
  } catch (error) {
    // A failed claim is not a reason to read the shared root: once the account
    // directory is known, only that directory may be read or written.
    return { kind: 'failed', reason: errorCode(error) ?? 'claim failed' }
  }
}

async function claimUnderLock(options: ClaimSharedStateOptions): Promise<ClaimOutcome> {
  const { stateDirectory, accountDirectory, owner } = options
  const marker = await readClaimMarker(stateDirectory)
  if (marker !== null && marker.owner !== owner) {
    return { kind: 'skipped', reason: 'shared state was claimed by another account' }
  }
  // A populated account `lifecycle/` means this account already holds its
  // sessions: either a previous run finished, or a crash fell between the move
  // and the marker write. Either way there is nothing left to claim, and no
  // merge is ever attempted.
  if (await exists(join(accountDirectory, 'lifecycle'))) {
    return { kind: 'skipped', reason: 'account directory already has state' }
  }
  const movable: string[] = []
  for (const entry of CLAIMABLE_ENTRIES) {
    if (await exists(join(stateDirectory, entry))) movable.push(entry)
  }
  // Move first, marker last. `lifecycle` is the only entry today, so a move
  // that succeeds leaves the account directory populated and every later run
  // sees the state as claimed. A move that fails leaves the shared root intact
  // with no marker behind, and the caller fails closed for this run instead of
  // reading or writing the shared root, so nothing new is stranded there. A
  // crash after the account directory is populated but before the marker is
  // written is caught by the account directory check at the top on the next
  // run.
  for (const entry of movable) {
    await moveIntoAccountDirectory(join(stateDirectory, entry), join(accountDirectory, entry))
  }
  // The marker is written even when there was nothing to move: it names the
  // account that resolved here first, so the shared root never stays unowned
  // after an account resolved on it. An unknown-subject run refuses the shared
  // root whether or not a marker exists, so no box record can be written there
  // and inherited by the next account to claim the folder.
  const moved = movable.length > 0
  try {
    await writeClaimMarker(stateDirectory, owner, options.now ?? Date.now)
  } catch (firstError) {
    // A failed marker write leaves the folder unowned, which is exactly the
    // window this marker exists to close. One retry covers a transient refusal
    // (a scanner or indexer holding the file open on Windows, for example);
    // `writeClaimMarker` is idempotent, so a second attempt can only name the
    // same owner with a later timestamp.
    try {
      await writeClaimMarker(stateDirectory, owner, options.now ?? Date.now)
    } catch {
      if (!moved) {
        // Nothing moved and the folder is still unowned. Fail closed: the
        // shared root is intact, so a later run can retry the whole claim, and
        // this run must not carry on as the account that owns it.
        return {
          kind: 'failed',
          reason: `claim marker not written: ${errorCode(firstError) ?? 'write failed'}`,
        }
      }
      // The state already moved, so a marker that cannot be written must not
      // turn this into a shared-root read (the shared root no longer has the
      // sessions). It is best-effort bookkeeping for a later second account;
      // with `lifecycle` gone from the shared root that account's claim finds
      // nothing to move.
      return { kind: 'claimed', reason: 'claim marker not written' }
    }
  }
  // A fresh install moves nothing but still claims the folder: the marker is
  // what names it, so the outcome says so and the trace reports the marker
  // being written instead of a skip that never touched the shared root.
  return moved ? { kind: 'claimed' } : { kind: 'claimed', reason: 'claim marker written' }
}

/**
 * Reads the claim marker with a plain read rather than through
 * `AtomicJsonStore`: the claim already holds its own cross-process lock, and
 * the store's lock would nest a second lock inside it. A marker that cannot be
 * parsed is treated as absent so a corrupt marker can never permanently hide
 * the shared sessions.
 */
async function readClaimMarker(stateDirectory: string): Promise<ClaimMarker | null> {
  try {
    const parsed = ClaimMarkerSchema.safeParse(
      JSON.parse(await readFile(claimMarkerPath(stateDirectory), 'utf8')),
    )
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

async function writeClaimMarker(
  stateDirectory: string,
  owner: string,
  now: () => number,
): Promise<void> {
  const marker: ClaimMarker = {
    claimedAt: new Date(now()).toISOString(),
    owner,
    schemaVersion: 1,
  }
  const store = new AtomicJsonStore(claimMarkerPath(stateDirectory), ClaimMarkerSchema)
  await store.update(
    () => marker,
    () => marker,
  )
}
