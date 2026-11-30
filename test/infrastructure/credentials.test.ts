import { lstat, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CredentialProtectionError,
  type CredentialStore,
  type HostedOAuthCredential,
  type HostedOAuthCredentialKey,
  HostedOAuthCredentialStore,
  type OsCredentialAdapter,
  ProtectedFileCredentialStore,
  type ProtectedPathKind,
  type WindowsAclProtector,
} from '../../src/credentials/index.js'
import { PowerShellWindowsAclProtector } from '../../src/credentials/windows-acl.js'

const temporaryDirectories: string[] = []
const KEY: HostedOAuthCredentialKey = {
  kind: 'hosted-oauth',
  provider: 'opencloudbox',
  accountId: 'account-1',
}
const CREDENTIAL: HostedOAuthCredential = {
  tokenType: 'Bearer',
  accessToken: 'opaque-access-value',
  refreshToken: 'opaque-refresh-value',
  expiresAt: '2026-09-05T12:00:00.000Z' as HostedOAuthCredential['expiresAt'],
  scopes: ['sandboxes:write'],
}

async function temporaryDirectory(): Promise<string> {
  const { mkdtemp } = await import('node:fs/promises')
  const directory = await mkdtemp(join(tmpdir(), 'ocbox-credentials-'))
  temporaryDirectories.push(directory)
  return directory
}

class SequenceAclProtector implements WindowsAclProtector {
  readonly calls: Array<{ path: string; kind: ProtectedPathKind }> = []
  readonly #results: boolean[]

  constructor(results: boolean[]) {
    this.#results = results
  }

  protectAndVerify(path: string, kind: ProtectedPathKind): Promise<boolean> {
    this.calls.push({ path, kind })
    return Promise.resolve(this.#results.shift() ?? true)
  }
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe('credential stores', () => {
  it.runIf(process.platform === 'win32')(
    'rejects missing paths and path kinds through the real Windows ACL boundary',
    async () => {
      const directory = await temporaryDirectory()
      const file = join(directory, 'empty-file')
      await writeFile(file, '')
      const protector = new PowerShellWindowsAclProtector()
      // Concurrent callers must receive the verification for their own path,
      // even when one request fails and retires the reused worker.
      expect(
        await Promise.all([
          protector.protectAndVerify(directory, 'directory'),
          protector.protectAndVerify(file, 'file'),
          protector.protectAndVerify(file, 'directory'),
        ]),
      ).toEqual([true, true, false])
      expect(await protector.protectAndVerify(join(directory, 'missing'), 'file')).toBe(false)
      expect(await protector.protectAndVerify(file, 'directory')).toBe(false)
      expect(await protector.protectAndVerify(directory, 'file')).toBe(false)
    },
    30_000,
  )

  it.runIf(process.platform === 'win32')(
    'round-trips through real Windows ACL protection',
    async () => {
      const directory = join(await temporaryDirectory(), "spaces & 'quoted' directory")
      const store = new ProtectedFileCredentialStore(directory)
      await store.set(KEY, CREDENTIAL)
      expect(await store.get(KEY)).toEqual(CREDENTIAL)
      await store.delete(KEY)
      expect(await store.get(KEY)).toBeNull()
    },
    30_000,
  )

  it('round-trips hosted OAuth through a verified protected-file fallback', async () => {
    const directory = await temporaryDirectory()
    const acl = new SequenceAclProtector([])
    const store = new ProtectedFileCredentialStore(directory, {
      platform: 'win32',
      windowsAclProtector: acl,
    })

    await store.set(KEY, CREDENTIAL)
    expect(await store.get(KEY)).toEqual(CREDENTIAL)
    expect((await readdir(directory)).filter((name) => name.endsWith('.json'))).toHaveLength(1)
    expect(acl.calls.some((call) => call.kind === 'file')).toBe(true)
  })

  it('fails closed and removes temporary material when permission verification fails', async () => {
    const directory = await temporaryDirectory()
    // Directory passes; the temporary file fails on the first try and the retry.
    const acl = new SequenceAclProtector([true, false, false])
    const store = new ProtectedFileCredentialStore(directory, {
      platform: 'win32',
      windowsAclProtector: acl,
    })

    await expect(store.set(KEY, CREDENTIAL)).rejects.toBeInstanceOf(CredentialProtectionError)
    expect(await readdir(directory)).toEqual([])
  })

  it('retries a failed ACL answer once before refusing', async () => {
    const directory = await temporaryDirectory()
    const acl = new SequenceAclProtector([false])
    const store = new ProtectedFileCredentialStore(directory, {
      platform: 'win32',
      windowsAclProtector: acl,
    })
    await store.set(KEY, CREDENTIAL)
    expect(await store.get(KEY)).toEqual(CREDENTIAL)
  })

  it('verifies an unchanged credential path once per process, again after it changes', async () => {
    const directory = await temporaryDirectory()
    const acl = new SequenceAclProtector([])
    const store = new ProtectedFileCredentialStore(directory, {
      platform: 'win32',
      windowsAclProtector: acl,
    })
    await store.set(KEY, CREDENTIAL)
    await store.get(KEY)
    const afterFirstRead = acl.calls.length
    await store.get(KEY)
    await store.get(KEY)
    // Repeated reads of the same directory and file cost no helper call.
    expect(acl.calls.length).toBe(afterFirstRead)
    // Another store in the same process shares the verification.
    await new ProtectedFileCredentialStore(directory, {
      platform: 'win32',
      windowsAclProtector: acl,
    }).get(KEY)
    expect(acl.calls.length).toBe(afterFirstRead)
    // Rewriting replaces the file (new inode), so it is verified again.
    await store.set(KEY, { ...CREDENTIAL, accessToken: 'rotated-access-value' })
    expect(acl.calls.length).toBeGreaterThan(afterFirstRead)
    expect(await store.get(KEY)).toMatchObject({ accessToken: 'rotated-access-value' })
  })

  describe('verification remembered across processes', () => {
    // A fresh protector stands for a new process: it has no in-memory record, so only
    // the verification file can spare it the helper call.
    async function setup() {
      const directory = await temporaryDirectory()
      const ledgerDirectory = await temporaryDirectory()
      const verificationFile = join(ledgerDirectory, 'cache', 'credential-acl-verified.json')
      const open = (acl: WindowsAclProtector, file: string | null = verificationFile) =>
        new ProtectedFileCredentialStore(directory, {
          platform: 'win32',
          windowsAclProtector: acl,
          ...(file === null ? {} : { verificationFile: file }),
        })
      const first = new SequenceAclProtector([])
      await open(first).set(KEY, CREDENTIAL)
      expect(first.calls.length).toBeGreaterThan(0)
      const [fileName] = (await readdir(directory)).filter((name) => name.endsWith('.json'))
      return { directory, verificationFile, open, credentialPath: join(directory, fileName ?? '') }
    }

    it('skips the helper for a directory and file it already verified and nobody touched', async () => {
      const { open } = await setup()
      const next = new SequenceAclProtector([])
      expect(await open(next).get(KEY)).toEqual(CREDENTIAL)
      expect(await open(next).get(KEY)).toEqual(CREDENTIAL)
      expect(next.calls).toEqual([])
    })

    it('verifies again after the credential is written, in whatever way', async () => {
      const { open, credentialPath } = await setup()

      // The store rewrites it (a token refresh): new file, new identity.
      const rewriter = new SequenceAclProtector([])
      await open(rewriter).set(KEY, { ...CREDENTIAL, accessToken: 'rotated-access-value' })
      const afterRewrite = new SequenceAclProtector([])
      expect(await open(afterRewrite).get(KEY)).toMatchObject({
        accessToken: 'rotated-access-value',
      })
      // The rewrite verified the new file and the directory itself; the next process is spared.
      expect(afterRewrite.calls).toEqual([])

      // Another program changes the content: size and times change.
      await writeFile(credentialPath, `${JSON.stringify({ tampered: true })}\n`)
      const afterEdit = new SequenceAclProtector([])
      await expect(open(afterEdit).get(KEY)).rejects.toThrow()
      expect(afterEdit.calls.some((call) => call.kind === 'file')).toBe(true)

      // Another program only touches the file (an ACL rewrite changes these times too).
      const touched = await setup()
      const later = new Date(Date.now() + 60_000)
      await utimes(touched.credentialPath, later, later)
      const afterTouch = new SequenceAclProtector([])
      expect(await touched.open(afterTouch).get(KEY)).toEqual(CREDENTIAL)
      expect(afterTouch.calls.some((call) => call.kind === 'file')).toBe(true)
    })

    it('stays a hard failure when the rights are wrong, whatever was remembered before', async () => {
      const { open, credentialPath } = await setup()
      // Remembered as good, then the file changes and the helper now says the rights are wrong.
      await writeFile(credentialPath, `${JSON.stringify({ changed: true })}\n`)
      const failing = new SequenceAclProtector([false, false])
      await expect(open(failing).get(KEY)).rejects.toBeInstanceOf(CredentialProtectionError)

      // The failed path is not remembered: the next process checks again instead of trusting it.
      const retry = new SequenceAclProtector([false, false])
      await expect(open(retry).get(KEY)).rejects.toBeInstanceOf(CredentialProtectionError)
      expect(retry.calls.some((call) => call.kind === 'file')).toBe(true)
    })

    it('treats a missing or corrupt verification file as nothing remembered', async () => {
      const { open, verificationFile } = await setup()
      await writeFile(verificationFile, '{not json')
      const corrupt = new SequenceAclProtector([])
      expect(await open(corrupt).get(KEY)).toEqual(CREDENTIAL)
      expect(corrupt.calls.length).toBeGreaterThan(0)

      await rm(verificationFile, { force: true })
      const missing = new SequenceAclProtector([])
      expect(await open(missing).get(KEY)).toEqual(CREDENTIAL)
      expect(missing.calls.length).toBeGreaterThan(0)
    })

    it('remembers nothing across processes unless a verification file is given', async () => {
      const { open } = await setup()
      const withoutFile = new SequenceAclProtector([])
      expect(await open(withoutFile, null).get(KEY)).toEqual(CREDENTIAL)
      expect(withoutFile.calls.length).toBeGreaterThan(0)
    })
  })

  it.runIf(process.platform !== 'win32')('enforces Unix 0700/0600 modes', async () => {
    const directory = await temporaryDirectory()
    const store = new ProtectedFileCredentialStore(directory, { platform: 'unix' })
    await store.set(KEY, CREDENTIAL)

    const [fileName] = await readdir(directory)
    expect((await lstat(directory)).mode & 0o777).toBe(0o700)
    expect((await lstat(join(directory, fileName ?? 'missing'))).mode & 0o777).toBe(0o600)
  })

  it('uses the OS adapter when available and never silently downgrades after failure', async () => {
    let fallbackCalls = 0
    const fallback: CredentialStore = {
      get: async () => {
        fallbackCalls += 1
        return null
      },
      set: async () => {
        fallbackCalls += 1
      },
      delete: async () => {
        fallbackCalls += 1
      },
    }
    const osAdapter: OsCredentialAdapter = {
      available: true,
      get: async () => {
        throw new Error('OS store unavailable')
      },
      set: async () => {
        throw new Error('OS store unavailable')
      },
      delete: async () => {
        throw new Error('OS store unavailable')
      },
    }
    const store = new HostedOAuthCredentialStore(osAdapter, fallback)

    await expect(store.get(KEY)).rejects.toThrow('OS store unavailable')
    expect(fallbackCalls).toBe(0)
  })
})
