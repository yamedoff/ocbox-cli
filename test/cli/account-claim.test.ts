import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveSessionSelection } from '../../src/agents/codex/io.js'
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
import { OcboxError } from '../../src/errors/index.js'
import { LoginRequiredError, SAVED_LOGIN_REFUSED_MESSAGE } from '../../src/auth/errors.js'
import {
  AccountStateClaimError,
  claimSharedLifecycleState,
  UnconfirmedAccountError,
} from '../../src/lifecycle/account-claim.js'
import { CLAIMABLE_ENTRIES, LifecycleStore, projectIdForPath } from '../../src/lifecycle/index.js'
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
      // The token `token-refused` is a saved login the server no longer
      // accepts, answered the way the Worker refuses a dead bearer: flat, with
      // a reason code and a request reference.
      if (request.headers.authorization === 'Bearer token-refused') {
        response.writeHead(401, {
          'content-type': 'application/json',
          'www-authenticate': 'Bearer',
          'x-request-id': 'req_abcdef123456',
        })
        response.end(
          JSON.stringify({
            code: 'AUTH_REFUSED',
            message: 'server wording that must not be shown',
            nextStep: 'server next step that must not be shown',
            reasonCode: 'auth_token_invalid',
            requestId: 'req_abcdef123456',
            retryable: false,
          }),
        )
        return
      }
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

async function setToken(token: string, options: { subject?: boolean } = {}): Promise<void> {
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
    // Default: `auth login` predates the cached subject (or ran offline), so
    // the first hosted command learns the account from `/v1/me`.
    ...(options.subject === true ? { subject: token === 'token-b' ? 'user-b' : 'user-a' } : {}),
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
    // the failure instead of throwing, and the shared root is left untouched:
    // no marker, the sessions still there, nothing moved.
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
    expect(outcome.kind).toBe('failed')
    expect(
      (await new LifecycleStore(stateDirectory, projectIdForPath(workspace)).load())
        .activeSessionId,
    ).toBe(legacy)
    await expect(stat(join(stateDirectory, 'accounts', 'claimed.json'))).rejects.toThrow()
  })

  it('settles an account that already has state in its own folder without the claim lock', async () => {
    // Scenario 1 from the re-review: a run that resolved to the shared root
    // while the account folder already had state wrote a new box list there,
    // where no later claim could ever move it. The account's own state is now
    // answered before any lock, and nothing touches the shared root.
    const legacy = '11111111-1111-4111-8111-111111111111'
    const own = '22222222-2222-4222-8222-222222222222'
    await seedLifecycle(stateDirectory, legacy)
    await seedLifecycle(accountDirectory(), own)
    await setToken('token-a')

    expect(
      await resolveAccountStateDirectory(
        { 'state-dir': stateDirectory, 'api-url': origin },
        stateDirectory,
        true,
      ),
    ).toBe(accountDirectory())
    expect(await listedSessions()).toEqual([own])
    const shared = await new LifecycleStore(stateDirectory, projectIdForPath(workspace)).load()
    expect(shared.activeSessionId).toBe(legacy)
    expect(Object.keys(shared.sessions)).toEqual([legacy])
    await expect(stat(join(stateDirectory, 'account-claim.lock'))).rejects.toThrow()
  })

  it('fails closed with a typed retryable error instead of writing outside the account', async () => {
    // The claim cannot complete for a fresh account while the shared root
    // still holds the legacy sessions. The resolver must throw (never return
    // the shared root, which the old code did), and must leave the shared root
    // exactly as it was: no marker, no new state.
    const legacy = '11111111-1111-4111-8111-111111111111'
    await seedLifecycle(stateDirectory, legacy)
    await setToken('token-b')

    // A live owner holds the claim lock, so the resolver's own claim times
    // out (the default 5 s wait). It must wait, then fail closed.
    await writeFile(
      join(stateDirectory, 'account-claim.lock'),
      `${JSON.stringify({ createdAtEpochMilliseconds: Date.now(), nonce: 'other-run', pid: 1 })}\n`,
    )
    await expect(
      resolveAccountStateDirectory(
        { 'state-dir': stateDirectory, 'api-url': origin },
        stateDirectory,
        true,
      ),
    ).rejects.toMatchObject({
      code: 'OPERATION_CONFLICT',
      message: expect.stringContaining('Could not move this machine'),
      retryable: true,
    })
    const shared = await new LifecycleStore(stateDirectory, projectIdForPath(workspace)).load()
    expect(shared.activeSessionId).toBe(legacy)
    expect(Object.keys(shared.sessions)).toEqual([legacy])
    await expect(stat(join(stateDirectory, 'accounts', 'claimed.json'))).rejects.toThrow()
    await expect(stat(accountDirectory('user-b'))).rejects.toThrow()
  })

  it('does not hide a damaged account directory behind an error', async () => {
    const legacy = '11111111-1111-4111-8111-111111111111'
    await seedLifecycle(stateDirectory, legacy)
    await setToken('token-a')
    // The account directory's parent is a file, so the move cannot create its
    // destination. The command fails closed with a typed, retryable error and
    // the sessions stay where they were, instead of a silent shared-root read.
    await writeFile(join(stateDirectory, 'accounts'), 'not a directory')

    await expect(
      resolveAccountStateDirectory(
        { 'state-dir': stateDirectory, 'api-url': origin },
        stateDirectory,
        true,
      ),
    ).rejects.toMatchObject({
      code: 'OPERATION_CONFLICT',
      message: expect.stringContaining('Could not move this machine'),
      retryable: true,
    })
    expect(
      (await new LifecycleStore(stateDirectory, projectIdForPath(workspace)).load())
        .activeSessionId,
    ).toBe(legacy)
    // No marker and no account state were written anywhere.
    await expect(stat(join(stateDirectory, 'accounts', 'claimed.json'))).rejects.toThrow()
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

  it('never hands a second account a box list written to the shared root before the claim', async () => {
    // Scenario 2 from the re-review: one account writes a box list to the
    // shared root while no marker exists, and the next account to claim the
    // folder inherits it. An unknown-subject run now fails closed whether or
    // not a marker exists, so it can never be the run that writes there.
    const legacy = '11111111-1111-4111-8111-111111111111'
    await seedLifecycle(stateDirectory, legacy)
    await setToken('token-a', { subject: true })
    expect(await listedSessions()).toEqual([legacy])
    // The claim moved the legacy file out of the shared root and marked the
    // folder as account A's.
    const projectId = projectIdForPath(workspace)
    await expect(stat(join(stateDirectory, 'lifecycle', `${projectId}.json`))).rejects.toThrow()

    // Account B logs in while the identity read cannot reach an answer, so no
    // subject is cached. The old resolver returned the shared root here, which
    // that run would then read and write.
    await setToken('token-b')
    const unreachable = { 'state-dir': stateDirectory, 'api-url': origin.replace(/:\d+$/, ':1') }
    await expect(
      resolveAccountStateDirectory(unreachable, stateDirectory, true),
    ).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      message: expect.stringContaining('Could not confirm the signed-in account'),
      retryable: true,
    })
    // Nothing was written to the shared root, and the owner's box list is
    // still exactly the one legacy box list.
    await expect(stat(join(stateDirectory, 'lifecycle'))).rejects.toThrow()
    const owner = await new LifecycleStore(accountDirectory('user-a'), projectId).load()
    expect(owner.activeSessionId).toBe(legacy)
    expect(Object.keys(owner.sessions)).toEqual([legacy])
  })

  it('skips a marker owned by another account before the claim lock, answering fast under contention', async () => {
    // Decision C: a second account must not wait 5 s for the claim lock (then
    // fail closed) only to learn its own folder is the answer. The marker is
    // read first, so the skip is immediate and the lock is never created.
    const legacy = '11111111-1111-4111-8111-111111111111'
    await seedLifecycle(stateDirectory, legacy)
    await setToken('token-a')
    expect(await listedSessions()).toEqual([legacy])

    await writeFile(
      join(stateDirectory, 'account-claim.lock'),
      `${JSON.stringify({ createdAtEpochMilliseconds: Date.now(), nonce: 'other-run', pid: 1 })}\n`,
    )
    subject = 'user-b'
    await setToken('token-b')
    const started = Date.now()
    const outcome = await claimSharedLifecycleState({
      stateDirectory,
      accountDirectory: accountDirectory('user-b'),
      owner: accountKey('user-b'),
    })
    const elapsed = Date.now() - started
    expect(outcome).toEqual({
      kind: 'skipped',
      reason: 'shared state was claimed by another account',
    })
    expect(elapsed).toBeLessThan(1_000)
    expect(await listedSessions()).toEqual([])
  })

  it('refuses the shared root for an unknown subject even before any account resolved there', async () => {
    // Walk B (OCB-K16): on a machine no account has resolved on yet, the
    // first-ever login's identity read fails, so there is no subject and no
    // marker. Returning the shared root here let an offline command write a
    // box record there, and the next account to sign in claimed the folder
    // whole. The resolver must refuse instead, so nothing lands there.
    const legacy = '11111111-1111-4111-8111-111111111111'
    await seedLifecycle(stateDirectory, legacy)
    await setToken('token-a')
    // A refused identity read: the stored token is not accepted.
    const flags = { 'state-dir': stateDirectory, 'api-url': origin.replace(/:\d+$/, ':1') }
    const error = await resolveAccountStateDirectory(flags, stateDirectory, true).catch(
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(UnconfirmedAccountError)
    expect(error).toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: true,
      details: {
        reasonCode: 'account_state_unconfirmed',
        // Both remedies name the account: the retry reaches /v1/me once the
        // network is back, and a fresh login re-reads the identity with the
        // new token even when the retry keeps failing for another reason.
        nextStep: expect.stringContaining('Check your connection and retry'),
      },
    })
    expect((error as OcboxError).details?.['nextStep']).toContain(
      'run `ocbox auth logout` then `ocbox auth login`',
    )
    // The legacy sessions are untouched, still unclaimed and unmarked.
    expect(
      await new LifecycleStore(stateDirectory, projectIdForPath(workspace)).load(),
    ).toMatchObject({ activeSessionId: legacy })
    await expect(stat(join(stateDirectory, 'accounts', 'claimed.json'))).rejects.toThrow()
    // Nothing was written into the account tree either.
    await expect(stat(join(stateDirectory, 'accounts'))).rejects.toThrow()
  })

  it('says a 401 on /v1/me means the saved login needs a fresh login, not that nobody is signed in', async () => {
    // The token exchanged at login is accepted, the credential is stored, but
    // `/v1/me` refuses it: the login is dead (expired, revoked, or its session
    // ended) even though a credential was presented. The generic
    // "Authentication is required; run `ocbox auth login`" would read like
    // nobody signed in, so the resolver says what actually happened.
    await setToken('token-refused')
    const error = await resolveAccountStateDirectory(
      { 'state-dir': stateDirectory, 'api-url': origin },
      stateDirectory,
      true,
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(LoginRequiredError)
    expect(error).toMatchObject({
      code: 'AUTH_REQUIRED',
      message: SAVED_LOGIN_REFUSED_MESSAGE,
    })
    expect(SAVED_LOGIN_REFUSED_MESSAGE).toBe(
      'The saved login is no longer valid; run `ocbox auth login` again',
    )
    // The server's own wording and next step are never echoed.
    expect(JSON.stringify(error)).not.toContain('server wording')
    expect(JSON.stringify(error)).not.toContain('server next step')
    // A 401 is not an unknown subject: it fails like a dead login, not with
    // the offline-account refusal.
    expect(error).not.toBeInstanceOf(UnconfirmedAccountError)
    // The transport compared and cleared the refused credential, exactly as
    // before; only the wording changed.
    expect(await createCredentialStore().get(defaultCredentialKey())).toBeNull()
  })

  it('never lets an offline first login hand its box record to the next account (walk B)', async () => {
    // The whole walk, end to end: first-ever login with an unreachable
    // `/v1/me`, an offline command that would write a box record, then a
    // second account signing in. On the base commit the offline command got
    // the shared root, wrote a box list there (no marker existed), and account
    // B's claim inherited it. Now the offline command fails closed before
    // touching anything, so account B starts empty and account A's record is
    // never written anywhere it could be inherited from.
    const flags = { 'state-dir': stateDirectory, 'api-url': origin }
    const unreachable = { 'state-dir': stateDirectory, 'api-url': origin.replace(/:\d+$/, ':1') }

    // 1. First-ever login: the metadata carries no subject and `/v1/me` is
    // unreachable.
    await setToken('token-a')
    await expect(
      resolveAccountStateDirectory(unreachable, stateDirectory, true),
    ).rejects.toBeInstanceOf(UnconfirmedAccountError)
    // The box record the offline command would have written never lands: no
    // shared lifecycle state, no marker, no account tree.
    await expect(stat(join(stateDirectory, 'lifecycle'))).rejects.toThrow()
    await expect(stat(join(stateDirectory, 'accounts', 'claimed.json'))).rejects.toThrow()

    // 2. Account B signs in while the service is reachable. B claims the
    // folder and starts empty; there is nothing of A's to inherit.
    await setToken('token-b')
    expect(await listedSessions()).toEqual([])
    const projectId = projectIdForPath(workspace)
    expect(
      (await new LifecycleStore(accountDirectory('user-b'), projectId).load()).activeSessionId,
    ).toBeNull()

    // 3. Account A comes back online: its own (empty) folder is the answer,
    // never the shared root.
    subject = 'user-a'
    await setToken('token-a')
    expect(await resolveAccountStateDirectory(flags, stateDirectory, true)).toBe(
      accountDirectory('user-a'),
    )
    expect(await listedSessions()).toEqual([])
  })

  it('finds the selected Session after the claim from the account directory agent setup reads', async () => {
    // Scenario 3 from the re-review: `resolveSessionSelection` read the shared
    // `<state>/lifecycle/<projectId>.json`, so after the claim the file was
    // gone and setup refused with "not recorded in lifecycle state".
    const legacy = '11111111-1111-4111-8111-111111111111'
    await seedLifecycle(stateDirectory, legacy)
    // The subject is cached (as `auth login` now does), so the claim can run
    // from an account whose identity read is unreachable; the folders still
    // move. With no cached subject and the read failing, the pre-change code
    // stayed on the shared root and never claimed, which is the behaviour this
    // test distinguishes from.
    await setToken('token-a', { subject: true })
    const flags = { 'state-dir': stateDirectory, 'api-url': origin.replace(/:\d+$/, ':1') }
    const lifecycleStateDirectory = await resolveAccountStateDirectory(flags, stateDirectory, true)
    expect(lifecycleStateDirectory).toBe(accountDirectory())
    await expect(
      resolveSessionSelection(lifecycleStateDirectory, workspace, undefined),
    ).resolves.toEqual({ sessionId: legacy, recorded: true })
    await expect(
      resolveSessionSelection(lifecycleStateDirectory, workspace, legacy),
    ).resolves.toEqual({ sessionId: legacy, recorded: true })
    // The shared root is now empty, which is exactly what the old read followed.
    await expect(resolveSessionSelection(stateDirectory, workspace, undefined)).resolves.toEqual({
      sessionId: null,
      recorded: false,
    })
  })

  it('reports a claim failure as a typed OcboxError with the fixed reason code', async () => {
    const legacy = '11111111-1111-4111-8111-111111111111'
    await seedLifecycle(stateDirectory, legacy)
    await setToken('token-a')
    await writeFile(join(stateDirectory, 'accounts'), 'not a directory')
    const error = await resolveAccountStateDirectory(
      { 'state-dir': stateDirectory, 'api-url': origin },
      stateDirectory,
      true,
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(OcboxError)
    expect(error).toBeInstanceOf(AccountStateClaimError)
    // The raw claim reason (an errno or marker text) stays in the trace; the
    // typed error carries the stable public reason code instead of publishing
    // an unread field.
    expect((error as OcboxError).details?.['reasonCode']).toBe('account_state_claim_failed')
    expect(error as OcboxError).not.toHaveProperty('claimReason')
    // The next step names the obstruction a claim can actually hit, not only
    // permissions and disk space: here a file sits where the account folder
    // belongs. `auth status` would not show the account, so it is not named.
    const nextStep = (error as OcboxError).details?.['nextStep']
    expect(nextStep).toEqual(expect.stringContaining('nothing is in the way'))
    expect(nextStep).toEqual(expect.stringContaining('`claimed.json`'))
    expect(nextStep).not.toMatch(/auth status/)
  })

  it('marks a fresh install as the first account’s before anything is written there', async () => {
    // LEAK2 from the re-review: on a fresh install account A runs offline with
    // an unknown subject, writes a box list to the shared root (no marker
    // exists yet, so that pre-claim fallback applies), then account B signs in
    // and would claim the whole folder including A's box. Resolving account A
    // once must record the marker even though there was nothing to move.
    const flags = { 'state-dir': stateDirectory, 'api-url': origin }
    await setToken('token-a')
    // A fresh install: no shared lifecycle state, no marker.
    expect(await resolveAccountStateDirectory(flags, stateDirectory, true)).toBe(
      accountDirectory('user-a'),
    )
    const marker = JSON.parse(
      await readFile(join(stateDirectory, 'accounts', 'claimed.json'), 'utf8'),
    ) as { owner: string }
    expect(marker.owner).toBe(accountKey('user-a'))

    // A later login leaves the metadata subjectless again (it ran offline, or
    // the server sent a refused id). Account A's command then cannot confirm
    // the subject, so it fails closed instead of writing its box list to the
    // shared root, where account B's claim would inherit it.
    await setToken('token-a')
    const unreachable = { 'state-dir': stateDirectory, 'api-url': origin.replace(/:\d+$/, ':1') }
    await expect(
      resolveAccountStateDirectory(unreachable, stateDirectory, true),
    ).rejects.toBeInstanceOf(UnconfirmedAccountError)

    // Account B signs in and must not see A's box list.
    subject = 'user-b'
    await setToken('token-b')
    expect(await listedSessions()).toEqual([])
    const projectId = projectIdForPath(workspace)
    expect(
      (await new LifecycleStore(accountDirectory('user-b'), projectId).load()).activeSessionId,
    ).toBeNull()
  })

  it('reports a fresh install’s marker write as a claim instead of a skip', async () => {
    // The run that writes the marker on a fresh install moves nothing, but it
    // still claims the folder: with OCBOX_TRACE=1 the account-state line must
    // say so, or a reader debugging the marker sees `claim: skipped` on the
    // very run that wrote it. Nothing is written to the shared root.
    const flags = { 'state-dir': stateDirectory, 'api-url': origin }
    await setToken('token-a')
    const outcome = await claimSharedLifecycleState({
      stateDirectory,
      accountDirectory: accountDirectory('user-a'),
      owner: accountKey('user-a'),
    })
    expect(outcome).toEqual({ kind: 'claimed', reason: 'claim marker written' })
    expect(
      JSON.parse(await readFile(join(stateDirectory, 'accounts', 'claimed.json'), 'utf8')),
    ).toMatchObject({ owner: accountKey('user-a') })
    expect(await resolveAccountStateDirectory(flags, stateDirectory, true)).toBe(
      accountDirectory('user-a'),
    )
  })

  it('fails closed when the marker cannot be written and nothing moved', async () => {
    // A failed marker write with nothing moved used to skip, which left the
    // folder unowned: the window walk B exploited. One retry covers a transient
    // refusal; if both attempts fail, the run fails closed like a failed move,
    // so it never carries on as the owner of a folder the marker does not name.
    await setToken('token-a')
    // A directory cannot be replaced by a file, so the atomic marker write
    // fails deterministically on every platform.
    await mkdir(join(stateDirectory, 'accounts', 'claimed.json'), { recursive: true })
    await expect(
      resolveAccountStateDirectory(
        { 'state-dir': stateDirectory, 'api-url': origin },
        stateDirectory,
        true,
      ),
    ).rejects.toMatchObject({
      code: 'OPERATION_CONFLICT',
      retryable: true,
      details: { reasonCode: 'account_state_claim_failed' },
    })
    // A later retry with the obstruction gone claims normally, and the shared
    // root never held any state in either attempt.
    await rm(join(stateDirectory, 'accounts', 'claimed.json'), { recursive: true, force: true })
    expect(
      await resolveAccountStateDirectory(
        { 'state-dir': stateDirectory, 'api-url': origin },
        stateDirectory,
        true,
      ),
    ).toBe(accountDirectory('user-a'))
  })

  it('keeps the moved sessions when only the marker cannot be written', async () => {
    // The state already moved, so a marker that cannot be written must not
    // turn this into a shared-root read. The claim reports the marker failure
    // and the account directory owns the sessions; a later second account
    // finds nothing left to move.
    const legacy = '11111111-1111-4111-8111-111111111111'
    await seedLifecycle(stateDirectory, legacy)
    await setToken('token-a')
    await mkdir(join(stateDirectory, 'accounts', 'claimed.json'), { recursive: true })
    expect(
      await resolveAccountStateDirectory(
        { 'state-dir': stateDirectory, 'api-url': origin },
        stateDirectory,
        true,
      ),
    ).toBe(accountDirectory('user-a'))
    expect(
      (await new LifecycleStore(accountDirectory('user-a'), projectIdForPath(workspace)).load())
        .activeSessionId,
    ).toBe(legacy)
    expect(
      (await new LifecycleStore(stateDirectory, projectIdForPath(workspace)).load())
        .activeSessionId,
    ).toBeNull()
  })
})
