import { constants } from 'node:fs'
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { z } from 'zod'
import type { ExecFile } from '../domain/execution.js'
import { sha256Hex } from '../providers/ocbox/source.js'
import type { CasFile } from './cas-contract.js'

/** The hosted service's own limits for files sent with a command (OCB-S32). */
const MAX_FILES = 50
const MAX_PACKED_BYTES = 40 * 1024
/** Above this no text packs under the limit, so the files are not even read. */
const MAX_READ_BYTES = 256 * 1024

const EntrySchema = z.union([
  z.strictObject({
    type: z.literal('file'),
    hash: z.string().regex(/^[a-f0-9]{64}$/),
    size: z.number().int().nonnegative(),
    mode: z.union([z.literal(420), z.literal(493)]),
  }),
  z.strictObject({ type: z.literal('directory') }),
  z.null(),
])
type Entry = z.infer<typeof EntrySchema>
/** What the box holds where that differs from the last pushed tree; null is "no such path". */
export type SentEntries = ReadonlyMap<string, Entry>

function entryOf(file: CasFile): Entry {
  return file.type === 'directory'
    ? { type: 'directory' }
    : { type: 'file', hash: file.hash, size: file.size, mode: file.mode === 493 ? 493 : 420 }
}

function same(left: Entry | undefined, right: Entry | undefined): boolean {
  if (!left || !right) return !left && !right
  if (left.type === 'directory' || right.type === 'directory') return left.type === right.type
  return left.hash === right.hash && left.size === right.size && left.mode === right.mode
}

/**
 * The record of what left with a command since the last push. It only decides what to send: the
 * box checks every file's `base` itself, so a lost or stale record costs one ordinary push and can
 * never overwrite an edit made in the box.
 */
export async function readSentEntries(path: string): Promise<SentEntries> {
  try {
    const parsed = z.record(z.string(), EntrySchema).parse(JSON.parse(await readFile(path, 'utf8')))
    return new Map(Object.entries(parsed))
  } catch {
    return new Map()
  }
}

export async function writeSentEntries(path: string, entries: SentEntries): Promise<void> {
  if (entries.size === 0) {
    await rm(path, { force: true })
    return
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(Object.fromEntries(entries)), {
      flag: 'wx',
      mode: 0o600,
    })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

/** Every difference between the last pushed tree and a tree the box is known to hold. */
export function entriesSince(
  pushed: ReadonlyMap<string, CasFile>,
  held: ReadonlyMap<string, CasFile>,
  excluded: ReadonlySet<string>,
): SentEntries {
  const entries = new Map<string, Entry>()
  for (const [path, file] of held) {
    const before = pushed.get(path)
    if (!same(before && entryOf(before), entryOf(file))) entries.set(path, entryOf(file))
  }
  for (const path of pushed.keys())
    if (!held.has(path) && !excluded.has(path)) entries.set(path, null)
  return entries
}

export interface EditsInput {
  readonly pushed: ReadonlyMap<string, CasFile>
  readonly sent: SentEntries
  readonly current: ReadonlyMap<string, CasFile>
  readonly excluded: ReadonlySet<string>
}

/**
 * The edits a command can carry, or null when they need an ordinary push: a deletion, an empty
 * directory, a path that changed its type, or more files than one command takes.
 */
export function editsForCommand(
  input: EditsInput,
):
  | readonly { readonly file: Extract<CasFile, { type: 'file' }>; readonly base: string | null }[]
  | null {
  const held = (path: string): Entry | undefined => {
    if (input.sent.has(path)) return input.sent.get(path)
    const file = input.pushed.get(path)
    return file && entryOf(file)
  }
  const parents = new Set<string>()
  for (const file of input.current.values())
    if (file.type === 'file')
      for (let at = file.path.indexOf('/'); at !== -1; at = file.path.indexOf('/', at + 1))
        parents.add(file.path.slice(0, at))
  const edits: { file: Extract<CasFile, { type: 'file' }>; base: string | null }[] = []
  for (const path of new Set([...input.pushed.keys(), ...input.sent.keys()]))
    if (held(path) && !input.current.has(path) && !input.excluded.has(path)) return null
  for (const [path, file] of input.current) {
    const before = held(path)
    if (same(before, entryOf(file))) continue
    if (file.type === 'directory') {
      // The box makes the directories its files need.
      if (before || !parents.has(path)) return null
      continue
    }
    if (before?.type === 'directory') return null
    edits.push({ file, base: before ? before.hash : null })
    if (edits.length > MAX_FILES) return null
  }
  return edits
}

/** Reads the edits as the scan saw them, or null when one moved on or they do not fit. */
export async function readEdits(
  root: string,
  edits: NonNullable<ReturnType<typeof editsForCommand>>,
): Promise<readonly ExecFile[] | null> {
  if (edits.reduce((total, { file }) => total + file.size, 0) > MAX_READ_BYTES) return null
  const files: ExecFile[] = []
  for (const { file, base } of edits) {
    let content: Buffer
    try {
      const handle = await open(join(root, file.path), constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const metadata = await handle.stat()
        if (!metadata.isFile() || metadata.size !== file.size) return null
        content = await handle.readFile()
      } finally {
        await handle.close()
      }
    } catch {
      return null
    }
    if (sha256Hex(content) !== file.hash) return null
    files.push({
      path: file.path,
      content: new Uint8Array(content),
      mode: file.mode === 493 ? 493 : 420,
      base,
    })
  }
  // The server packs them this way, so this is its own size check without the refused request.
  const packed = deflateSync(
    JSON.stringify(
      files.map(({ content, ...file }) => ({
        ...file,
        content: Buffer.from(content).toString('base64'),
      })),
    ),
  )
  return Math.ceil(packed.length / 3) * 4 > MAX_PACKED_BYTES ? null : files
}

export function withSentFiles(entries: SentEntries, files: readonly ExecFile[]): SentEntries {
  const merged = new Map(entries)
  for (const file of files)
    merged.set(file.path, {
      type: 'file',
      hash: sha256Hex(Buffer.from(file.content)),
      size: file.content.byteLength,
      mode: file.mode,
    })
  return merged
}
