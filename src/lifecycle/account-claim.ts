import { constants as fsConstants } from 'node:fs'
import { chmod, copyFile, cp, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { AtomicJsonStore } from './atomic-json-store.js'
import { ExclusiveFileLock } from '../state/exclusive-file-lock.js'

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
 * the shared root holds unclaimed state. A marker in the shared root records
 * which account took it, so a second account that signs in later starts empty
 * instead of inheriting the first account's sessions.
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
 */
export async function moveIntoAccountDirectory(source: string, destination: string): Promise<void> {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
  try {
    await rename(source, destination)
    return
  } catch (error) {
    if (errorCode(error) !== 'EXDEV') throw error
  }
  const sourceStat = await stat(source)
  const temporary = `${destination}.claim.${process.pid}.${Math.random().toString(16).slice(2)}`
  try {
    if (sourceStat.isDirectory()) {
      await cp(source, temporary, { errorOnExist: true, force: false, recursive: true })
    } else {
      await copyFile(source, temporary, fsConstants.COPYFILE_EXCL)
      if (process.platform !== 'win32') await chmod(temporary, 0o600)
      const copied = await stat(temporary)
      if (copied.size !== sourceStat.size) throw new Error('Size mismatch after cross-device copy')
    }
    await rename(temporary, destination)
  } catch (error) {
    await rm(temporary, { force: true, recursive: true }).catch(() => {})
    throw error
  }
  await rm(source, { recursive: true, force: true })
}

export interface ClaimOutcome {
  readonly kind: 'claimed' | 'skipped' | 'fallback'
  /** Why the claim was skipped or fell back; safe to put in a debug line. */
  readonly reason?: string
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
  // sessions. Answer without taking a lock, so a read-only command on a fresh
  // install never creates a lock file just to learn there is nothing to claim.
  if (await exists(join(accountDirectory, 'lifecycle'))) {
    return { kind: 'skipped', reason: 'account directory already has state' }
  }
  // A fresh install has no shared sessions to claim and no marker; answer
  // without a lock, so no lock file is created just to find an empty root.
  if (
    !(await exists(join(stateDirectory, 'lifecycle'))) &&
    !(await exists(claimMarkerPath(stateDirectory)))
  ) {
    return { kind: 'skipped', reason: 'shared state is empty' }
  }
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
    return { kind: 'fallback', reason: errorCode(error) ?? 'claim failed' }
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
  if (movable.length === 0) return { kind: 'skipped', reason: 'shared state is empty' }

  // Move first, marker last. `lifecycle` is the only entry today, so a move
  // that succeeds leaves the account directory populated and every later run
  // sees the state as claimed. A move that fails leaves the shared root intact,
  // no marker behind, and the caller reading the shared root for this run, so
  // the sessions are never hidden. A crash after the account directory is
  // populated but before the marker is written is caught by the account
  // directory check at the top on the next run.
  for (const entry of movable) {
    await moveIntoAccountDirectory(join(stateDirectory, entry), join(accountDirectory, entry))
  }
  // The state already moved, so a marker that cannot be written must not turn
  // this into a fallback read (the shared root no longer has the sessions). It
  // is best-effort bookkeeping for a later second account; with `lifecycle`
  // gone from the shared root that account's claim finds nothing to move.
  try {
    await writeClaimMarker(stateDirectory, owner, options.now ?? Date.now)
    return { kind: 'claimed' }
  } catch {
    return { kind: 'claimed', reason: 'claim marker not written' }
  }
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
