import { lstat, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { newRequestId } from '../auth/errors.js'
import { OcboxError } from '../errors/index.js'
import type { ExclusionReason } from './exclusions.js'
import { type LoadedIgnoreRules, sourceExclusionForPath } from './ignore-rules.js'
import { OCB_OWNED_MANIFEST_PATH, OCB_STATE_DIRECTORY_PATH } from './manifest.js'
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
 * `scanSourceManifest`, so the two lanes cannot drift apart.
 */
const ALWAYS_EXCLUDED: readonly { readonly path: string; readonly label: string }[] = [
  { path: OCB_STATE_DIRECTORY_PATH, label: 'sync state' },
  { path: OCB_OWNED_MANIFEST_PATH, label: 'sync ownership record' },
]

/**
 * The rule a listed path is always left behind under, in the user's words.
 * These are exact paths outside user-rule precedence, so the refusal names
 * the path rule itself rather than an `ExclusionReason` a user rule could
 * override.
 */
function alwaysExcludedLabel(path: ManifestPath): string | undefined {
  return ALWAYS_EXCLUDED.find((entry) => path === entry.path || path.startsWith(`${entry.path}/`))
    ?.label
}

/**
 * The first ancestor of `relativePath` that is a symlink, looking at the raw
 * on-disk names between `root` and the file. The workspace scan refuses a
 * symlink entry and never descends through one, so a file reached through a
 * symlinked directory is refused here too, even when the link points back
 * inside the root. The file's own entry is not part of the walk: `lstat` of a
 * symlink is not a regular file and the caller already refused it.
 */
async function symlinkedAncestor(root: string, relativePath: string): Promise<string | undefined> {
  const segments = relativePath.split('/')
  for (let depth = 1; depth < segments.length; depth += 1) {
    const prefix = segments.slice(0, depth).join('/')
    // A parent that vanished before this read is a race, not a link; the
    // realpath check below refuses it with the race refusal.
    const stats = await lstat(join(root, ...segments.slice(0, depth))).catch(() => null)
    if (stats?.isSymbolicLink() === true) return prefix
  }
  return undefined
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
 */
async function fileFromPath(
  root: string,
  path: string,
  rules: LoadedIgnoreRules | undefined,
): Promise<PushFile> {
  const absolute = join(root, path)
  let stats: Awaited<ReturnType<typeof lstat>>
  try {
    stats = await lstat(absolute)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw invalid(`Source file not found under the local root: ${path}`)
    }
    throw invalid('A source file could not be read')
  }
  // A symlink is refused rather than followed: the wire carries regular bytes.
  if (!stats.isFile()) throw invalid(`Source push accepts regular files only: ${path}`)
  const relativePath = relative(root, absolute).split(sep).join('/')
  let safePath: ManifestPath
  try {
    safePath = normalizeManifestPath(relativePath)
  } catch (error) {
    if (error instanceof ManifestPathError) {
      throw invalid(`Source push refuses an unsafe path (${error.code}): ${path}`)
    }
    throw invalid('A source file path is invalid')
  }
  // The workspace push excludes these exact paths before any user rule runs,
  // so the one-call push refuses them too, with no override and the same
  // named reason and next step as the other refusals.
  const alwaysExcluded = alwaysExcludedLabel(safePath)
  if (alwaysExcluded !== undefined) {
    throw new OcboxError({
      code: 'CONFIG_INVALID',
      message: `Source push refuses ${safePath}: the workspace push always excludes it as ${alwaysExcluded}`,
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
  // the walk above still cannot pull a file from outside the root, because the
  // real path is checked here, before the read. A swap that keeps the real
  // path inside the root changes nothing the scan would have sent.
  let canonicalRoot: string
  let resolved: string
  try {
    canonicalRoot = await realpath(root)
    resolved = await realpath(absolute)
  } catch {
    // The entry existed a moment ago; a path that vanishes between the two
    // reads is a filesystem race, refused rather than read.
    throw new OcboxError({
      code: 'CONFIG_INVALID',
      message: `Source push refuses ${safePath}: it changed while being read`,
      requestId: newRequestId(),
      details: { nextStep: 'retry the command once the local tree stops changing' },
    })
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
  // The workspace push leaves this file behind, so the one-call push must not
  // carry it either. The refusal names the rule, so the user knows why, and
  // the next step, so they know what to run instead. There is no override:
  // an exclusion that a flag could switch off would not protect anything.
  // The folder is the raw on-disk path, because it locates the `.gitignore`
  // files that apply; the path itself is the normalized one the rules match.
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
  const bytes = await readFile(absolute)
  return {
    path: safePath,
    content: bytes.toString('base64'),
    ...(stats.mode & 0o111 ? { mode: 493 as const } : { mode: 420 as const }),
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
): Promise<LocalPushFiles> {
  if (paths.length === 0) throw invalid('Source push needs at least one file path')
  if (paths.length > PUSH_FILES_MAX_FILES) {
    throw invalid(`Source push accepts at most ${PUSH_FILES_MAX_FILES} files per call`)
  }
  const files: PushFile[] = []
  const seen = new Set<string>()
  let decodedBytes = 0
  for (const path of paths) {
    const file = await fileFromPath(root, path, rules)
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
