import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { changesToSend } from '../../src/project/changes.js'
import type { Scan, SentFile } from '../../src/project/scan.js'

const opened = vi.hoisted(() => ({ reads: 0 }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    createReadStream: (...args: Parameters<typeof actual.createReadStream>) => {
      opened.reads += 1
      return actual.createReadStream(...args)
    },
  }
})

const hash = (letter: string): string => letter.repeat(64)
const sent = (file: string): SentFile => ({
  hash: hash(file),
  executable: false,
  size: 1,
  modified: 0,
})

const root = mkdtempSync(join(tmpdir(), 'ocbox-whole-'))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

function fakeScan(): Scan {
  return {
    files: new Map([
      ['b.txt', { hash: hash('b'), executable: false, size: 2, modified: 0 }],
      ['a.sh', { hash: hash('a'), executable: true, size: 1, modified: 0 }],
    ]),
    skipped: [
      { path: 'z/bad', reason: 'why' },
      { path: 'a/bad', reason: 'why' },
      { path: 'm/bad', reason: 'why' },
    ],
    read: () => {
      throw new Error('nothing should be read from the scan')
    },
  }
}

describe('the whole project in changes', () => {
  it('lists the files with sizes, hashes and executable bits', () => {
    const { whole } = changesToSend(fakeScan(), new Map(), false, root)
    expect(
      whole?.files.map(({ path, size, hash, executable }) => ({ path, size, hash, executable })),
    ).toEqual([
      { path: 'b.txt', size: 2, hash: hash('b'), executable: false },
      { path: 'a.sh', size: 1, hash: hash('a'), executable: true },
    ])
  })

  it('sorts keep', () => {
    const { whole } = changesToSend(fakeScan(), new Map(), false, root)
    expect(whole?.keep).toEqual(['a/bad', 'm/bad', 'z/bad'])
  })

  it('true for a version this computer sent, for null, and for anything with replace; false for another hash', () => {
    const known = {
      files: new Map([['a.sh', sent('a')]]),
      unclear: [],
    }
    const plain = changesToSend(fakeScan(), known.files, false, root, known).whole
    expect(plain?.sentBefore('a.sh', hash('a'))).toBe(true)
    expect(plain?.sentBefore('a.sh', hash('x'))).toBe(false)
    expect(plain?.sentBefore('nowhere', hash('x'))).toBe(false)
    expect(plain?.sentBefore('nowhere', null)).toBe(true)
    expect(plain?.sentBefore('a.sh', null)).toBe(true)
    const replace = changesToSend(fakeScan(), known.files, true, root, known).whole
    expect(replace?.sentBefore('a.sh', hash('x'))).toBe(true)
  })

  it('reads nothing from disk by building it', () => {
    // The files listed are not on disk at all; building the lists still works and opens nothing.
    const before = opened.reads
    const { whole } = changesToSend(fakeScan(), new Map(), false, root)
    expect(whole?.files.map(({ path }) => path)).toEqual(['b.txt', 'a.sh'])
    expect(whole?.keep).toEqual(['a/bad', 'm/bad', 'z/bad'])
    expect(whole?.sentBefore('b.txt', null)).toBe(true)
    expect(opened.reads).toBe(before)
  })
})
