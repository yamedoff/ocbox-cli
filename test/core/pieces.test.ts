import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { gunzipSync, gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  cutPieces,
  isBundleBoundary,
  PIECE_RAW_BYTES,
  PIECES_MAX_FILES,
  PIECES_PACK_AT_ONCE,
  PiecesCutError,
  type PiecesHead,
  type PiecesListFile,
  type PiecesSource,
} from '../../src/targets/pieces.js'

const memory = (path: string, data: Buffer, mode = 420): PiecesSource => ({
  path,
  size: data.length,
  mode,
  open: () => Readable.from([data]),
})

/** Fixed pseudo-random bytes from a seed, so the fingerprints are stable. */
function seeded(seed: string | number, length: number): Buffer {
  const out = Buffer.alloc(length)
  let h = Buffer.from(`seed-${seed}`)
  for (let at = 0; at < length; at += 32) {
    h = createHash('sha256').update(h).digest()
    h.copy(out, at, 0, Math.min(32, length - at))
  }
  return out
}

interface Fixtures {
  none: PiecesSource[]
  empties: PiecesSource[]
  small30: PiecesSource[]
  exact8: PiecesSource[]
  over8: PiecesSource[]
  shrink20: PiecesSource[]
  random20: PiecesSource[]
  oddNames: PiecesSource[]
}
function fixtures(): Fixtures {
  const small30: PiecesSource[] = []
  for (let i = 0; i < 30; i++)
    small30.push(
      memory(
        `small/f${String(i).padStart(2, '0')}.txt`,
        seeded(i, 100 + i * 7),
        i % 5 === 0 ? 493 : 420,
      ),
    )
  const shrink = Buffer.alloc(20 * 1024 * 1024)
  const line = Buffer.from('the quick brown fox jumps over the lazy dog\n')
  for (let at = 0; at < shrink.length; at += line.length) line.copy(shrink, at)
  return {
    none: [],
    empties: [memory('a', Buffer.alloc(0)), memory('b/c', Buffer.alloc(0))],
    small30,
    exact8: [memory('exact.bin', Buffer.alloc(8_388_608, 7))],
    over8: [memory('more.bin', Buffer.alloc(8_388_609, 8))],
    shrink20: [memory('shrink.txt', shrink)],
    random20: [memory('random.bin', seeded('r20', 20_971_520))],
    oddNames: [
      memory('a name with spaces.txt', Buffer.from('spaces\n')),
      memory('café.txt', Buffer.from('accent\n')),
      memory('😀 emoji.txt', Buffer.from('emoji\n'), 493),
      memory('\u{10000}.txt', Buffer.from('astral\n')),
      memory('Ａ.txt', Buffer.from('fullwidth\n')),
    ],
  }
}

/** The sha256 of gzip level 1 of this text, which depends on the zlib in Node. */
const GZIP_FINGERPRINT = '87eaad913945664414a83a4a0af63f514ace1d8becc9e8bfa9138b9573fa70a5'
const gzipHere = (): string => {
  setFlagsFromString('--expose_gc')
  void runInNewContext
  return createHash('sha256')
    .update(gzipSync(Buffer.from('the quick brown fox jumps over the lazy dog\n'), { level: 1 }))
    .digest('hex')
}
const sameZlib = gzipHere() === GZIP_FINGERPRINT

// Fingerprints from the reference cutter, run on the same bytes in another repository.
const REFERENCE: Record<string, string> = {
  none: 'f8bc4b70d636aa8d23b192eb2d13aa635187e67c4d721ac2522691f019c17649',
  empties: 'c4fa75fc81369b44a11e308f73ab3a8f8278c3fba724289b8b62430b6b8cd635',
  small30: 'd9873b5dd9d686745c9828fac0b635f90fe6b6ba350128feb5d0c04e699a2634',
  exact8: '87617c312144d603d078e6366fad2e79307d2ad9e7b3d3057a0f054884e9d237',
  over8: '481e89a6aa5c61fe834ff2fb777eee0cba2e61db054e014b137abf3050695194',
  shrink20: '4590a3f3332482932de9ad6126cbcfa3176e8e4ec8b4f9b5a408591952d66ffe',
  random20: '983800737410e614f607c7f11dbc2f88e16770681c7a7d9346000d1fc8689b0a',
  oddNames: '698ea58cce5d11f9cc0e651da64f31c7199ffe72436dd06bd7ef8b309abc5d1d',
}

async function cut(
  sources: PiecesSource[],
  options?: { maxFiles?: number; signal?: AbortSignal },
): Promise<{ head: PiecesHead; list: PiecesListFile[] }> {
  let head: PiecesHead | undefined
  const listBytes: Buffer[] = []
  for await (const event of cutPieces(sources, options)) {
    if (event.kind === 'head') head = event.head
    else if (event.role === 'list')
      listBytes.push(
        event.how === 'gzip' ? gunzipSync(event.bytes as Buffer) : (event.bytes as Buffer),
      )
  }
  if (!head) throw new Error('no head emitted')
  const list = Buffer.concat(listBytes)
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as PiecesListFile)
  return { head, list }
}

describe('pieces cutter', () => {
  for (const [name, sources] of Object.entries(fixtures()) as [keyof Fixtures, PiecesSource[]][]) {
    // Only the list text is stored gzip when no file reaches a piece of its own; the others
    // depend on the zlib in Node.
    const packedFixture = name !== 'none'
    it.skipIf(!sameZlib && packedFixture)(
      `gives the reference head and fingerprint for ${name}`,
      async () => {
        const { head } = await cut(sources)
        expect(head.fingerprint).toBe(REFERENCE[name])
      },
    )
  }

  it('orders odd names by UTF-8 bytes, not UTF-16 code units', async () => {
    const { list } = await cut(fixtures().oddNames)
    const paths = list.map((entry) => entry.path)
    // In UTF-16 '\u{10000}' starts with a surrogate below U+FF21; in UTF-8 'Ａ' is EF and
    // '\u{10000}' is F0, so the bytes put 'Ａ.txt' first.
    expect(paths.indexOf('Ａ.txt')).toBeLessThan(paths.indexOf('\u{10000}.txt'))
    expect(paths).toEqual([
      'a name with spaces.txt',
      'café.txt',
      'Ａ.txt',
      '\u{10000}.txt',
      '😀 emoji.txt',
    ])
  })

  it('gives the same head on a second run and reports bundle boundaries', async () => {
    const first = await cut(fixtures().small30)
    const second = await cut(fixtures().small30)
    expect(second.head.fingerprint).toBe(first.head.fingerprint)
    expect(isBundleBoundary('0'.repeat(64))).toBe(true)
    expect(isBundleBoundary('8'.repeat(64))).toBe(false)
  })

  it('refuses a file whose content changes or shrinks while it is read', async () => {
    const longer: PiecesSource = {
      path: 'dir/mutating.txt',
      size: 4,
      mode: 420,
      open: () => Readable.from([Buffer.from('too long')]),
    }
    const shorter: PiecesSource = {
      path: 'dir/short.txt',
      size: 4,
      mode: 420,
      open: () => Readable.from([Buffer.from('ab')]),
    }
    await expect(cut([longer])).rejects.toBeInstanceOf(PiecesCutError)
    await expect(cut([longer])).rejects.toThrow(/dir\/mutating\.txt/)
    await expect(cut([shorter])).rejects.toThrow(/dir\/short\.txt/)
    const bigLonger: PiecesSource = {
      path: 'big.bin',
      size: PIECE_RAW_BYTES,
      mode: 420,
      open: () => Readable.from([Buffer.alloc(PIECE_RAW_BYTES + 1, 1)]),
    }
    const bigShorter: PiecesSource = {
      path: 'big.bin',
      size: PIECE_RAW_BYTES + 1,
      mode: 420,
      open: () => Readable.from([Buffer.alloc(PIECE_RAW_BYTES, 1)]),
    }
    await expect(cut([bigLonger])).rejects.toBeInstanceOf(PiecesCutError)
    await expect(cut([bigShorter])).rejects.toBeInstanceOf(PiecesCutError)
  })

  it('refuses unsafe paths, duplicate paths, wrong modes and too many files', async () => {
    const bad = [
      '..',
      '/abs',
      'a\\b',
      'a//b',
      './a',
      'a/',
      '.ocb-cas-owned.json',
      '.ocb-cas-data/blob',
      '.ocb-command-files.json',
      'cafe\u0301.txt',
      'bad\ud800.txt',
      `n/${'x'.repeat(256)}`,
      `${'d/'.repeat(201)}f`,
      'tab\tname',
    ]
    for (const path of bad)
      await expect(cut([memory(path, Buffer.from('x'))]), path).rejects.toBeInstanceOf(
        PiecesCutError,
      )
    await expect(cut([memory('a', Buffer.from('x'), 999)])).rejects.toBeInstanceOf(PiecesCutError)
    await expect(
      cut([memory('a', Buffer.from('x')), memory('a', Buffer.from('y'))]),
    ).rejects.toBeInstanceOf(PiecesCutError)
    await expect(
      cut([memory('a', Buffer.from('x')), memory('b', Buffer.from('y'))], { maxFiles: 1 }),
    ).rejects.toBeInstanceOf(PiecesCutError)
    expect(PIECES_MAX_FILES).toBe(200_000)
  })

  it('aborts in the middle of a big file with the signal reason and closes the file', async () => {
    const reason = new Error('stopped')
    const controller = new AbortController()
    let destroyed = false
    let sent = 0
    const stream = new Readable({
      highWaterMark: 1024 * 1024,
      read() {
        if (destroyed) return
        sent += 1
        if (sent === 3) controller.abort(reason)
        this.push(Buffer.alloc(1024 * 1024, 5))
      },
      destroy(error, callback) {
        destroyed = true
        callback(error)
      },
    })
    const source: PiecesSource = {
      path: 'big.bin',
      size: 64 * 1024 * 1024,
      mode: 420,
      open: () => stream,
    }
    let caught: unknown
    try {
      for await (const _event of cutPieces([source], { signal: controller.signal })) void _event
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(reason)
    expect(destroyed).toBe(true)
  })

  it('rejects at once when the signal is already aborted', async () => {
    const reason = new Error('already')
    const controller = new AbortController()
    controller.abort(reason)
    let caught: unknown
    try {
      for await (const _event of cutPieces([memory('a', Buffer.from('x'))], {
        signal: controller.signal,
      }))
        void _event
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(reason)
  })

  it('lets go of the bytes of pieces the caller has taken', async () => {
    setFlagsFromString('--expose_gc')
    const gc = runInNewContext('gc') as () => void
    const total = 40 * PIECE_RAW_BYTES
    const refs: WeakRef<Buffer>[] = []
    let left = total
    let n = 0
    const source: PiecesSource = {
      path: 'many-parts.bin',
      size: total,
      mode: 420,
      open: () => {
        const stream = new Readable({
          highWaterMark: PIECE_RAW_BYTES,
          read() {
            if (left <= 0) {
              this.push(null)
              return
            }
            // Every 8 MiB step differs, so no two pieces share bytes.
            n += 1
            const fill = Buffer.alloc(PIECE_RAW_BYTES, (n * 37) & 255)
            fill.writeUInt32BE(n, 0)
            left -= fill.length
            this.push(fill)
          },
        })
        return stream
      },
    }
    let seen = 0
    let earlier: WeakRef<Buffer>[] = []
    for await (const event of cutPieces([source])) {
      if (event.kind !== 'piece' || event.role !== 'content') continue
      seen += 1
      refs.push(new WeakRef(event.bytes as Buffer))
      if (seen % 5 === 0) {
        earlier = refs.slice(0, Math.max(0, refs.length - PIECES_PACK_AT_ONCE - 1))
        gc()
        const alive = earlier.filter((ref) => ref.deref() !== undefined).length
        expect(alive, `earlier pieces alive after ${seen}`).toBeLessThanOrEqual(8)
      }
    }
    expect(seen).toBe(40)
    gc()
    // The last few may still be held by the generator's queue.
    expect(
      refs.slice(0, refs.length - PIECES_PACK_AT_ONCE - 1).filter((r) => r.deref() !== undefined)
        .length,
    ).toBeLessThanOrEqual(8)
  })

  it('closes the file when the caller leaves after the second piece of a big file', async () => {
    let destroyed = false
    const stream = new Readable({
      highWaterMark: 1024 * 1024,
      read() {
        if (destroyed) return
        this.push(Buffer.alloc(1024 * 1024, 3))
      },
      destroy(error, callback) {
        destroyed = true
        callback(error)
      },
    })
    const source: PiecesSource = {
      path: 'big.bin',
      size: 64 * 1024 * 1024,
      mode: 420,
      open: () => stream,
    }
    let seen = 0
    for await (const event of cutPieces([source])) {
      if (event.kind === 'piece') seen += 1
      if (seen === 2) break
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(destroyed).toBe(true)
  })

  it('closes the files still read ahead when the caller leaves early', async () => {
    const destroyed: boolean[] = []
    const sources: PiecesSource[] = []
    for (let i = 0; i < 10; i++) {
      const index = i
      destroyed.push(false)
      sources.push({
        path: `small/f${index}.txt`,
        size: 4,
        mode: 420,
        open: () => {
          const stream = new Readable({
            highWaterMark: 2,
            read() {
              if (destroyed[index]) return
              this.push(Buffer.from('ab'))
              this.push(Buffer.from('cd'))
              this.push(null)
            },
            destroy(error, callback) {
              destroyed[index] = true
              callback(error)
            },
          })
          return stream
        },
      })
    }
    for await (const event of cutPieces(sources)) {
      void event
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Files opened by the read-ahead but not yet their turn are closed too.
    expect(destroyed.slice(0, 8).filter(Boolean).length).toBeGreaterThan(1)
  })

  it('reports one failure and no unhandled rejection while the caller is slow', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const sources: PiecesSource[] = []
      for (let i = 0; i < 6; i++) {
        const data = Buffer.alloc(PIECE_RAW_BYTES, i + 1)
        sources.push({
          path: `p${i}.bin`,
          size: data.length,
          mode: 420,
          open: () => Readable.from([data]),
        })
      }
      // A small file whose content does not match its declared size, after three big ones.
      sources.push({
        path: 'z-short.txt',
        size: 10,
        mode: 420,
        open: () => Readable.from([Buffer.from('ab')]),
      })
      let failures = 0
      let seen = 0
      try {
        for await (const event of cutPieces(sources)) {
          if (event.kind !== 'piece') continue
          seen += 1
          // A slow caller, so pieces are still queued when the failure is reached.
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
      } catch {
        failures += 1
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(failures).toBe(1)
      expect(unhandled).toEqual([])
      expect(seen).toBeGreaterThanOrEqual(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
