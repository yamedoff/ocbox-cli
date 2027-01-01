import type { Api } from '../account/api.js'
import { TargetError, type WholeProject } from './contract.js'
import { type LargeOutcome, sendLarge } from './large-push.js'
import {
  cutPieces,
  PIECES_MAX_FILES,
  PIECES_MAX_TOTAL_BYTES,
  PiecesCutError,
  type PiecesCutEvent,
  piecesPath,
} from './pieces.js'

export type WholeOutcome = LargeOutcome

export interface SendWholeOptions {
  readonly api: Api
  readonly box: string
  readonly whole: WholeProject
  /**
   * Whether a version the box holds may be replaced: `sentBefore` of the project, or always with
   * `--force`. Absent, no edit made in the box is ever replaced.
   */
  readonly mayReplace?: (path: string, base: string | null) => boolean
  readonly signal: AbortSignal
  /** Called with a line for a person watching, or `undefined` when it is over. */
  readonly progress?: (text: string | undefined) => void
}

/** Bytes as a person reads them: whole MB, one decimal of a GB. */
export function sizeInBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

/**
 * Sends the whole project in pieces: cuts it, uploads the pieces the store lacks, and asks the
 * service until the box holds all of it. A refusal of the cutter becomes a TargetError that says
 * what failed and to run it again. `elsewhere`: the service or the box does not take it this way.
 */
export async function sendWhole({
  api,
  box,
  whole,
  mayReplace,
  signal,
  progress,
}: SendWholeOptions): Promise<WholeOutcome> {
  const files = whole.files
  const sources = files.map((file) => ({
    path: file.path,
    size: file.size,
    mode: file.executable ? 493 : 420,
    sha256: file.hash,
    open: () => file.open(),
  }))
  const total = files.reduce((sum, file) => sum + file.size, 0)
  const cut = (only?: ReadonlySet<string>): AsyncIterable<PiecesCutEvent> =>
    whole.cut !== undefined
      ? whole.cut({ signal, ...(only === undefined ? {} : { only }) })
      : cutPieces(sources, { signal, ...(only === undefined ? {} : { only }) })
  try {
    return await sendLarge({
      api,
      box,
      cut: () => cut(),
      ...(whole.cut === undefined ? {} : { cutOnly: (hashes: ReadonlySet<string>) => cut(hashes) }),
      ...(mayReplace === undefined ? {} : { mayReplace }),
      keep: whole.keep,
      signal,
      progress: ({ sentBytes, stage }) =>
        progress?.(
          stage === 'sending'
            ? `Sending ${sizeInBytes(sentBytes)} of ${sizeInBytes(total)}`
            : 'The box is putting the files in place',
        ),
    })
  } catch (error) {
    if (error instanceof PiecesCutError) throw new TargetError(`${error.message}. Run it again.`)
    throw error
  } finally {
    progress?.(undefined)
  }
}

/**
 * Why a whole project cannot go in pieces: above the file count or byte limit the cutter takes,
 * or the first path the cutter refuses. `undefined` when everything fits.
 */
export function wholeLimit(whole: WholeProject): string | undefined {
  const files = whole.files
  const bytes = files.reduce((sum, file) => sum + file.size, 0)
  if (files.length > PIECES_MAX_FILES) return `more than ${PIECES_MAX_FILES} files`
  if (bytes > PIECES_MAX_TOTAL_BYTES) return `more than ${sizeInBytes(PIECES_MAX_TOTAL_BYTES)}`
  const bad = files.find((file) => !piecesPath(file.path))
  return bad === undefined ? undefined : `the path ${bad.path} cannot be sent`
}
