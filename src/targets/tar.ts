/** The part of the tar format every `tar` agrees on: plain files, with GNU long names. */

export interface TarFile {
  readonly path: string
  readonly content: Buffer
  readonly executable?: boolean
}

const BLOCK = 512
const LONG_NAME = 0x4c // 'L'
const PAX = 0x78 // 'x'

function header(name: Buffer, size: number, mode: number, type: number): Buffer {
  const block = Buffer.alloc(BLOCK)
  name.copy(block, 0, 0, 100)
  const octal = (value: number, at: number, length: number): void => {
    block.write(`${value.toString(8).padStart(length - 1, '0')}\0`, at, 'latin1')
  }
  octal(mode, 100, 8)
  octal(0, 108, 8)
  octal(0, 116, 8)
  octal(size, 124, 12)
  octal(0, 136, 12)
  block.fill(0x20, 148, 156)
  block[156] = type
  block.write('ustar  \0', 257, 'latin1')
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1')
  return block
}

function padded(content: Buffer): Buffer[] {
  const rest = content.length % BLOCK
  return rest === 0 ? [content] : [content, Buffer.alloc(BLOCK - rest)]
}

/** The archive in pieces, so a large project is not copied once more to join it. */
export function* writeTar(files: Iterable<TarFile>): Generator<Buffer> {
  for (const { path, content, executable } of files) {
    const name = Buffer.from(path)
    if (name.length > 100) {
      const long = Buffer.concat([name, Buffer.alloc(1)])
      yield header(Buffer.from('././@LongLink'), long.length, 0o644, LONG_NAME)
      yield* padded(long)
    }
    yield header(name, content.length, executable === true ? 0o755 : 0o644, 0x30)
    yield* padded(content)
  }
  yield Buffer.alloc(2 * BLOCK)
}

function text(block: Buffer, from: number, to: number): string {
  const end = block.indexOf(0, from)
  return block.toString('utf8', from, end === -1 || end > to ? to : end)
}

/** One `path` record of a pax header: `<length> path=<value>\n`. */
function paxPath(content: Buffer): string | undefined {
  for (let at = 0; at < content.length; ) {
    const space = content.indexOf(0x20, at)
    const length = Number(content.toString('latin1', at, space))
    if (space === -1 || !Number.isSafeInteger(length) || length <= 0) return undefined
    const record = content.toString('utf8', space + 1, at + length - 1)
    if (record.startsWith('path=')) return record.slice(5)
    at += length
  }
  return undefined
}

/**
 * The plain files of an archive; folders, links and anything else are left out. Several archives
 * may follow each other, which is what `xargs tar` makes of a long list.
 */
export function readTar(archive: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>()
  let named: string | undefined
  let ended = false
  for (let at = 0; at + BLOCK <= archive.length; ) {
    const block = archive.subarray(at, at + BLOCK)
    ended = block[0] === 0
    if (ended) {
      at += BLOCK
      continue
    }
    const size = Number.parseInt(text(block, 124, 136).trim(), 8)
    const content = archive.subarray(at + BLOCK, at + BLOCK + size)
    if (!Number.isSafeInteger(size) || size < 0 || content.length !== size)
      throw new Error('The archive from the machine is damaged')
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK
    const type = block[156]
    if (type === LONG_NAME) named = text(content, 0, content.length)
    else if (type === PAX) named = paxPath(content) ?? named
    else {
      if (type === 0x30 || type === 0) {
        const prefix = text(block, 257, 263) === 'ustar' ? text(block, 345, 500) : ''
        const name = text(block, 0, 100)
        files.set(named ?? (prefix === '' ? name : `${prefix}/${name}`), content)
      }
      named = undefined
    }
  }
  if (!ended) throw new Error('The archive from the machine is damaged')
  return files
}
