import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SCOPES } from '../../src/auth/config.js'
import { AuthMetadataStore } from '../../src/auth/metadata.js'
import { createCredentialStore, defaultCredentialKey } from '../../src/auth/runtime.js'
import {
  createLifecycleService,
  DEFAULT_PROJECT_CONFIG,
  resolveAccountStateDirectory,
} from '../../src/cli/runtime.js'
import { OperationIdSchema, SessionIdSchema } from '../../src/domain/ids.js'
import { UtcTimestampSchema } from '../../src/domain/timestamps.js'
import { CLAIMABLE_ENTRIES, LifecycleStore, projectIdForPath } from '../../src/lifecycle/index.js'
import { claimSharedLifecycleState } from '../../src/lifecycle/account-claim.js'
import { ExclusiveFileLock } from '../../src/state/exclusive-file-lock.js'

/**
 * Before `GET /v1/me` parsed its ISO-8601 expiry, the identity read always
 * failed and every hosted command fell back to the shared state root, so a
 * user's sessions live in `<state>/lifecycle/<projectId>.json`. Once the read
 * works the CLI resolves an account directory, and the sessions must follow
 * the account exactly once, never another account, and never by a failed
 * claim silently losing them.
 */
const originalEnvironment = { ...process.env }
const roots: string[] = []
const servers: Array<() => Promise<void>> = []
let root: string
let workspace: string
let stateDirectory: string
let origin: string
let subject: string

function accountKey(forSubject: string = subject): string {
  return createHash('sha256').update(forSubject).digest('hex').slice(0, 32)
}

function accountDirectory(forSubject: string = subject): string {
  return join(stateDirectory, 'accounts', accountKey(forSubject))
}

async function serve(): Promise<string> {
  const server = createServer((request, response: ServerResponse) => {
    if (request.url === '/v1/me') {
      const userId = request.headers.authorization === 'Bearer token-b' ? 'user-b' : 'user-a'
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          actor: {
            userId,
            email: `${userId}@example.test`,
            role: 'user',
            via: 'bearer',
            clientId: 'ocb_cli',
            scopes: [...DEFAULT_SCOPES],
            expiresAt: '2099-12-09T15:00:00.000Z',
          },
        }),
      )
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found' } }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const value = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  servers.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      ),
  )
  return value
}

async function seedLifecycle(directory: string, id: string): Promise<void> {
  const projectId = projectIdForPath(workspace)
  const timestamp = UtcTimestampSchema.parse(new Date().toISOString())
  await new LifecycleStore(directory, projectId).update((state) => ({
    ...state,
    activeSessionId: SessionIdSchema.parse(id),
    sessions: {
      ...state.sessions,
      [id]: {
        id: SessionIdSchema.parse(id),
        projectId,
        state: 'creating',
        bindings: [],
        currentOperationId: OperationIdSchema.parse('33333333-3333-4333-8333-333333333333'),
        providerVerifiedAt: null,
        sandboxDeletionVerifiedAt: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    },
  }))
}

const TOKEN_EXPIRES_AT = UtcTimestampSchema.parse(
  new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
)

async function setToken(token: string): Promise<void> {
  const key = defaultCredentialKey()
  await createCredentialStore().set(key, {
    accessToken: token,
    expiresAt: TOKEN_EXPIRES_AT,
    scopes: [...DEFAULT_SCOPES],
    tokenType: 'Bearer',
  })
  await new AuthMetadataStore(join(stateDirectory, 'auth.json')).save({
    schemaVersion: 1,
    issuer: origin,
    clientId: 'ocb_cli',
    scopes: [...DEFAULT_SCOPES],
    expiresAt: TOKEN_EXPIRES_AT,
    identity: key,
    updatedAt: UtcTimestampSchema.parse(new Date().toISOString()),
  })
}

async function listedSessions(): Promise<readonly string[]> {
  const flags = { 'state-dir': stateDirectory, 'api-url': origin }
  return (await (await createLifecycleService(flags)).list()).map((view) => view.session.id)
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ocbox-account-claim-'))
  roots.push(root)
  workspace = join(root, 'workspace')
  stateDirectory = join(root, 'state')
  await mkdir(workspace)
  process.env['HOME'] = join(root, 'home')
  process.env['XDG_CONFIG_HOME'] = join(root, 'config')
  process.env['XDG_STATE_HOME'] = join(root, 'state-home')
  process.env['APPDATA'] = join(root, 'appdata')
  process.env['LOCALAPPDATA'] = join(root, 'localappdata')
  process.env['USERPROFILE'] = join(root, 'userprofile')
  vi.spyOn(process, 'cwd').mockReturnValue(workspace)
  origin = await serve()
  subject = 'user-a'
  const config = DEFAULT_PROJECT_CONFIG.replace('name = "fake"', 'name = "ocbox"').replace(
    'schemaVersion = 1',
    'schemaVersion = 1\nprojectId = "44444444-4444-4444-8444-444444444444"',
  )
  await writeFile(join(workspace, 'opencloudbox.toml'), config)
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const name of Object.keys(process.env)) {
    if (!(name in originalEnvironment)) delete process.env[name]
  }
  Object.assign(process.env, originalEnvironment)
  await Promise.all(servers.splice(0).map((close) => close()))
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('claiming the shared session state for the first account', () => {
  it('lists the shared session after the identity read resolves the account', async () => {
    const legacy = '11111111-1111-4111-8111-111111111111'
    await seedLifecycle(stateDirectory, legacy)
    // `auth login` leaves `subject` out of the metadata; the first hosted
    // command reads it from /v1/me, as the real `ocbox ls` does.
    await setToken('token-a')

    expect(await listedSessions()).toEqual([legacy])

    const projectId = projectIdForPath(workspace)
    expect((await new LifecycleStore(accountDirectory(), projectId).load()).activeSessionId).toBe(
      legacy,
    )
    await expect(stat(join(stateDirectory, 'lifecycle', `${projectId}.json`))).rejects.toThrow()
    const marker = JSON.parse(
      await readFile(join(stateDirectory, 'accounts', 'claimed.json'), 'utf8'),
    ) as { owner: string }
    expect(marker.owner).toBe(accountKey())
  })

  it('never hands the claimed sessions to a second account', async () => {
    const legacy = '11111111-1111-4111-8111-111111111111'
    await seedLifecycle(stateDirectory, legacy)
    await setToken('token-a')
    expect(await listedSessions()).toEqual([legacy])

    subject = 'user-b'
    await setToken('token-b')
    expect(await listedSessions()).toEqual([])
    const projectId = projectIdForPath(workspace)
    expect(
      (await new LifecycleStore(accountDirectory(), projectId).load()).activeSessionId,
    ).toBeNull()
  })

  it('keeps a second account from claiming state its own directory already holds', async () => {
    const legacy = '11111111-1111-4111-8111-111111111111'
    const own = '22222222-2222-4222-8222-222222222222'
    await seedLifecycle(stateDirectory, legacy)
    await seedLifecycle(accountDirectory(), own)
    await setToken('token-a')

    expect(await listedSessions()).toEqual([own])
    const projectId = projectIdForPath(workspace)
    expect((await new LifecycleStore(stateDirectory, projectId).load()).activeSessionId).toBe(
      legacy,
    )
    await expect(stat(join(stateDirectory, 'accounts', 'claimed.json'))).rejects.toThrow()
  })

  it('reports a claim that another run holds instead of waiting forever or throwing', async () => {
    const legacy = '11111111-1111-4111-8111-111111111111'
    await seedLifecycle(stateDirectory, legacy)

    // A live owner holds the claim lock, so the claim times out. It reports
    // the failure instead of throwing; the caller then reads the shared root
    // for that run (covered end to end by the damaged-directory test below).
    await writeFile(
      join(stateDirectory, 'account-claim.lock'),
      `${JSON.stringify({ createdAtEpochMilliseconds: Date.now(), nonce: 'other-run', pid: 1 })}\n`,
    )
    const outcome = await claimSharedLifecycleState({
      stateDirectory,
      accountDirectory: accountDirectory(),
      owner: accountKey(),
      lock: new ExclusiveFileLock({
        timeoutMilliseconds: 50,
        pollIntervalMilliseconds: 5,
        staleLockMilliseconds: 60_000,
        createTimeoutError: () => new Error('lock timeout'),
        createCancelledError: () => new Error('lock cancelled'),
        isProcessAlive: (pid) => pid === 1,
      }),
    })
    expect(outcome.kind).toBe('fallback')
    expect(
      (await new LifecycleStore(stateDirectory, projectIdForPath(workspace)).load())
        .activeSessionId,
    ).toBe(legacy)
  })

  it('does not hide a damaged account directory behind an error', async () => {
    const legacy = '11111111-1111-4111-8111-111111111111'
    await seedLifecycle(stateDirectory, legacy)
    await setToken('token-a')
    // The account directory's parent is a file, so the move cannot create its
    // destination. The claim reports the failure and the run still lists.
    await writeFile(join(stateDirectory, 'accounts'), 'not a directory')

    expect(
      await resolveAccountStateDirectory(
        { 'state-dir': stateDirectory, 'api-url': origin },
        stateDirectory,
        true,
      ),
    ).toBe(stateDirectory)
    expect(await listedSessions()).toEqual([legacy])
    expect(
      (await new LifecycleStore(stateDirectory, projectIdForPath(workspace)).load())
        .activeSessionId,
    ).toBe(legacy)
  })

  it('claims only the per-account lifecycle state and leaves shared state in place', async () => {
    const legacy = '11111111-1111-4111-8111-111111111111'
    await seedLifecycle(stateDirectory, legacy)
    // Checkpoints, sync state, fake-provider state and auth metadata are all
    // read at the shared root by the commands that own them, so a claim must
    // not move them (see the inventory in `src/lifecycle/account-claim.ts`).
    const checkpoint = join(stateDirectory, 'ocbox-operation-checkpoints.json')
    await writeFile(checkpoint, '{"checkpoints":{},"version":1}\n')
    await mkdir(join(stateDirectory, 'sync'), { recursive: true })
    await writeFile(join(stateDirectory, 'sync', 'marker'), 'sync state\n')
    await mkdir(join(stateDirectory, 'providers'), { recursive: true })
    await writeFile(join(stateDirectory, 'providers', 'fake.json'), 'provider state\n')
    await setToken('token-a')

    expect(await listedSessions()).toEqual([legacy])
    const projectId = projectIdForPath(workspace)
    expect((await new LifecycleStore(accountDirectory(), projectId).load()).activeSessionId).toBe(
      legacy,
    )
    expect(await readFile(checkpoint, 'utf8')).toBe('{"checkpoints":{},"version":1}\n')
    expect(await readFile(join(stateDirectory, 'sync', 'marker'), 'utf8')).toBe('sync state\n')
    expect(await readFile(join(stateDirectory, 'providers', 'fake.json'), 'utf8')).toBe(
      'provider state\n',
    )
    expect((await stat(join(stateDirectory, 'auth.json'))).isFile()).toBe(true)
  })

  it('moves lifecycle last so a failed later entry never hides the sessions', () => {
    // `moveIntoAccountDirectory` moves entries in this order; the sessions must
    // be the last move so an entry that fails after them cannot leave the
    // account directory without sessions while the shared root still has them.
    // If this list grows, keep `lifecycle` at the end.
    expect(CLAIMABLE_ENTRIES.at(-1)).toBe('lifecycle')
  })

  it('lets two resolutions racing for the same account agree on one claim', async () => {
    const legacy = '11111111-1111-4111-8111-111111111111'
    await seedLifecycle(stateDirectory, legacy)
    await setToken('token-a')
    const flags = { 'state-dir': stateDirectory, 'api-url': origin }

    const [first, second] = await Promise.all([
      resolveAccountStateDirectory(flags, stateDirectory, true),
      resolveAccountStateDirectory(flags, stateDirectory, true),
    ])
    expect(first).toBe(accountDirectory())
    expect(second).toBe(accountDirectory())
    const projectId = projectIdForPath(workspace)
    expect((await new LifecycleStore(accountDirectory(), projectId).load()).activeSessionId).toBe(
      legacy,
    )
  })

  it('gives the claim to exactly one of two accounts that race', async () => {
    const legacy = '11111111-1111-4111-8111-111111111111'
    await seedLifecycle(stateDirectory, legacy)

    // Both processes see the shared state; the lock serializes them, so the
    // marker names the winner and the loser starts empty.
    const [claimedA, claimedB] = await Promise.all([
      claimSharedLifecycleState({
        stateDirectory,
        accountDirectory: accountDirectory('user-a'),
        owner: accountKey('user-a'),
      }),
      claimSharedLifecycleState({
        stateDirectory,
        accountDirectory: accountDirectory('user-b'),
        owner: accountKey('user-b'),
      }),
    ])
    expect([claimedA.kind, claimedB.kind].sort()).toEqual(['claimed', 'skipped'])
    const projectId = projectIdForPath(workspace)
    const sessionA = (await new LifecycleStore(accountDirectory('user-a'), projectId).load())
      .activeSessionId
    const sessionB = (await new LifecycleStore(accountDirectory('user-b'), projectId).load())
      .activeSessionId
    expect([sessionA, sessionB].filter((id) => id === legacy)).toHaveLength(1)
  })
})
