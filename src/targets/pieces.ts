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
/** The sha256 of no bytes at all: the hash of an empty file, known without reading it. */
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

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
  /**
   * True when the file was not read: the hash came from the record. A mismatch when the file is
   * read again drops the record and cuts in full once instead of stopping the cut.
   */
  fromRecord?: boolean
  open: () => Promise<NodeJS.ReadableStream> | NodeJS.ReadableStream
}
/** One piece yielded by the cutter. `bytes` is what is stored, either raw or gzip. */
export interface PiecesPieceBytes extends PiecesPiece {
  /**
   * What is stored. Absent for a piece rebuilt from a record whose files were not read; the
   * caller asks for its bytes again by its hash.
   */
  bytes?: Buffer
  /** Whether the piece carries file content or a step of the list text. */
  role: 'content' | 'list'
  /** True on the first event of a cut in full that replaced a recorded cut that did not match. */
  recut?: boolean
}
export type PiecesCutEvent =
  | ({ kind: 'piece' } & PiecesPieceBytes)
  | { kind: 'head'; head: PiecesHead; recut?: boolean }
export class PiecesCutError extends Error {
  override name = 'PiecesCutError'
}

/** What a previous cut recorded for one file: where its bytes went in the pieces before. */
export interface PiecesRecallFile {
  /** [piece index of the recorded cut, offset, length], in file order. */
  readonly parts: readonly (readonly [number, number, number])[]
  readonly sha256: string
  readonly executable: boolean
}
/**
 * A previous cut of the same files: its content pieces and each file's parts in them. A piece
 * whose files are all unchanged and whose parts still cover the recorded piece exactly is kept
 * without reading its files.
 */
export interface PiecesCutRecall {
  readonly pieces: readonly PiecesPiece[]
  readonly files: ReadonlyMap<string, PiecesRecallFile>
  /** Called when a piece read again does not match its recorded hash: the record is dropped. */
  readonly forget?: () => void
}

export interface PiecesCutOptions {
  readonly maxFiles?: number
  readonly signal?: AbortSignal
  /** A previous cut, to rebuild unchanged pieces without reading their files. */
  readonly recall?: PiecesCutRecall
  /** Called once, with the list entries and content piece summaries, before the head. */
  readonly onCut?: (entries: readonly PiecesListFile[], pieces: readonly PiecesPiece[]) => void
  /**
   * Hashes whose stored bytes the caller asks for again. Without it a cut gives every piece and
   * the head; with it only the pieces named are read and cut again and given with their bytes,
   * with no head. A recorded piece that does not match its recorded hash is cut in full once.
   */
  readonly only?: ReadonlySet<string>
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

/** Raised inside a recorded cut when a piece read again is not the recorded one. */
class RecallMismatch extends Error {
  override name = 'RecallMismatch'
}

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

const pieceEvent = (encoded: PiecesPieceBytes, recut?: true): PiecesCutEvent => ({
  kind: 'piece',
  ...encoded,
  ...(recut === true ? { recut: true as const } : {}),
})
const summaryOf = (encoded: PiecesPieceBytes): PiecesPiece => ({
  hash: encoded.hash,
  stored: encoded.stored,
  raw: encoded.raw,
  how: encoded.how,
})
const sameSummary = (left: PiecesPiece, right: PiecesPiece): boolean =>
  left.hash === right.hash &&
  left.stored === right.stored &&
  left.raw === right.raw &&
  left.how === right.how
const summaryOk = (piece: PiecesPiece | undefined, raw: number): piece is PiecesPiece =>
  piece !== undefined &&
  isHash(piece.hash) &&
  piece.raw === raw &&
  Number.isSafeInteger(piece.stored) &&
  piece.stored >= 0 &&
  piece.stored <= raw &&
  (piece.how === 'raw' ? piece.stored === raw : piece.how === 'gzip' && piece.stored > 0)

/** What the raw piece producer hands to the packing loop. */
type CutItem =
  | { readonly kind: 'raw'; readonly raw: Buffer; readonly role: PiecesPieceBytes['role'] }
  | { readonly kind: 'ready'; readonly done: PiecesPieceBytes }
  | {
      readonly kind: 'checked'
      readonly raw: Buffer
      readonly role: PiecesPieceBytes['role']
      readonly expect: PiecesPiece
    }

/**
 * Packs the items the raw source produces, up to `PIECES_PACK_AT_ONCE` at once, yielding the
 * encoded pieces in cut order and finally the head.
 */
async function* runCut(
  source: AsyncGenerator<CutItem, void, void>,
  signal: AbortSignal | undefined,
  entries: PiecesListFile[],
  total: { bytes: number },
  stop: AbortController,
  recut: boolean,
  onCut?: (entries: readonly PiecesListFile[], pieces: readonly PiecesPiece[]) => void,
): AsyncGenerator<PiecesCutEvent, void, void> {
  let marked = !recut
  const contentPieces: PiecesPiece[] = []
  const listPieces: PiecesPiece[] = []
  const queue: Promise<PiecesPieceBytes>[] = []
  const takePacked = async (): Promise<PiecesPieceBytes> => {
    const done = await (queue.shift() as Promise<PiecesPieceBytes>)
    if (done.role === 'content') contentPieces.push(summaryOf(done))
    else listPieces.push(summaryOf(done))
    return done
  }
  const jobOf = (item: CutItem): Promise<PiecesPieceBytes> => {
    if (item.kind === 'ready') return Promise.resolve(item.done)
    if (item.kind === 'raw') return encodePiece(item.raw, item.role)
    return encodePiece(item.raw, item.role).then((done) => {
      if (!sameSummary(done, item.expect)) throw new RecallMismatch()
      return done
    })
  }
  try {
    for await (const item of source) {
      const job = jobOf(item)
      // A failure is reported when this piece's turn comes; keep it from going unhandled.
      job.catch(() => undefined)
      queue.push(job)
      if (queue.length >= PIECES_PACK_AT_ONCE) {
        aborted(signal)
        const done = await takePacked()
        // A caller that left while this piece packed needs nothing more; stop the reading.
        aborted(signal)
        const mark = !marked
        marked = true
        yield pieceEvent(done, mark ? true : undefined)
      }
    }
    while (queue.length > 0) {
      aborted(signal)
      const mark = !marked
      marked = true
      yield pieceEvent(await takePacked(), mark ? true : undefined)
    }
    aborted(signal)
    onCut?.(entries, contentPieces)
    const body = {
      version: PIECES_VERSION,
      files: entries.length,
      bytes: total.bytes,
      pieces: contentPieces,
      list: listPieces,
    }
    const mark = !marked
    yield {
      kind: 'head',
      head: { ...body, fingerprint: fingerprintOf(body) },
      ...(mark ? { recut: true as const } : {}),
    }
  } finally {
    stop.abort()
  }
}

/** The list text of the entries, as raw 8 MiB steps. */
async function* rawListPieces(
  entries: readonly PiecesListFile[],
  reading: AbortSignal,
): AsyncGenerator<CutItem, void, void> {
  let listCount = 0
  const nextList = (raw: Buffer): CutItem => {
    if (listCount >= PIECES_MAX_LIST_PIECES)
      throw new PiecesCutError(`list needs more than ${PIECES_MAX_LIST_PIECES} pieces`)
    listCount += 1
    return { kind: 'raw', raw, role: 'list' }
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

/** Streams one big file in 8 MiB raw steps, checking its size and sha256. */
async function* streamBigFile(
  source: PiecesSource,
  sha: string | undefined,
  entry: PiecesListFile,
  reading: AbortSignal,
  nextIndex: (() => number) | undefined,
  onBytes?: (bytes: number) => void,
): AsyncGenerator<CutItem, void, void> {
  let chunkIndex = 0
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
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as unknown as Uint8Array)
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
            pending.length === 1 ? (pending[0] as Buffer) : Buffer.concat(pending, pendingBytes)
          pending = []
          pendingBytes = 0
          if (nextIndex !== undefined) entry.parts.push([nextIndex(), 0, raw.length])
          chunkIndex += 1
          yield { kind: 'raw', raw, role: 'content' }
        }
      }
    }
    aborted(reading)
    if (readBytes !== source.size) throw changedWhileReading(source.path)
    if (pendingBytes > 0) {
      const raw =
        pending.length === 1 ? (pending[0] as Buffer) : Buffer.concat(pending, pendingBytes)
      if (nextIndex !== undefined) entry.parts.push([nextIndex(), 0, raw.length])
      chunkIndex += 1
      yield { kind: 'raw', raw, role: 'content' }
    }
  } catch (error) {
    if (reading.aborted) throw reading.reason
    throw error
  } finally {
    reading.removeEventListener('abort', destroy)
  }
  if (nextIndex === undefined && chunkIndex !== entry.parts.length)
    throw changedWhileReading(source.path)
  const fileHash = hash.digest('hex')
  if (sha !== undefined && sha !== fileHash) {
    if (source.fromRecord === true) throw new RecallMismatch()
    throw changedWhileReading(source.path)
  }
  entry.sha256 = fileHash
  onBytes?.(source.size)
}

/** Cuts every file in full: the path used when there is no record to rebuild pieces from. */
async function* cutFull(
  ordered: readonly PiecesSource[],
  signal: AbortSignal | undefined,
  onCut?: (entries: readonly PiecesListFile[], pieces: readonly PiecesPiece[]) => void,
): AsyncGenerator<PiecesCutEvent, void, void> {
  yield* runCutForFull(ordered, signal, onCut, false)
}

/** Cuts every file in full, with a marker on the first event when it replaces a failed record cut. */
async function* runCutForFull(
  ordered: readonly PiecesSource[],
  signal: AbortSignal | undefined,
  onCut: ((entries: readonly PiecesListFile[], pieces: readonly PiecesPiece[]) => void) | undefined,
  recut: boolean,
): AsyncGenerator<PiecesCutEvent, void, void> {
  const entries: PiecesListFile[] = []
  const total = { bytes: 0 }
  const bundle = newBundle()
  let contentCount = 0

  // Stopping the reading early, whether the caller left or the signal aborted, closes the files
  // the read-ahead has open.
  const stop = new AbortController()
  const reading = signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal])

  const nextIndex = (): number => {
    if (contentCount >= PIECES_MAX_PIECES)
      throw new PiecesCutError(`project needs more than ${PIECES_MAX_PIECES} pieces`)
    const index = contentCount
    contentCount += 1
    return index
  }
  const closeBundle = (): Buffer | undefined => {
    if (bundle.bytes === 0) return undefined
    const raw =
      bundle.chunks.length === 1 && bundle.chunks[0]?.length === bundle.bytes
        ? (bundle.chunks[0] as Buffer)
        : Buffer.concat(bundle.chunks, bundle.bytes)
    bundle.chunks = []
    bundle.bytes = 0
    const index = nextIndex()
    for (const part of bundle.parts) part.entry.parts.push([index, part.offset, part.length])
    bundle.parts = []
    return raw
  }

  // The reference's loop, yielding each piece's raw bytes and its role; first all content, then
  // the list text. Packing happens in the loop of runCut below.
  const rawPieces = async function* (): AsyncGenerator<CutItem, void, void> {
    // Small files are read a little ahead of their turn, within a fixed count and byte budget,
    // so 20,000 tiny files do not wait for one open-and-read round-trip after another. A large
    // file stops the read-ahead and is streamed alone, and files are still processed in path
    // order.
    const readAhead: { source: PiecesSource; result: Promise<Buffer> }[] = []
    let nextFile = 0
    let aheadBytes = 0
    const fillReadAhead = (): void => {
      while (
        nextFile < ordered.length &&
        readAhead.length < PIECES_READ_AHEAD &&
        (readAhead.length === 0 ||
          aheadBytes + (ordered[nextFile] as PiecesSource).size <= PIECES_READ_AHEAD_BYTES)
      ) {
        const next = ordered[nextFile] as PiecesSource
        if (next.size > PIECE_RAW_BYTES) break
        nextFile += 1
        const result = readExact(next, next.size, reading)
        // A failure is reported when this file's turn comes; keep it from going unhandled.
        result.catch(() => undefined)
        readAhead.push({ source: next, result })
        aheadBytes += next.size
      }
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
      } else if (nextFile < ordered.length) {
        source = ordered[nextFile] as PiecesSource
        nextFile += 1
      } else {
        break
      }
      const mode = normalizeMode(source.mode)
      if (source.size > PIECE_RAW_BYTES) {
        if (bundle.bytes > 0) {
          const raw = closeBundle()
          if (raw) yield { kind: 'raw', raw, role: 'content' }
        }
        const entry: PiecesListFile = {
          path: source.path,
          size: source.size,
          mode,
          sha256: source.sha256 ?? '',
          parts: [],
        }
        entries.push(entry)
        yield* streamBigFile(source, source.sha256, entry, reading, nextIndex, (bytes) => {
          total.bytes += bytes
        })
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
      total.bytes += content.length
      if (content.length === 0) continue
      if (bundle.bytes > 0 && bundle.bytes + content.length > PIECE_RAW_BYTES) {
        const raw = closeBundle()
        if (raw) yield { kind: 'raw', raw, role: 'content' }
      }
      const offsetInBundle = bundle.bytes
      bundle.chunks.push(content)
      bundle.bytes += content.length
      bundle.parts.push({ entry, offset: offsetInBundle, length: content.length })
      if (bundle.bytes >= PIECE_BUNDLE_MIN_BYTES && isBundleBoundary(fileHash)) {
        const raw = closeBundle()
        if (raw) yield { kind: 'raw', raw, role: 'content' }
      }
    }
    if (bundle.bytes > 0) {
      const raw = closeBundle()
      if (raw) yield { kind: 'raw', raw, role: 'content' }
    }
    yield* rawListPieces(entries, reading)
  }

  yield* runCut(rawPieces(), signal, entries, total, stop, recut, onCut)
}

interface Member {
  readonly source: PiecesSource
  readonly entry: PiecesListFile
  readonly offset: number
  readonly length: number
}
type Segment =
  | {
      readonly kind: 'bundle-clean'
      readonly index: number
      readonly piece: PiecesPiece
      readonly oldIndex: number
      readonly members: readonly Member[]
    }
  | { readonly kind: 'bundle-dirty'; readonly index: number; readonly members: readonly Member[] }
  | {
      readonly kind: 'big-clean'
      readonly source: PiecesSource
      readonly sha: string
      readonly entry: PiecesListFile
      readonly chunks: readonly { readonly piece: PiecesPiece; readonly length: number }[]
    }
  | {
      readonly kind: 'big-dirty'
      readonly source: PiecesSource
      readonly sha: string
      readonly entry: PiecesListFile
      readonly offsets: readonly number[]
    }

interface Layout {
  readonly entries: PiecesListFile[]
  readonly segments: Segment[]
  readonly contentCount: number
}

/**
 * Works out every piece of the cut from the sources' metadata and the record, without reading
 * any file: which pieces are unchanged and can be rebuilt from the record, and which bundles
 * hold a changed, new or removed file and must be read. The piece indices are those of a full
 * cut over the same files.
 */
function layoutRecord(ordered: readonly PiecesSource[], recall: PiecesCutRecall): Layout {
  const files = recall.files
  const oldPieces = recall.pieces
  const usedOld = new Set<number>()
  const entries: PiecesListFile[] = []
  const segments: Segment[] = []
  let contentCount = 0
  const nextIndex = (): number => {
    if (contentCount >= PIECES_MAX_PIECES)
      throw new PiecesCutError(`project needs more than ${PIECES_MAX_PIECES} pieces`)
    const index = contentCount
    contentCount += 1
    return index
  }

  const bundleClean = (
    taken: readonly Member[],
  ): { piece: PiecesPiece; oldIndex: number } | undefined => {
    if (taken.length === 0) return undefined
    let oldIndex = -1
    let reach = 0
    for (const member of taken) {
      const row = files.get(member.source.path)
      if (row === undefined) return undefined
      if (row.sha256 !== member.source.sha256) return undefined
      if (row.executable !== (member.source.mode === PIECES_EXEC_MODE)) return undefined
      if (row.parts.length !== 1) return undefined
      const [piece, offset, length] = row.parts[0] as readonly [number, number, number]
      if (offset !== member.offset || length !== member.length || length !== member.source.size)
        return undefined
      if (oldIndex === -1) oldIndex = piece
      else if (piece !== oldIndex) return undefined
      if (member.offset !== reach) return undefined
      reach += member.length
    }
    if (oldIndex < 0 || oldIndex >= oldPieces.length || usedOld.has(oldIndex)) return undefined
    const piece = oldPieces[oldIndex]
    if (!summaryOk(piece, reach)) return undefined
    return { piece, oldIndex }
  }

  const bigClean = (
    row: PiecesRecallFile,
    chunks: readonly number[],
  ): readonly PiecesPiece[] | undefined => {
    if (row.parts.length !== chunks.length) return undefined
    const summaries: PiecesPiece[] = []
    let base = -1
    let reach = 0
    for (let chunk = 0; chunk < chunks.length; chunk += 1) {
      const length = chunks[chunk] as number
      const part = row.parts[chunk]
      if (part === undefined) return undefined
      const [piece, offset, partLength] = part
      if (offset !== 0 || partLength !== length) return undefined
      if (chunk === 0) base = piece
      else if (piece !== base + chunk) return undefined
      if (piece < 0 || piece >= oldPieces.length || usedOld.has(piece)) return undefined
      const summary = oldPieces[piece]
      if (!summaryOk(summary, length)) return undefined
      summaries.push(summary)
      reach += length
    }
    void reach
    return summaries
  }

  let members: Member[] = []
  let bundleBytes = 0
  const closeBundle = (): void => {
    if (bundleBytes === 0) return
    const taken = members
    members = []
    bundleBytes = 0
    const index = nextIndex()
    for (const member of taken) member.entry.parts.push([index, member.offset, member.length])
    const clean = bundleClean(taken)
    if (clean !== undefined) {
      usedOld.add(clean.oldIndex)
      segments.push({
        kind: 'bundle-clean',
        index,
        piece: clean.piece,
        oldIndex: clean.oldIndex,
        members: taken,
      })
    } else {
      segments.push({ kind: 'bundle-dirty', index, members: taken })
    }
  }

  for (const source of ordered) {
    const sha = source.sha256
    if (sha === undefined || !isHash(sha)) throw new RecallMismatch()
    const mode = normalizeMode(source.mode)
    const entry: PiecesListFile = {
      path: source.path,
      size: source.size,
      mode,
      sha256: sha,
      parts: [],
    }
    entries.push(entry)
    if (source.size > PIECE_RAW_BYTES) {
      closeBundle()
      const lengths: number[] = []
      for (let at = 0; at < source.size; at += PIECE_RAW_BYTES)
        lengths.push(Math.min(PIECE_RAW_BYTES, source.size - at))
      const row = files.get(source.path)
      const clean =
        row !== undefined && row.sha256 === sha && row.executable === (mode === PIECES_EXEC_MODE)
          ? bigClean(row, lengths)
          : undefined
      if (clean !== undefined) {
        // The record only keeps a big file whole: mark all its old pieces used together.
        for (const piece of row?.parts ?? []) usedOld.add(piece[0])
        const chunks = clean.map((piece, chunk) => ({
          piece,
          length: lengths[chunk] as number,
        }))
        for (const chunk of chunks) {
          const index = nextIndex()
          entry.parts.push([index, 0, chunk.length])
        }
        segments.push({ kind: 'big-clean', source, sha, entry, chunks })
      } else {
        const offsets: number[] = []
        for (const length of lengths) {
          offsets.push(0)
          const index = nextIndex()
          entry.parts.push([index, 0, length])
        }
        segments.push({ kind: 'big-dirty', source, sha, entry, offsets })
      }
      continue
    }
    if (source.size === 0) {
      if (sha !== EMPTY_SHA256) {
        if (source.fromRecord === true) throw new RecallMismatch()
        throw changedWhileReading(source.path)
      }
      continue
    }
    if (bundleBytes > 0 && bundleBytes + source.size > PIECE_RAW_BYTES) closeBundle()
    const offset = bundleBytes
    members.push({ source, entry, offset, length: source.size })
    bundleBytes += source.size
    if (bundleBytes >= PIECE_BUNDLE_MIN_BYTES && isBundleBoundary(sha)) closeBundle()
  }
  closeBundle()
  return { entries, segments, contentCount }
}

/** Reads the small files of a bundle again, checking each declared hash when asked to. */
async function readBundleContents(
  members: readonly Member[],
  reading: AbortSignal,
  mismatchIsError: boolean,
): Promise<Buffer> {
  const contents: Buffer[] = []
  for (let at = 0; at < members.length; at += PIECES_READ_AHEAD) {
    const batch = members.slice(at, at + PIECES_READ_AHEAD)
    let read: Buffer[]
    try {
      read = await Promise.all(
        batch.map((member) => readExact(member.source, member.source.size, reading)),
      )
    } catch (error) {
      if (reading.aborted) throw reading.reason
      if (error instanceof RecallMismatch) throw error
      if (error instanceof PiecesCutError && !mismatchIsError) throw new RecallMismatch()
      if (
        error instanceof PiecesCutError &&
        batch.some((member) => member.source.fromRecord === true)
      )
        throw new RecallMismatch()
      throw error
    }
    for (let index = 0; index < batch.length; index += 1) {
      const member = batch[index] as Member
      const content = read[index] as Buffer
      if (member.source.sha256 !== undefined && member.source.sha256 !== sha256Hex(content)) {
        if (mismatchIsError && member.source.fromRecord !== true)
          throw changedWhileReading(member.source.path)
        throw new RecallMismatch()
      }
      contents.push(content)
    }
  }
  return contents.length === 1 ? (contents[0] as Buffer) : Buffer.concat(contents)
}

/** Reads a byte range of one big file again to check a recorded piece the caller asked for. */
async function readChunk(
  source: PiecesSource,
  start: number,
  length: number,
  reading: AbortSignal,
): Promise<Buffer> {
  aborted(reading)
  let stream: NodeJS.ReadableStream
  try {
    stream = await source.open()
  } catch (error) {
    if (reading.aborted) throw reading.reason
    throw new RecallMismatch()
  }
  try {
    return await whileOpen(stream, reading, async () => {
      const out = Buffer.allocUnsafe(length)
      const end = start + length
      let position = 0
      let filled = 0
      try {
        for await (const chunk of stream) {
          aborted(reading)
          const buffer = Buffer.isBuffer(chunk)
            ? chunk
            : Buffer.from(chunk as unknown as Uint8Array)
          if (buffer.length === 0) continue
          const from = Math.max(start, position)
          const to = Math.min(end, position + buffer.length)
          if (to > from) {
            buffer.copy(out, from - start, from - position, to - position)
            filled += to - from
          }
          position += buffer.length
          if (position >= end) {
            const closable = stream as { destroy?: () => void }
            closable.destroy?.()
            break
          }
        }
      } catch (error) {
        if (reading.aborted) throw reading.reason
        void error
        throw new RecallMismatch()
      }
      aborted(reading)
      if (filled !== length) throw new RecallMismatch()
      return out
    })
  } catch (error) {
    if (reading.aborted) throw reading.reason
    if (error instanceof RecallMismatch) throw error
    throw new RecallMismatch()
  }
}

/** Reads a dirty big file again for a piece the service asked for by hash. */
async function* dirtyBig(
  segment: Extract<Segment, { kind: 'big-dirty' }>,
  reading: AbortSignal,
): AsyncGenerator<CutItem, void, void> {
  yield* streamBigFile(segment.source, segment.sha, segment.entry, reading, undefined)
}

/** Cuts from a record: clean pieces come from the record without reading; dirty ones are read. */
async function* recordPieces(
  ordered: readonly PiecesSource[],
  recall: PiecesCutRecall,
  entries: PiecesListFile[],
  total: { bytes: number },
  reading: AbortSignal,
): AsyncGenerator<CutItem, void, void> {
  const layout = layoutRecord(ordered, recall)
  entries.push(...layout.entries)
  for (const entry of layout.entries) total.bytes += entry.size
  for (const segment of layout.segments) {
    aborted(reading)
    if (segment.kind === 'bundle-clean') {
      yield { kind: 'ready', done: { ...segment.piece, role: 'content' } }
    } else if (segment.kind === 'big-clean') {
      for (const chunk of segment.chunks)
        yield { kind: 'ready', done: { ...chunk.piece, role: 'content' } }
    } else if (segment.kind === 'bundle-dirty') {
      const raw = await readBundleContents(segment.members, reading, true)
      yield { kind: 'raw', raw, role: 'content' }
    } else {
      yield* streamBigFile(segment.source, segment.sha, segment.entry, reading, undefined)
    }
  }
  yield* rawListPieces(layout.entries, reading)
}

/** Reads and cuts again only the pieces the caller asks for, with their bytes. */
async function* onlyPieces(
  ordered: readonly PiecesSource[],
  recall: PiecesCutRecall,
  only: ReadonlySet<string>,
  reading: AbortSignal,
): AsyncGenerator<CutItem, void, void> {
  const layout = layoutRecord(ordered, recall)
  const remaining = new Set(only)

  // Pieces rebuilt from the record: exactly their files are read again and the hash checked.
  for (const segment of layout.segments) {
    aborted(reading)
    if (remaining.size === 0) break
    if (segment.kind === 'bundle-clean') {
      if (!remaining.has(segment.piece.hash)) continue
      const raw = await readBundleContents(segment.members, reading, false)
      remaining.delete(segment.piece.hash)
      yield { kind: 'checked', raw, role: 'content', expect: segment.piece }
    } else if (segment.kind === 'big-clean') {
      let offset = 0
      for (const chunk of segment.chunks) {
        if (remaining.has(chunk.piece.hash)) {
          const raw = await readChunk(segment.source, offset, chunk.length, reading)
          remaining.delete(chunk.piece.hash)
          yield { kind: 'checked', raw, role: 'content', expect: chunk.piece }
        }
        offset += chunk.length
      }
    }
  }

  // List pieces: their text comes from the metadata alone; no file is read.
  if (remaining.size > 0) {
    for await (const item of rawListPieces(layout.entries, reading)) {
      if (item.kind !== 'raw') continue
      const done = await encodePiece(item.raw, item.role)
      if (remaining.delete(done.hash)) yield { kind: 'ready', done }
    }
  }

  // Anything left was a piece of a bundle that changed: those bundles are read again to find it.
  if (remaining.size > 0) {
    for (const segment of layout.segments) {
      aborted(reading)
      if (remaining.size === 0) break
      if (segment.kind !== 'bundle-dirty' && segment.kind !== 'big-dirty') continue
      if (segment.kind === 'bundle-dirty') {
        const raw = await readBundleContents(segment.members, reading, true)
        const done = await encodePiece(raw, 'content')
        if (remaining.delete(done.hash)) yield { kind: 'ready', done }
      } else {
        for await (const item of dirtyBig(segment, reading)) {
          if (item.kind !== 'raw') continue
          const done = await encodePiece(item.raw, 'content')
          if (remaining.delete(done.hash)) yield { kind: 'ready', done }
        }
      }
    }
  }
}

/** Runs the record cut in full, with the packing loop, head and record callback. */
async function* runRecordCut(
  ordered: readonly PiecesSource[],
  recall: PiecesCutRecall,
  options: PiecesCutOptions,
  signal: AbortSignal | undefined,
): AsyncGenerator<PiecesCutEvent, void, void> {
  const stop = new AbortController()
  const reading = signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal])
  const entries: PiecesListFile[] = []
  const total = { bytes: 0 }
  const source = recordPieces(ordered, recall, entries, total, reading)
  yield* runCut(source, signal, entries, total, stop, false, options.onCut)
}

/**
 * Cuts everything in full again after a recorded piece did not match, marked as a recut. The
 * declared hashes came from the same record, so the files are hashed afresh as they are read.
 * Nothing is saved to the record: the caller forgot it, and the next push reads all again.
 */
async function* cutFullAgain(
  ordered: readonly PiecesSource[],
  signal: AbortSignal | undefined,
): AsyncGenerator<PiecesCutEvent, void, void> {
  const fresh: PiecesSource[] = ordered.map((source) => ({
    path: source.path,
    size: source.size,
    mode: source.mode,
    open: () => source.open(),
  }))
  yield* runCutForFull(fresh, signal, undefined, true)
}

/** Yields only the pieces named by `only`, with their bytes; no head and no list pieces. */
async function* runOnlyPieces(
  ordered: readonly PiecesSource[],
  recall: PiecesCutRecall,
  only: ReadonlySet<string>,
  signal: AbortSignal | undefined,
): AsyncGenerator<PiecesCutEvent, void, void> {
  const stop = new AbortController()
  const reading = signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal])
  const source = onlyPieces(ordered, recall, only, reading)
  try {
    for await (const item of source) {
      aborted(reading)
      if (item.kind === 'raw') yield pieceEvent(await encodePiece(item.raw, item.role))
      else if (item.kind === 'ready') yield pieceEvent(item.done)
      else {
        const done = await encodePiece(item.raw, item.role)
        if (!sameSummary(done, item.expect)) throw new RecallMismatch()
        yield pieceEvent(done)
      }
    }
  } finally {
    stop.abort()
  }
}

/**
 * Yields only the pieces named by `only` out of a full cut. Without a record this is how the
 * pieces the service asks for are read: every file, as before.
 */
async function* fullOnlyPieces(
  ordered: readonly PiecesSource[],
  only: ReadonlySet<string>,
  signal: AbortSignal | undefined,
): AsyncGenerator<PiecesCutEvent, void, void> {
  for await (const event of cutFull(ordered, signal)) {
    if (event.kind === 'piece' && event.role === 'content' && only.has(event.hash)) yield event
  }
}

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
 * With `recall`, pieces whose files are unchanged from the recorded cut are rebuilt from the
 * record without reading them; only bundles holding a changed, new or removed file are read.
 * The pieces, list and head are byte for byte those of a full cut. With `only`, just the pieces
 * named are read and cut again and given with their bytes; a recorded piece that does not hash
 * to its recorded summary drops the record (`forget`) and cuts in full once.
 *
 * Pieces are packed a few at a time beside the reading and are yielded in the order they were
 * cut, so the reading of the next piece goes on while the last ones are packed.
 */
export async function* cutPieces(
  sources: readonly PiecesSource[],
  options: PiecesCutOptions = {},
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
  const recall = options.recall
  const only = options.only
  if (only !== undefined && recall !== undefined && ordered.every((s) => isHash(s.sha256))) {
    try {
      yield* runOnlyPieces(ordered, recall, only, signal)
      return
    } catch (error) {
      if (!(error instanceof RecallMismatch)) throw error
      recall.forget?.()
      // The record is dropped and the project is cut in full once, as if there had been none.
      yield* cutFullAgain(ordered, signal)
      return
    }
  }
  if (recall !== undefined && ordered.every((source) => isHash(source.sha256))) {
    try {
      yield* runRecordCut(ordered, recall, options, signal)
      return
    } catch (error) {
      if (!(error instanceof RecallMismatch)) throw error
      recall.forget?.()
      yield* cutFullAgain(ordered, signal)
      return
    }
  }
  if (only !== undefined) {
    yield* fullOnlyPieces(ordered, only, signal)
    return
  }
  yield* cutFull(ordered, signal, options.onCut)
}
