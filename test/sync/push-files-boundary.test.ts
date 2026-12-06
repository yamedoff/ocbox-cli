import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { collectPushFiles, PUSH_FILES_MAX_DECODED_BYTES } from '../../src/sync/push-files.js'

/**
 * The one-call push's decoded-byte boundary (Mega Fix 1C-2, finding #26).
 *
 * `source_push_files` accepts at most 2 MiB of decoded content per call, and
 * the CLI checks the same figure locally before it dispatches, so an oversized
 * request never leaves the machine. The boundary is exact: the cap itself
 * succeeds and one byte over fails. The count is bytes, not characters, so a
 * multibyte file is measured by its UTF-8 encoding, and a file that alone
 * exceeds the cap is refused from its stat before its bytes are buffered.
 */

const MIB = 1_048_576

const roots: string[] = []
async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'ocbox-push-boundary-'))
  roots.push(path)
  return path
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { force: true, recursive: true })))
})

describe('the 2 MiB decoded-byte cap is exact', () => {
  it('accepts one file of exactly 2 MiB', async () => {
    const directory = await root()
    const bytes = Buffer.alloc(PUSH_FILES_MAX_DECODED_BYTES, 0x61)
    await writeFile(join(directory, 'exact.bin'), bytes)

    const collected = await collectPushFiles(directory, ['exact.bin'], undefined)
    expect(collected.decodedBytes).toBe(PUSH_FILES_MAX_DECODED_BYTES)
    expect(Buffer.from(collected.files[0]?.content ?? '', 'base64').length).toBe(
      PUSH_FILES_MAX_DECODED_BYTES,
    )
  })

  it('refuses one file of 2 MiB plus one byte', async () => {
    const directory = await root()
    // A sparse file: its stat says 2 MiB + 1 without the bytes being written,
    // so the case costs no disk and the refusal is decided from the handle's
    // size, before the content is buffered.
    const handle = await open(join(directory, 'over.bin'), 'w')
    try {
      await handle.truncate(PUSH_FILES_MAX_DECODED_BYTES + 1)
    } finally {
      await handle.close()
    }

    await expect(collectPushFiles(directory, ['over.bin'], undefined)).rejects.toThrow(
      `Source push accepts at most ${PUSH_FILES_MAX_DECODED_BYTES} decoded bytes per call`,
    )
  })

  it('accepts two files that sum to exactly 2 MiB and refuses one byte more', async () => {
    const directory = await root()
    const half = Buffer.alloc(MIB, 0x62)
    await writeFile(join(directory, 'a.bin'), half)
    await writeFile(join(directory, 'b.bin'), half)
    const collected = await collectPushFiles(directory, ['a.bin', 'b.bin'], undefined)
    expect(collected.decodedBytes).toBe(PUSH_FILES_MAX_DECODED_BYTES)

    await writeFile(join(directory, 'c.bin'), Buffer.alloc(1, 0x63))
    await expect(
      collectPushFiles(directory, ['a.bin', 'b.bin', 'c.bin'], undefined),
    ).rejects.toThrow(
      `Source push accepts at most ${PUSH_FILES_MAX_DECODED_BYTES} decoded bytes per call`,
    )
  })

  it('counts UTF-8 bytes, not characters, at the boundary', async () => {
    const directory = await root()
    // `é` is two UTF-8 bytes, so 1,048,576 of them are exactly 2 MiB.
    const exact = 'é'.repeat(MIB)
    expect(Buffer.byteLength(exact, 'utf8')).toBe(PUSH_FILES_MAX_DECODED_BYTES)
    await writeFile(join(directory, 'exact.txt'), exact)
    const collected = await collectPushFiles(directory, ['exact.txt'], undefined)
    expect(collected.decodedBytes).toBe(PUSH_FILES_MAX_DECODED_BYTES)

    await writeFile(join(directory, 'over.txt'), `${exact}a`)
    await expect(collectPushFiles(directory, ['over.txt'], undefined)).rejects.toThrow(
      `Source push accepts at most ${PUSH_FILES_MAX_DECODED_BYTES} decoded bytes per call`,
    )
  })

  it('refuses a traversal path without reading anything', async () => {
    const directory = await root()
    await writeFile(join(directory, '..', 'outside.txt'), 'outside')

    await expect(collectPushFiles(directory, ['../outside.txt'], undefined)).rejects.toThrow(
      /Source push refuses an unsafe path/,
    )
  })
})
