import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { newRequestId } from '../auth/errors.js'
import { OcboxError } from '../errors/index.js'
import { hasHostLocalPath } from '../security/route-path.js'
import { CAS_OWNED_MANIFEST_NAME } from './cas-contract.js'
import type { ExclusionReason } from './exclusions.js'
import { type LoadedIgnoreRules, sourceExclusionForPath } from './ignore-rules.js'
import { hostFoldsCase, OCB_OWNED_MANIFEST_PATH, OCB_STATE_DIRECTORY_PATH } from './manifest.js'
import { ManifestPathError, type ManifestPath, normalizeManifestPath } from './path-policy.js'

/** The wire cap `source_push_files` enforces on one request (the MCP tool's own). */
export const PUSH_FILES_MAX_FILES = 200
/** The decoded-byte cap `source_push_files` enforces on one request. */
export const PUSH_FILES_MAX_DECODED_BYTES = 2 * 1024 * 1024

/** One file of a one-call push: a safe relative path, base64 bytes and a mode. */
export interface PushFile {
  readonly path: string
  /** Base64 of the file's raw bytes, exactly as the wire carries them. */
  readonly content: string
  /** 420 (0644) or 493 (0755); omitted leaves the server's default. */
  readonly mode?: 420 | 493
}

export interface LocalPushFiles {
  readonly files: readonly PushFile[]
  /** The whole decoded size of the request, in bytes. */
  readonly decodedBytes: number
}

function invalid(message: string): OcboxError {
  return new OcboxError({ code: 'CONFIG_INVALID', message, requestId: newRequestId() })
}

/**
 * The exclusion reason a listed path carries, in the words the sync engine
 * uses: the built-in exclusions (secrets, key material, VCS metadata, dependency
 * and build caches, credential stores) and the user rules from `.gitignore`,
 * `.opencloudboxignore` and the CLI patterns. The same rules the normal push
 * applies to the workspace tree apply here, so a one-call push can never carry
 * a file the workspace push would leave behind.
 */
function exclusionReasonLabel(reason: ExclusionReason): string {
  switch (reason) {
    case 'build-cache':
      return 'build output'
    case 'dependency-cache':
      return 'dependency cache'
    case 'git-metadata':
      return 'git metadata'
    case 'key-material':
      return 'key material'
    case 'os-or-browser-store':
      return 'OS or browser store'
    case 'provider-credential-store':
      return 'credential store'
    case 'secret-environment':
      return 'environment secret'
    case 'user-rule':
      return 'ignore rule'
  }
}

/** Whether `candidate` is `root` itself or lies below it, after link resolution. */
function insideRoot(root: string, candidate: string): boolean {
  const path = relative(root, candidate)
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path))
}

/**
 * The workspace push's exact-path exclusions, which sit outside user-rule
 * precedence: the sync state directory (with everything under it) and the CAS
 * owned-tree manifest. The same constants the workspace push passes to
 * `scanSourceManifest`, so the two lanes cannot drift apart. `stateRelative`
 * is the resolved state directory's path under `root`, when it lies inside the
 * project: the workspace push excludes it (`cas-push.ts`), so `--state-dir`
 * pointed into the project does not make the one-call lane send it either.
 */
function alwaysExcluded(
  stateRelative: ManifestPath | undefined,
): readonly { readonly path: string; readonly label: string }[] {
  return [
    { path: OCB_STATE_DIRECTORY_PATH, label: 'sync state' },
    { path: OCB_OWNED_MANIFEST_PATH, label: 'sync ownership record' },
    ...(stateRelative === undefined ? [] : [{ path: stateRelative, label: 'sync state' }]),
  ]
}

/**
 * The exact-path rule a listed path is always left behind under, in the user's
 * words. These are exact paths outside user-rule precedence, so the refusal
 * names the path rule itself rather than an `ExclusionReason` a user rule could
 * override. The owned-tree manifest is refused as a segment at any depth, which
 * is the wire contract's rule (`cas-contract.ts`): a nested copy of the record
 * is not source content either, and on a case-folding host a differently-cased
 * spelling opens the same entry, so it is refused there as well. The state
 * directory is compared the same way for the same reason.
 */
function alwaysExcludedRefusal(
  path: ManifestPath,
  exclusions: readonly { readonly path: string; readonly label: string }[],
): string | undefined {
  const fold = hostFoldsCase()
  const segments = path.split('/')
  if (
    segments.some((segment) =>
      fold
        ? segment.toLowerCase() === CAS_OWNED_MANIFEST_NAME
        : segment === CAS_OWNED_MANIFEST_NAME,
    )
  ) {
    return 'sync ownership record'
  }
  const folded = fold ? path.toLowerCase() : path
  return exclusions.find((entry) => {
    if (entry.path === OCB_OWNED_MANIFEST_PATH) return false
    const excluded = fold ? entry.path.toLowerCase() : entry.path
    return folded === excluded || folded.startsWith(`${excluded}/`)
  })?.label
}

/**
 * A path as a message may carry it. `OcboxError` refuses a message that names
 * a host-local path, and an absolute or drive-shaped `--files` argument is a
 * host path by construction, so interpolating it turned the refusal into an
 * internal schema error. A host path is shown as the `--files` argument it
 * was, with its leading separators/drive letter folded into one `[path]` word,
 * so the message still says which argument was refused without carrying it.
 */
function displayPath(raw: string): string {
  return hasHostLocalPath(raw) ? '[path]' : raw
}

/**
 * The first ancestor of `relativePath` that is a symlink, looking at the raw
 * on-disk names between `root` and the file. The workspace scan refuses a
 * symlink entry and never descends through one, so a file reached through a
 * symlinked directory is refused here too, even when the link points back
 * inside the root. The file's own entry is not part of the walk: `lstat` of a
 * symlink is not a regular file and the caller already refused it. A parent
 * that vanishes before this read is a race, not a link; the realpath check
 * that follows refuses it with the race refusal.
 */
async function symlinkedAncestor(root: string, relativePath: string): Promise<string | undefined> {
  const segments = relativePath.split('/')
  for (let depth = 1; depth < segments.length; depth += 1) {
    const prefix = segments.slice(0, depth).join('/')
    const stats = await lstat(join(root, ...segments.slice(0, depth))).catch(() => null)
    if (stats?.isSymbolicLink() === true) return prefix
  }
  return undefined
}

/**
 * The open flags the stable read uses. POSIX hosts open with `O_NOFOLLOW`, so a
 * path whose final segment was swapped for a symlink between the `lstat` and
 * the read fails with `ELOOP` instead of following the link; the earlier
 * `lstat` still distinguishes "a symlink was given" from "the path changed".
 * `O_NONBLOCK` keeps a FIFO swapped in for the file from blocking the open
 * forever: the open returns at once and the `isFile()` check on the handle
 * refuses it, where a blocking open would hang. On a regular file the flag is
 * inert. Windows has no `O_NOFOLLOW`, so the flags there are plain read-only:
 * the path is covered by the `lstat` check, the handle's `dev`/`ino`/`size`
 * comparison against that `lstat`, and the path comparison, which together
 * refuse a swapped file without reading past the expected identity. Its `ino`
 * is the file index NTFS assigns, so the comparison still tells two files
 * apart.
 */
function openFlags(): number {
  if (process.platform === 'win32') return constants.O_RDONLY
  let flags = constants.O_RDONLY
  if (constants.O_NOFOLLOW !== undefined) flags |= constants.O_NOFOLLOW
  if (constants.O_NONBLOCK !== undefined) flags |= constants.O_NONBLOCK
  return flags
}

/**
 * True when `candidate` is `root` or lies below it and is not `root` itself.
 * A path equal to the root is refused too: the file lives under the root, never
 * at it.
 */
function insideRootNotEqual(root: string, candidate: string): boolean {
  return candidate !== root && insideRoot(root, candidate)
}

/**
 * Reads one local path given on the command line into the wire's file list.
 * The path must be a regular file under `root`; its source-relative path is
 * validated with the same path policy the sync engine uses, so the server
 * never receives a path the CLI itself would refuse.
 *
 * The link rule is the workspace scan's (`manifest.ts`): a symlink entry and
 * any child reached through a symlinked parent are refused, and the file's
 * real path must stay inside the root's real path. Without the realpath check
 * `outdir-link -> /outside` plus `--files outdir-link/leak.txt` would read and
 * send a file outside the project; without the ancestor walk a link pointing
 * back inside would be sent although the scan leaves it behind. Both checks
 * run before the file is read.
 *
 * The read itself is the workspace push's stable read (`manifest.ts`,
 * `cas-snapshot.ts`): the file is opened once and every check — identity
 * against the earlier `lstat`, the root boundary, the size and the digest — is
 * made on that one handle, so a parent swapped for a symlink (or a FIFO
 * substituted for the file) between the checks and the read cannot make the
 * bytes sent differ from the bytes checked. Any mismatch refuses with a named
 * rule, and nothing is sent.
 */
async function fileFromPath(
  root: string,
  path: string,
  rules: LoadedIgnoreRules | undefined,
  stateRelative: ManifestPath | undefined,
): Promise<PushFile> {
  const absolute = join(root, path)
  const shownPath = displayPath(path)
  let stats: Awaited<ReturnType<typeof lstat>>
  try {
    stats = await lstat(absolute)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw invalid(`Source file not found under the local root: ${shownPath}`)
    }
    throw invalid('A source file could not be read')
  }
  // A symlink is refused rather than followed: the wire carries regular bytes.
  if (!stats.isFile()) throw invalid(`Source push accepts regular files only: ${shownPath}`)
  const relativePath = relative(root, absolute).split(sep).join('/')
  let safePath: ManifestPath
  try {
    safePath = normalizeManifestPath(relativePath)
  } catch (error) {
    // The raw argument, not the root-relative form, so the user can find the
    // argument they typed; a host path in it is shown as `[path]`.
    if (error instanceof ManifestPathError) {
      throw invalid(`Source push refuses an unsafe path (${error.code}): ${shownPath}`)
    }
    throw invalid('A source file path is invalid')
  }
  // The workspace push excludes these exact paths before any user rule runs,
  // so the one-call push refuses them too, with no override and the same
  // named reason and next step as the other refusals. The state directory's
  // resolved location stands beside the built-in `.ocb` path, because a
  // `--state-dir` inside the project is excluded by the workspace lane too.
  const exclusions = alwaysExcluded(stateRelative)
  const excludedAs = alwaysExcludedRefusal(safePath, exclusions)
  if (excludedAs !== undefined) {
    throw new OcboxError({
      code: 'CONFIG_INVALID',
      message: `Source push refuses ${safePath}: the workspace push always excludes it as ${excludedAs}`,
      requestId: newRequestId(),
      details: {
        nextStep: 'ocbox sync push to send the workspace without the excluded material',
      },
    })
  }
  const linked = await symlinkedAncestor(root, relativePath)
  if (linked !== undefined) {
    throw new OcboxError({
      code: 'CONFIG_INVALID',
      message: `Source push refuses ${safePath}: it is reached through the symlink ${linked}`,
      requestId: newRequestId(),
      details: {
        nextStep: 'ocbox sync push to send the workspace without the linked path',
      },
    })
  }
  // Backstop for the check-then-read gap: a parent swapped for a symlink after
  // the walk above still cannot pull a file from outside the root. The check
  // runs on the open handle, so it describes the very bytes about to be read,
  // and on the path's own resolved location, which the walk above compared
  // before the handle existed. A swap that keeps the real path inside the root
  // changes nothing the scan would have sent. The whole path is resolved once
  // more here so an entry that vanished between the walk and the read is the
  // named race refusal, not a plain not-found.
  let canonicalRoot: string
  let resolved: string
  try {
    canonicalRoot = await realpath(root)
    resolved = await realpath(absolute)
  } catch {
    throw raced(safePath)
  }
  if (!insideRoot(canonicalRoot, resolved)) {
    throw new OcboxError({
      code: 'CONFIG_INVALID',
      message: `Source push refuses ${safePath}: it resolves outside the local root`,
      requestId: newRequestId(),
      details: {
        nextStep: 'ocbox sync push to send the workspace without the linked path',
      },
    })
  }
  let handle: Awaited<ReturnType<typeof open>>
  try {
    // `O_NOFOLLOW` (POSIX) refuses a final segment swapped for a symlink at
    // open time; the identity comparison below covers the rest.
    handle = await open(absolute, openFlags())
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // A symlink that appeared since the `lstat`: same refusal as one that was
    // there all along (ELOOP is what `O_NOFOLLOW` reports).
    if (code === 'ELOOP') {
      throw invalid(`Source push accepts regular files only: ${shownPath}`)
    }
    if (code === 'ENOENT') {
      throw invalid(`Source file not found under the local root: ${shownPath}`)
    }
    // The entry existed a moment ago; anything else that stops the open is a
    // filesystem race, refused rather than read.
    throw raced(safePath)
  }
  try {
    const opened = await handle.stat()
    // The `lstat` above proved this path was a regular file, so a handle that
    // is now a FIFO, device or directory was substituted between the two.
    if (!opened.isFile()) throw raced(safePath)
    // The handle must be the very entry the `lstat` saw: a swapped file (even a
    // regular one at the same path) has a different identity, and reading it
    // would send bytes the checks above never saw.
    if (opened.dev !== stats.dev || opened.ino !== stats.ino || opened.size !== stats.size) {
      throw raced(safePath)
    }
    // The handle's own path must still resolve inside the root. Where the host
    // can name an open handle's path (`/proc/self/fd`, Linux), the comparison
    // describes the handle, not a path re-resolved after the fact; elsewhere
    // the pre-open `realpath` of the same path plus the identity match above
    // are what prove the bytes are the root's file. The path comparison refuses
    // a handle that is the canonical root directory itself, which no regular
    // file can be.
    const resolved = (await handlePath(handle)) ?? (await realpath(absolute).catch(() => undefined))
    if (resolved === undefined) throw raced(safePath)
    if (!insideRootNotEqual(canonicalRoot, resolved)) {
      throw new OcboxError({
        code: 'CONFIG_INVALID',
        message: `Source push refuses ${safePath}: it resolves outside the local root`,
        requestId: newRequestId(),
        details: {
          nextStep: 'ocbox sync push to send the workspace without the linked path',
        },
      })
    }
    // Refuse a file that alone exceeds the request's aggregate cap before
    // reading it: the whole request is at most 2 MiB decoded, so a larger file
    // can never fit, and reading it first would buffer it for nothing. The
    // check reads the handle's own size, so a swapped file cannot slip past it.
    if (opened.size > PUSH_FILES_MAX_DECODED_BYTES) {
      throw invalid(
        `Source push accepts at most ${PUSH_FILES_MAX_DECODED_BYTES} decoded bytes per call`,
      )
    }
    const bytes = await handle.readFile()
    // The size and timestamps are re-read after the bytes: a file rewritten in
    // place while being read yields bytes that match neither check, and the
    // scan leaves such a file behind as a race instead of sending it.
    const after = await handle.stat()
    if (
      bytes.length !== opened.size ||
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs ||
      after.ctimeMs !== opened.ctimeMs
    ) {
      throw raced(safePath)
    }
    // The workspace push leaves this file behind, so the one-call push must not
    // carry it either. The refusal names the rule, so the user knows why, and
    // the next step, so they know what to run instead. There is no override:
    // an exclusion that a flag could switch off would not protect anything.
    // The folder is the raw on-disk path, because it locates the `.gitignore`
    // files that apply; the path itself is the normalized one the rules match.
    // The bytes are already read, but the check runs before they leave this
    // function, and a refusal returns no file.
    const rawFolder = relativePath.includes('/')
      ? relativePath.slice(0, relativePath.lastIndexOf('/'))
      : ''
    const reason = await sourceExclusionForPath(rules, rawFolder, safePath, false)
    if (reason !== null) {
      throw new OcboxError({
        code: 'CONFIG_INVALID',
        message: `Source push refuses ${safePath}: it is excluded as ${exclusionReasonLabel(reason)}`,
        requestId: newRequestId(),
        details: {
          exclusionReason: reason,
          nextStep: 'ocbox sync push to send the workspace without the excluded material',
        },
      })
    }
    return {
      path: safePath,
      content: bytes.toString('base64'),
      ...(stats.mode & 0o111 ? { mode: 493 as const } : { mode: 420 as const }),
    }
  } finally {
    await handle.close()
  }
}

/** The named refusal a changed entry gets, before any of its bytes leave. */
function raced(safePath: ManifestPath): OcboxError {
  return new OcboxError({
    code: 'CONFIG_INVALID',
    message: `Source push refuses ${safePath}: it changed while being read`,
    requestId: newRequestId(),
    details: { nextStep: 'retry the command once the local tree stops changing' },
  })
}

/**
 * The path an open handle names, when the host exposes it: Linux answers every
 * process with `/proc/self/fd/<fd>`, which the kernel resolves for the open
 * file itself, so it stays the right answer even after the path used to open it
 * was swapped. Other hosts return `undefined` and the caller falls back to a
 * path-based check.
 */
async function handlePath(handle: Awaited<ReturnType<typeof open>>): Promise<string | undefined> {
  if (process.platform !== 'linux') return undefined
  return realpath(`/proc/self/fd/${String(handle.fd)}`).catch(() => undefined)
}

/**
 * The resolved state directory's path under `root`, when it lies inside the
 * project, as the exact-path spelling the workspace push excludes; `undefined`
 * when the directory is outside the root (the usual case), the root itself, or
 * not an expressible source path. The workspace lane (`cas-push.ts`,
 * `service.ts`) computes the same string from the same pair, so a listed file
 * under an in-project `--state-dir` is refused here with the same rule there.
 */
function inProjectStatePath(root: string, stateDirectory: string): ManifestPath | undefined {
  const stateRelative = relative(root, stateDirectory).split(sep).join('/')
  if (stateRelative === '' || isAbsolute(stateRelative)) return undefined
  if (stateRelative === '..' || stateRelative.startsWith('../')) return undefined
  try {
    return normalizeManifestPath(stateRelative)
  } catch {
    return undefined
  }
}

/**
 * Builds the `source_push_files` body from local paths. Every path is read
 * once; the same caps the tool enforces (200 files, 2 MiB decoded) are checked
 * here, before the request, so an oversized push fails locally. The exclusion
 * rules of the workspace push apply to the listed paths as well, so a file the
 * normal push would leave behind is refused before anything is sent.
 */
export async function collectPushFiles(
  root: string,
  paths: readonly string[],
  rules?: LoadedIgnoreRules | undefined,
  stateDirectory?: string | undefined,
): Promise<LocalPushFiles> {
  if (paths.length === 0) throw invalid('Source push needs at least one file path')
  if (paths.length > PUSH_FILES_MAX_FILES) {
    throw invalid(`Source push accepts at most ${PUSH_FILES_MAX_FILES} files per call`)
  }
  // The one exact path a `--state-dir` inside the project adds to the
  // workspace push's exclusions, normalized the way a listed path is. The
  // state path is resolved rather than realpath'd: the lane must refuse it
  // even before the directory exists, and the resolved location is the same
  // in-project spelling the workspace lane compares (`cas-push.ts`).
  const stateRelative =
    stateDirectory === undefined ? undefined : inProjectStatePath(root, stateDirectory)
  const files: PushFile[] = []
  const seen = new Set<string>()
  let decodedBytes = 0
  for (const path of paths) {
    const file = await fileFromPath(root, path, rules, stateRelative)
    if (seen.has(file.path)) throw invalid(`Source push lists the same path twice: ${file.path}`)
    seen.add(file.path)
    decodedBytes += Buffer.byteLength(file.content, 'base64')
    if (decodedBytes > PUSH_FILES_MAX_DECODED_BYTES) {
      throw invalid(
        `Source push accepts at most ${PUSH_FILES_MAX_DECODED_BYTES} decoded bytes per call`,
      )
    }
    files.push(file)
  }
  return { files, decodedBytes }
}
