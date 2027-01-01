import { createHash } from 'node:crypto'
import { gzip, gzipSync } from 'node:zlib'

/**
 * Piece format, version 1.
 *
 * A project of up to 10 GB is cut into pieces of at most 8 MiB of raw content. A piece is
 * stored raw or gzip level 1, named by the sha256 of the stored bytes, and never stored larger
 * than 8 MiB. Files are taken in the byte order of their paths; files above 8 MiB are cut alone
 * in raw steps of 8 MiB, and smaller files are bundled until the next file would not fit or a
 * file whose sha256 (first four bytes, big endian) is divisible by 512 closes the bundle once it
 * holds at least 1 MiB. The list is one JSON line per file, cut into raw steps of 8 MiB and
 * stored by the same rule. The head lists every piece, the list's own pieces and a fingerprint,
 * small enough for one request.
 */
export const PIECES_VERSION = 1 as const
export const PIECE_RAW_BYTES = 8_388_608
export const PIECE_SAMPLE_BYTES = 65_536
export const PIECE_MIN_SAVING = 0.1
export const PIECE_BUNDLE_MIN_BYTES = 1_048_576
export const PIECE_BOUNDARY_DIVISOR = 512
export const PIECES_MAX_TOTAL_BYTES = 10_737_418_240
export const PIECES_MAX_FILES = 200_000
export const PIECES_MAX_PIECES = 4_096
export const PIECES_MAX_LIST_PIECES = 16
export const PIECES_DEFAULT_MODE = 420
export const PIECES_EXEC_MODE = 493
const PIECES_HEX = /^[a-f0-9]{64}$/
/** Folders above one file of a push. The service has the same limit. */
const PIECES_DEEPEST = 200
/** Names the service keeps for its own records, which no project path may bring. */
const piecesOwnName = (part: string): boolean =>
  part.startsWith('.ocb-cas-') || part === '.ocb-command-files.json'

export type PiecesHow = 'raw' | 'gzip'
export type PiecesMode = 420 | 493
export interface PiecesPiece {
  hash: string
  stored: number
  raw: number
  how: PiecesHow
}
export interface PiecesHead {
  version: typeof PIECES_VERSION
  files: number
  bytes: number
  pieces: PiecesPiece[]
  list: PiecesPiece[]
  fingerprint: string
}
/** One file in the list: path, size, mode, whole-file sha256 and parts [piece, offset, length]. */
export interface PiecesListFile {
  path: string
  size: number
  mode: PiecesMode
  sha256: string
  parts: [number, number, number][]
}
export interface PiecesSource {
  path: string
  size: number
  mode: number
  /** The whole-file sha256 the caller expects; a file read with another one stops the cut. */
  sha256?: string
  open: () => Promise<NodeJS.ReadableStream> | NodeJS.ReadableStream
}
/** One piece yielded by the cutter. `bytes` is what is stored, either raw or gzip. */
export interface PiecesPieceBytes extends PiecesPiece {
  bytes: Buffer
  /** Whether the piece carries file content or a step of the list text. */
  role: 'content' | 'list'
}
export type PiecesCutEvent =
  | ({ kind: 'piece' } & PiecesPieceBytes)
  | { kind: 'head'; head: PiecesHead }
export class PiecesCutError extends Error {
  override name = 'PiecesCutError'
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const whole = (value: unknown, max: number, min = 0): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
const isHash = (value: unknown): value is string =>
  typeof value === 'string' && PIECES_HEX.test(value)

/** The fingerprint of a head: the sha256 of its JSON with object keys sorted. */
export function casHash(value: unknown): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([k, child]) => [k, canonical(child)]),
          )
        : v
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex')
}

const fingerprintOf = (head: Omit<PiecesHead, 'fingerprint'>): string => casHash(head)

/**
 * Whether a path may be sent as part of a project: a relative path whose segments are not
 * empty, `.` or `..`, with no backslash, control character or unpaired surrogate, in NFC form,
 * at most 4096 bytes, and no segment above 255 bytes or named like a record of the service.
 */
export function piecesPath(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (
    !value.isWellFormed() ||
    value.normalize('NFC') !== value ||
    Buffer.byteLength(value) > 4096 ||
    value.includes('\\') ||
    [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  )
    return false
  const parts = value.split('/')
  return (
    parts.length - 1 <= PIECES_DEEPEST &&
    !parts.some(piecesOwnName) &&
    parts.every(
      (part) =>
        part !== '' &&
        part !== '.' &&
        part !== '..' &&
        part !== '.ocb-cas-owned.json' &&
        Buffer.byteLength(part) <= 255,
    )
  )
}

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
// Paths are ordered by their UTF-8 bytes, which is the order the service's reader expects.
const byteOrder = (a: string, b: string): number =>
  Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
const normalizeMode = (mode: number): PiecesMode => (mode === PIECES_EXEC_MODE ? 493 : 420)

/** Whether the first four bytes of a file hash, read big endian, are divisible by the divisor. */
export function isBundleBoundary(fileHash: string): boolean {
  if (!isHash(fileHash)) throw new TypeError('fileHash must be 64 lowercase hex')
  return parseInt(fileHash.slice(0, 8), 16) % PIECE_BOUNDARY_DIVISOR === 0
}

/** Whether a piece of raw content is stored gzip: its first 64 KiB must shrink by 10 percent. */
export function pieceIsGzip(raw: Buffer): boolean {
  if (raw.length === 0) return false
  const sampleLength = Math.min(PIECE_SAMPLE_BYTES, raw.length)
  const packed = gzipSync(raw.subarray(0, sampleLength), { level: 1 })
  return packed.length <= sampleLength - Math.ceil(sampleLength * PIECE_MIN_SAVING)
}

/** How many pieces may be packed at once. */
export const PIECES_PACK_AT_ONCE = 4

const gzipBytes = (raw: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    gzip(raw, { level: 1 }, (error, packed) => {
      if (error) reject(error)
      else resolve(packed)
    })
  })

// Whole pieces are packed off the reading path. The bytes are the same as gzipSync gives.
const encodePiece = async (
  raw: Buffer,
  role: PiecesPieceBytes['role'],
): Promise<PiecesPieceBytes> => {
  if (pieceIsGzip(raw)) {
    const packed = await gzipBytes(raw)
    if (packed.length < raw.length)
      return {
        hash: sha256Hex(packed),
        stored: packed.length,
        raw: raw.length,
        how: 'gzip',
        bytes: packed,
        role,
      }
  }
  return {
    hash: sha256Hex(raw),
    stored: raw.length,
    raw: raw.length,
    how: 'raw',
    bytes: raw,
    role,
  }
}

const changedWhileReading = (path: string): PiecesCutError =>
  new PiecesCutError(`file changed while being read: ${path}`)

/** A stream that closes if the signal aborts while it is being read. */
const whileOpen = async <T>(
  stream: NodeJS.ReadableStream,
  signal: AbortSignal | undefined,
  read: () => Promise<T>,
): Promise<T> => {
  if (signal === undefined) return read()
  const stop = (): void => {
    const closable = stream as { destroy?: () => void }
    closable.destroy?.()
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    return await read()
  } catch (error) {
    // Destroying the stream to stop the read fails it with its own error; the reason is the
    // caller's signal.
    if (signal.aborted) throw signal.reason
    throw error
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

const aborted = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted === true) throw signal.reason
}

const readExact = async (
  source: PiecesSource,
  expected: number,
  signal?: AbortSignal,
): Promise<Buffer> => {
  aborted(signal)
  const stream = await source.open()
  return whileOpen(stream, signal, async () => {
    const out = Buffer.allocUnsafe(expected)
    let total = 0
    for await (const chunk of stream) {
      aborted(signal)
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as unknown as Uint8Array)
      if (total + buffer.length > expected) throw changedWhileReading(source.path)
      if (buffer.length > 0) buffer.copy(out, total)
      total += buffer.length
    }
    aborted(signal)
    if (total !== expected) throw changedWhileReading(source.path)
    return out
  })
}

/**
 * How many small files are read ahead at once. Each source's stream open and close is an async
 * round-trip, so reading 20,000 tiny files one at a time spends most of its time waiting; this
 * bounded read-ahead overlaps those reads without holding more than a few files' bytes.
 */
export const PIECES_READ_AHEAD = 64
/** The largest total size of read-ahead buffers held at once (one 8 MiB piece at minimum). */
export const PIECES_READ_AHEAD_BYTES = PIECE_RAW_BYTES

interface BundleState {
  chunks: Buffer[]
  bytes: number
  parts: { entry: PiecesListFile; offset: number; length: number }[]
}
const newBundle = (): BundleState => ({ chunks: [], bytes: 0, parts: [] })

const pieceEvent = (encoded: PiecesPieceBytes): PiecesCutEvent => ({ kind: 'piece', ...encoded })
interface CutPiece {
  readonly raw: Buffer
  readonly role: PiecesPieceBytes['role']
}
const summaryOf = (encoded: PiecesPieceBytes): PiecesPiece => ({
  hash: encoded.hash,
  stored: encoded.stored,
  raw: encoded.raw,
  how: encoded.how,
})

/**
 * Cuts a project into pieces, yielding each piece with its stored bytes and finally the head.
 *
 * Files are validated, sorted by the byte order of their paths, and bundled in that order; up
 * to `PIECES_READ_AHEAD` small files are read ahead at once, within `PIECES_READ_AHEAD_BYTES`,
 * and their content is still processed in order. A bundle holds at most 8 MiB of raw content
 * and closes when the next file would not fit, or after a file whose sha256 (first four bytes,
 * big endian) is divisible by 512 once the bundle holds at least 1 MiB. A file above 8 MiB is
 * cut alone in raw steps of 8 MiB. The list is one JSON line per file; its text is cut into
 * raw pieces of 8 MiB. A file whose bytes or size differ from what the caller declared, or whose
 * bytes hash to something else than `sha256` when it is given, stops the cut with
 * `PiecesCutError` naming it, and the head is never yielded after that.
 *
 * Pieces are packed a few at a time beside the reading and are yielded in the order they were
 * cut, so the reading of the next piece goes on while the last ones are packed.
 */
export async function* cutPieces(
  sources: readonly PiecesSource[],
  options: { readonly maxFiles?: number; readonly signal?: AbortSignal } = {},
): AsyncGenerator<PiecesCutEvent, void, void> {
  const { signal } = options
  aborted(signal)
  const maxFiles = options.maxFiles ?? PIECES_MAX_FILES
  if (!whole(maxFiles, PIECES_MAX_FILES, 0))
    throw new PiecesCutError(`maxFiles must be a whole number from 0 to ${PIECES_MAX_FILES}`)
  if (!Array.isArray(sources) || sources.length > maxFiles)
    throw new PiecesCutError(`project has more than ${maxFiles} files`)
  const seen = new Set<string>()
  let declaredBytes = 0
  for (const source of sources) {
    if (!isRecord(source)) throw new PiecesCutError('file entry must be an object')
    const path = source['path']
    const size = source['size']
    const mode = source['mode']
    if (!piecesPath(path)) throw new PiecesCutError('file path is not a safe relative path')
    if (seen.has(path)) throw new PiecesCutError(`file path appears twice: ${path}`)
    seen.add(path)
    if (!whole(size, PIECES_MAX_TOTAL_BYTES, 0))
      throw new PiecesCutError(`file size is not a whole number: ${path}`)
    if (mode !== PIECES_DEFAULT_MODE && mode !== PIECES_EXEC_MODE)
      throw new PiecesCutError(`file mode must be 420 or 493: ${path}`)
    declaredBytes += size
    if (declaredBytes > PIECES_MAX_TOTAL_BYTES)
      throw new PiecesCutError(`project exceeds ${PIECES_MAX_TOTAL_BYTES} bytes`)
  }
  const ordered = [...sources].sort((a, b) => byteOrder(a.path, b.path))
  const contentPieces: PiecesPiece[] = []
  const listPieces: PiecesPiece[] = []
  const entries: PiecesListFile[] = []
  const bundle = newBundle()
  let totalFileBytes = 0

  // Stopping the reading early, whether the caller left or the signal aborted, closes the files
  // the read-ahead has open.
  const stop = new AbortController()
  const reading = signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal])

  let contentCount = 0
  let listCount = 0
  const closeBundle = (): Buffer | undefined => {
    if (bundle.bytes === 0) return undefined
    const raw =
      bundle.chunks.length === 1 && bundle.chunks[0]?.length === bundle.bytes
        ? (bundle.chunks[0] as Buffer)
        : Buffer.concat(bundle.chunks, bundle.bytes)
    bundle.chunks = []
    bundle.bytes = 0
    const index = contentCount
    if (contentCount >= PIECES_MAX_PIECES)
      throw new PiecesCutError(`project needs more than ${PIECES_MAX_PIECES} pieces`)
    contentCount += 1
    for (const part of bundle.parts) part.entry.parts.push([index, part.offset, part.length])
    bundle.parts = []
    return raw
  }

  // The reference's loop, yielding each piece's raw bytes and its role; first all content, then
  // the list text. Packing happens in the loop of cutPieces below.
  const rawPieces = async function* (): AsyncGenerator<CutPiece, void, void> {
    // Small files are read a little ahead of their turn, within a fixed count and byte budget,
    // so 20,000 tiny files do not wait for one open-and-read round-trip after another. A large
    // file stops the read-ahead and is streamed alone, and files are still processed in path
    // order.
    const readAhead: { source: PiecesSource; result: Promise<Buffer> }[] = []
    let nextIndex = 0
    let aheadBytes = 0
    const fillReadAhead = (): void => {
      while (
        nextIndex < ordered.length &&
        readAhead.length < PIECES_READ_AHEAD &&
        (readAhead.length === 0 ||
          aheadBytes + (ordered[nextIndex] as PiecesSource).size <= PIECES_READ_AHEAD_BYTES)
      ) {
        const next = ordered[nextIndex] as PiecesSource
        if (next.size > PIECE_RAW_BYTES) break
        nextIndex += 1
        const result = readExact(next, next.size, reading)
        // A failure is reported when this file's turn comes; keep it from going unhandled.
        result.catch(() => undefined)
        readAhead.push({ source: next, result })
        aheadBytes += next.size
      }
    }
    const nextContent = (raw: Buffer): CutPiece => {
      if (contentCount >= PIECES_MAX_PIECES)
        throw new PiecesCutError(`project needs more than ${PIECES_MAX_PIECES} pieces`)
      contentCount += 1
      return { raw, role: 'content' }
    }

    for (;;) {
      aborted(reading)
      if (readAhead.length === 0) fillReadAhead()
      let source: PiecesSource
      let prefetched: Promise<Buffer> | undefined
      if (readAhead.length > 0) {
        const item = readAhead.shift() as { source: PiecesSource; result: Promise<Buffer> }
        aheadBytes -= item.source.size
        source = item.source
        prefetched = item.result
      } else if (nextIndex < ordered.length) {
        source = ordered[nextIndex] as PiecesSource
        nextIndex += 1
      } else {
        break
      }
      const mode = normalizeMode(source.mode)
      if (source.size > PIECE_RAW_BYTES) {
        if (bundle.bytes > 0) {
          const raw = closeBundle()
          if (raw) yield { raw, role: 'content' }
        }
        const entry: PiecesListFile = {
          path: source.path,
          size: source.size,
          mode,
          sha256: '',
          parts: [],
        }
        entries.push(entry)
        const hash = createHash('sha256')
        const stream = await source.open()
        const destroy = (): void => {
          const closable = stream as { destroy?: () => void }
          closable.destroy?.()
        }
        reading.addEventListener('abort', destroy, { once: true })
        let pending: Buffer[] = []
        let pendingBytes = 0
        let readBytes = 0
        try {
          for await (const chunk of stream) {
            aborted(reading)
            const buffer = Buffer.isBuffer(chunk)
              ? chunk
              : Buffer.from(chunk as unknown as Uint8Array)
            if (readBytes + buffer.length > source.size) throw changedWhileReading(source.path)
            readBytes += buffer.length
            hash.update(buffer)
            let offset = 0
            while (offset < buffer.length) {
              const take = Math.min(PIECE_RAW_BYTES - pendingBytes, buffer.length - offset)
              pending.push(buffer.subarray(offset, offset + take))
              pendingBytes += take
              offset += take
              if (pendingBytes === PIECE_RAW_BYTES) {
                const raw =
                  pending.length === 1
                    ? (pending[0] as Buffer)
                    : Buffer.concat(pending, pendingBytes)
                pending = []
                pendingBytes = 0
                entry.parts.push([contentCount, 0, raw.length])
                yield nextContent(raw)
              }
            }
          }
          aborted(reading)
          if (readBytes !== source.size) throw changedWhileReading(source.path)
          if (pendingBytes > 0) {
            const raw =
              pending.length === 1 ? (pending[0] as Buffer) : Buffer.concat(pending, pendingBytes)
            entry.parts.push([contentCount, 0, raw.length])
            yield nextContent(raw)
          }
        } catch (error) {
          if (reading.aborted) throw reading.reason
          throw error
        } finally {
          reading.removeEventListener('abort', destroy)
        }
        const fileHash = hash.digest('hex')
        if (source.sha256 !== undefined && source.sha256 !== fileHash)
          throw changedWhileReading(source.path)
        entry.sha256 = fileHash
        totalFileBytes += source.size
        continue
      }
      aborted(reading)
      const content = prefetched ? await prefetched : await readExact(source, source.size, reading)
      const fileHash = sha256Hex(content)
      if (source.sha256 !== undefined && source.sha256 !== fileHash)
        throw changedWhileReading(source.path)
      const entry: PiecesListFile = {
        path: source.path,
        size: content.length,
        mode,
        sha256: fileHash,
        parts: [],
      }
      entries.push(entry)
      totalFileBytes += content.length
      if (content.length === 0) continue
      if (bundle.bytes > 0 && bundle.bytes + content.length > PIECE_RAW_BYTES) {
        const raw = closeBundle()
        if (raw) yield { raw, role: 'content' }
      }
      const offsetInBundle = bundle.bytes
      bundle.chunks.push(content)
      bundle.bytes += content.length
      bundle.parts.push({ entry, offset: offsetInBundle, length: content.length })
      if (bundle.bytes >= PIECE_BUNDLE_MIN_BYTES && isBundleBoundary(fileHash)) {
        const raw = closeBundle()
        if (raw) yield { raw, role: 'content' }
      }
    }
    if (bundle.bytes > 0) {
      const raw = closeBundle()
      if (raw) yield { raw, role: 'content' }
    }

    const nextList = (raw: Buffer): CutPiece => {
      if (listCount >= PIECES_MAX_LIST_PIECES)
        throw new PiecesCutError(`list needs more than ${PIECES_MAX_LIST_PIECES} pieces`)
      listCount += 1
      return { raw, role: 'list' }
    }
    let pendingLines: Buffer[] = []
    let pendingLineBytes = 0
    for (const entry of entries) {
      aborted(reading)
      const line = Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8')
      let offset = 0
      while (offset < line.length) {
        const take = Math.min(PIECE_RAW_BYTES - pendingLineBytes, line.length - offset)
        pendingLines.push(line.subarray(offset, offset + take))
        pendingLineBytes += take
        offset += take
        if (pendingLineBytes === PIECE_RAW_BYTES) {
          const raw =
            pendingLines.length === 1
              ? (pendingLines[0] as Buffer)
              : Buffer.concat(pendingLines, pendingLineBytes)
          pendingLines = []
          pendingLineBytes = 0
          yield nextList(raw)
        }
      }
    }
    if (pendingLineBytes > 0) {
      const raw =
        pendingLines.length === 1
          ? (pendingLines[0] as Buffer)
          : Buffer.concat(pendingLines, pendingLineBytes)
      yield nextList(raw)
    }
  }

  // Up to PIECES_PACK_AT_ONCE raw pieces are packed at once beside the reading; they leave in
  // cut order, and a slow caller stops the reading because nothing is read before a piece leaves.
  const queue: Promise<PiecesPieceBytes>[] = []
  const takePacked = async (): Promise<PiecesPieceBytes> => {
    const done = await (queue.shift() as Promise<PiecesPieceBytes>)
    if (done.role === 'content') contentPieces.push(summaryOf(done))
    else listPieces.push(summaryOf(done))
    return done
  }
  try {
    for await (const piece of rawPieces()) {
      const job = encodePiece(piece.raw, piece.role)
      // A failure is reported when this piece's turn comes; keep it from going unhandled.
      job.catch(() => undefined)
      queue.push(job)
      if (queue.length >= PIECES_PACK_AT_ONCE) {
        aborted(signal)
        const done = await takePacked()
        // A caller that left while this piece packed needs nothing more; stop the reading.
        aborted(signal)
        yield pieceEvent(done)
      }
    }
    while (queue.length > 0) {
      aborted(signal)
      yield pieceEvent(await takePacked())
    }
    aborted(signal)
    const body = {
      version: PIECES_VERSION,
      files: entries.length,
      bytes: totalFileBytes,
      pieces: contentPieces,
      list: listPieces,
    }
    yield { kind: 'head', head: { ...body, fingerprint: fingerprintOf(body) } }
  } finally {
    stop.abort()
  }
}
