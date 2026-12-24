import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ProjectIdSchema, SessionIdSchema } from '../../src/domain/ids.js'
import type { CasFastApplyRequest } from '../../src/sync/cas-contract.js'
import { addResendEntries, casStatePaths, planCommandFiles } from '../../src/sync/cas-push.js'
import { readSentEntries } from '../../src/sync/command-files.js'
import { runSyncApply, type SyncContext } from '../../src/sync/service.js'

const SCOPE = 'scope'
const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex')

/**
 * A box that keeps the tree of the last push and what commands wrote since, and answers the sync
 * routes the way the hosted service does: a sent file makes the tree "changed" but is not named.
 */
class Box {
  applied = new Map<string, string>()
  held = new Map<string, string>()
  sent = new Map<string, string>()
  lanes: string[] = []
  #plan: { files: Map<string, string> } | undefined
  #pages = new Map<number, { path: string; type: string; hash?: string }[]>()

  /** What the box does with the files of a command; false means it refuses them. */
  command(files: readonly { path: string; content: Uint8Array; base: string | null }[]): boolean {
    for (const file of files) {
      const now = this.held.get(file.path) ?? null
      if (now !== file.base && now !== sha(file.content)) return false
    }
    for (const file of files) {
      this.held.set(file.path, sha(file.content))
      this.sent.set(file.path, sha(file.content))
    }
    return true
  }

  #settle(files: Map<string, string>) {
    this.applied = new Map(files)
    this.held = new Map(files)
    this.sent.clear()
  }

  #ours(path: string) {
    return this.sent.has(path) && this.sent.get(path) === this.held.get(path)
  }

  get edited(): string[] {
    return [...this.applied].filter(([path, hash]) => this.held.get(path) !== hash).map(([p]) => p)
  }

  transport() {
    return {
      sessionId: 'ses',
      scope: SCOPE,
      check: async () => {
        this.lanes.push('check')
        const named = this.edited.filter((path) => !this.#ours(path))
        const count = new Set([...this.edited, ...this.sent.keys()]).size
        return {
          version: 3,
          // The tests change the tree before every push, so it is never the applied one.
          state: 'changed',
          changedPaths: [],
          changedCount: 0,
          editedPaths: named,
          editedCount: count,
          replayed: false,
        }
      },
      fastApply: async (request: CasFastApplyRequest) => {
        this.lanes.push('fast')
        const named = new Set(request.files.map((file) => file.path as string))
        for (const path of request.deletedPaths ?? []) named.add(path)
        const stray = [...new Set([...this.edited, ...this.sent.keys()])].filter(
          (path) => !named.has(path),
        )
        if (stray.length > 0) throw new Error(`the box would answer changed: ${stray}`)
        const next = new Map(this.applied)
        for (const path of request.deletedPaths ?? []) next.delete(path)
        for (const file of request.files) if (file.type === 'file') next.set(file.path, file.hash)
        this.#settle(next)
        return {
          version: 3,
          state: 'applied',
          fingerprint: request.fingerprint,
          missing: [],
          writtenFiles: 1,
          linkedFiles: 0,
          removedFiles: 0,
          fetchedBlobs: 0,
          fetchedBytes: 0,
          replayed: false,
        }
      },
      call: async (request: { operation?: string; page?: { index: number; files: never[] } }) => {
        const page = request.page
        if (page !== undefined) {
          this.#pages.set(page.index, page.files)
          this.#plan = {
            files: new Map(
              [...this.#pages.values()]
                .flat()
                .filter((file) => file.type === 'file')
                .map((file) => [file.path, file.hash as string]),
            ),
          }
        } else if (this.#plan !== undefined) {
          this.lanes.push('full')
          this.#settle(this.#plan.files)
          this.#pages.clear()
        }
        return {
          version: 2,
          planId: `casdo_${'a'.repeat(30)}`,
          state: page === undefined ? 'succeeded' : 'uploading',
          expiresAt: Date.now() + 60_000,
          replayed: false,
          ...(page === undefined ? { fetchedBlobs: 0, fetchedBytes: 0 } : { missing: [] }),
        }
      },
    }
  }
}

let local: string
let context: SyncContext
let box: Box
beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), 'ocbox-command-files-'))
  local = join(root, 'local')
  await mkdir(local)
  box = new Box()
  const transport = box.transport()
  context = {
    providerName: 'ocbox',
    projectId: ProjectIdSchema.parse('11111111-1111-4111-8111-111111111111'),
    sessionId: SessionIdSchema.parse('22222222-2222-4222-8222-222222222222'),
    stateDirectory: join(root, 'state'),
    localRoot: local,
    remoteRoot: join(root, 'remote'),
    casTransport: transport as never,
  }
})
afterEach(async () => {
  await rm(dirname(local), { recursive: true, force: true })
})

const put = async (path: string, content: string | Uint8Array) => {
  await mkdir(dirname(join(local, path)), { recursive: true })
  await writeFile(join(local, path), content)
}
const push = async (over: { delete?: boolean; yes?: boolean } = {}) => {
  box.lanes = []
  await runSyncApply(context, 'push', {
    cliRules: [],
    delete: false,
    yes: false,
    interactive: false,
    confirm: async () => false,
    pause: async () => {},
    ...over,
  })
  return box.lanes
}
const plan = () => planCommandFiles(context, SCOPE)
const sentPaths = async () => [
  ...(await readSentEntries(casStatePaths(context, SCOPE).sentPath)).keys(),
]
/** One `exec --sync`: plan, send, record. */
const send = async () => {
  const next = await plan()
  expect(next.action).toBe('send')
  expect(box.command(next.files)).toBe(true)
  await next.sent()
  return next.files.map((file) => file.path)
}

describe('what a command can carry', () => {
  it('needs a first push, then sends only what changed since the last send', async () => {
    await put('a.txt', 'one')
    await put('src/b.txt', 'b')
    expect((await plan()).action).toBe('push')
    await push()
    expect((await plan()).action).toBe('none')
    await put('a.txt', 'two')
    await put('src/new/c.txt', 'c')
    const first = await plan()
    expect(first.files.map(({ path, base }) => [path, base])).toEqual([
      ['a.txt', sha('one')],
      ['src/new/c.txt', null],
    ])
    await send()
    expect((await plan()).action).toBe('none')
    await put('a.txt', 'three')
    expect((await plan()).files.map(({ path, base }) => [path, base])).toEqual([
      ['a.txt', sha('two')],
    ])
    expect(await send()).toEqual(['a.txt'])
    // Back to what the last push held: still an edit, because the box holds the sent version.
    await put('a.txt', 'one')
    expect(await send()).toEqual(['a.txt'])
    expect(box.held.get('a.txt')).toBe(sha('one'))
  })

  it.each([
    ['a deleted file', async () => rm(join(local, 'a.txt'))],
    ['an empty directory', async () => mkdir(join(local, 'empty'))],
    ['a file too large', async () => put('big.bin', randomBytes(60_000))],
    [
      'a file that became a directory',
      async () => {
        await rm(join(local, 'a.txt'))
        await put('a.txt/inner.txt', 'x')
      },
    ],
    [
      'more than 50 files',
      async () => {
        for (let index = 0; index < 51; index += 1) await put(`many/${index}.txt`, `${index}`)
      },
    ],
    [
      'a settled conflict the box has not recorded',
      async () => {
        const { resendPath } = casStatePaths(context, SCOPE)
        await addResendEntries(resendPath, [['a.txt', sha('one')]])
      },
    ],
  ])('leaves %s to the push', async (_what, change) => {
    await put('a.txt', 'one')
    await push()
    await change()
    expect((await plan()).action).toBe('push')
  })

  it('never sends an ignored file', async () => {
    await put('.gitignore', 'secret.txt\n')
    await push()
    await put('secret.txt', 'x')
    expect((await plan()).action).toBe('none')
  })

  it('is refused by the box when the file changed there', async () => {
    await put('a.txt', 'one')
    await push()
    box.held.set('a.txt', sha('edited in the box'))
    await put('a.txt', 'two')
    expect(box.command((await plan()).files)).toBe(false)
  })

  it('treats a lost record as one refused send, never as a lost edit', async () => {
    await put('a.txt', 'one')
    await push()
    await put('a.txt', 'two')
    await send()
    await rm(casStatePaths(context, SCOPE).sentPath)
    await put('a.txt', 'three')
    expect(box.command((await plan()).files)).toBe(false)
    expect(await push()).toEqual(['check', 'fast'])
    expect((await plan()).action).toBe('none')
  })
})

describe('a push after files went with commands', () => {
  beforeEach(async () => {
    await put('a.txt', 'one')
    await put('b.txt', 'b')
    await push()
    await put('a.txt', 'two')
    await put('new.txt', 'n')
    await send()
  })

  it('records them, though nothing changed since', async () => {
    expect(await push()).toEqual(['check', 'fast'])
    expect([...box.applied.keys()].sort()).toEqual(['a.txt', 'b.txt', 'new.txt'])
    expect(await sentPaths()).toEqual([])
    expect((await plan()).action).toBe('none')
  })

  it('takes a later edit and an undone edit as its own', async () => {
    await put('a.txt', 'one')
    await put('new.txt', 'n2')
    expect(await push()).toEqual(['check', 'fast'])
    expect(box.applied.get('a.txt')).toBe(sha('one'))
    expect(box.applied.get('new.txt')).toBe(sha('n2'))
  })

  it('still refuses when the box edited one of them', async () => {
    box.held.set('a.txt', sha('edited in the box'))
    await put('a.txt', 'three')
    await expect(push()).rejects.toMatchObject({ code: 'SYNC_CONFLICT' })
    expect(box.held.get('a.txt')).toBe(sha('edited in the box'))
  })

  it('asks before it removes one that was deleted locally', async () => {
    await rm(join(local, 'new.txt'))
    expect((await plan()).action).toBe('push')
    await expect(push()).rejects.toMatchObject({
      code: 'SYNC_CONFLICT',
      message: expect.stringContaining('new.txt'),
    })
    expect(await push({ delete: true, yes: true })).toEqual(['check', 'full'])
    expect(box.held.has('new.txt')).toBe(false)
    expect((await plan()).action).toBe('none')
  })
})
