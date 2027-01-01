import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
  cutPieces,
  PIECE_RAW_BYTES,
  PiecesCutError,
  type PiecesHead,
  type PiecesSource,
} from '../../src/targets/pieces.js'

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

async function collect(
  sources: PiecesSource[],
): Promise<{ head: PiecesHead | undefined; pieceHashes: string[] }> {
  let head: PiecesHead | undefined
  const pieceHashes: string[] = []
  for await (const event of cutPieces(sources)) {
    if (event.kind === 'head') head = event.head
    else pieceHashes.push(event.hash)
  }
  return { head, pieceHashes }
}

/** Gets all the events; returns whether a head was ever yielded and the error if any. */
async function attempt(
  sources: PiecesSource[],
): Promise<{ head: boolean; pieces: number; error: unknown }> {
  let head = false
  let pieces = 0
  try {
    for await (const event of cutPieces(sources)) {
      if (event.kind === 'head') head = true
      else pieces += 1
    }
    return { head, pieces, error: undefined }
  } catch (error) {
    return { head, pieces, error }
  }
}

const memory = (path: string, data: Buffer, extra: Partial<PiecesSource> = {}): PiecesSource => ({
  path,
  size: data.length,
  mode: 420,
  open: () => Readable.from([data]),
  ...extra,
})

describe('cutPieces with an expected sha256', () => {
  it('refuses a small file with another hash, naming it and yielding no head', async () => {
    const data = Buffer.from('small content')
    const result = await attempt([
      memory('dir/small.txt', data, { sha256: sha(Buffer.from('other')) }),
    ])
    expect(result.error).toBeInstanceOf(PiecesCutError)
    expect((result.error as Error).message).toMatch(/dir\/small\.txt/)
    expect(result.head).toBe(false)
  })

  it('refuses a file of 9 MiB with another hash, naming it and yielding no head', async () => {
    const data = Buffer.alloc(9 * 1024 * 1024, 0x61)
    expect(data.length).toBeGreaterThan(PIECE_RAW_BYTES)
    const result = await attempt([memory('big.bin', data, { sha256: sha(Buffer.from('other')) })])
    expect(result.error).toBeInstanceOf(PiecesCutError)
    expect((result.error as Error).message).toMatch(/big\.bin/)
    expect(result.head).toBe(false)
  })

  it('gives the same result with the right hash as without it, for a small file and a big one', async () => {
    const small = Buffer.from('small content')
    const big = Buffer.alloc(9 * 1024 * 1024, 0x62)
    const plain = await collect([memory('a/small.txt', small), memory('big.bin', big)])
    const checked = await collect([
      memory('a/small.txt', small, { sha256: sha(small) }),
      memory('big.bin', big, { sha256: sha(big) }),
    ])
    expect(checked).toEqual(plain)
    expect(checked.head?.files).toBe(2)
  })
})
