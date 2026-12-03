import { lstat, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { newRequestId } from '../auth/errors.js'
import { OcboxError } from '../errors/index.js'
import { ManifestPathError, normalizeManifestPath } from './path-policy.js'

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
 * Reads one local path given on the command line into the wire's file list.
 * The path must be a regular file under `root`; its source-relative path is
 * validated with the same path policy the sync engine uses, so the server
 * never receives a path the CLI itself would refuse.
 */
async function fileFromPath(root: string, path: string): Promise<PushFile> {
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
  let safePath: string
  try {
    safePath = normalizeManifestPath(relativePath)
  } catch (error) {
    if (error instanceof ManifestPathError) {
      throw invalid(`Source push refuses an unsafe path (${error.code}): ${path}`)
    }
    throw invalid('A source file path is invalid')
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
 * here, before the request, so an oversized push fails locally.
 */
export async function collectPushFiles(
  root: string,
  paths: readonly string[],
): Promise<LocalPushFiles> {
  if (paths.length === 0) throw invalid('Source push needs at least one file path')
  if (paths.length > PUSH_FILES_MAX_FILES) {
    throw invalid(`Source push accepts at most ${PUSH_FILES_MAX_FILES} files per call`)
  }
  const files: PushFile[] = []
  const seen = new Set<string>()
  let decodedBytes = 0
  for (const path of paths) {
    const file = await fileFromPath(root, path)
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
