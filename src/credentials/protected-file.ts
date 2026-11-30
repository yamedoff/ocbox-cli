import { createHash, randomUUID } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { z } from 'zod'
import {
  HostedOAuthCredentialKeySchema,
  HostedOAuthCredentialSchema,
  type CredentialStore,
  type HostedOAuthCredential,
  type HostedOAuthCredentialKey,
} from './store.js'
import { PowerShellWindowsAclProtector, type WindowsAclProtector } from './windows-acl.js'

const CredentialFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  key: HostedOAuthCredentialKeySchema,
  credential: HostedOAuthCredentialSchema,
})

export interface ProtectedFileCredentialStoreOptions {
  readonly platform?: 'win32' | 'unix'
  readonly windowsAclProtector?: WindowsAclProtector
  readonly createNonce?: () => string
  /**
   * Absolute path of a file that remembers, across processes, the identity of
   * each Windows path whose ACL was verified. Without it a verification is
   * remembered for this process only.
   */
  readonly verificationFile?: string
}

export class CredentialProtectionError extends Error {
  constructor() {
    super('Credential storage permissions could not be protected and verified')
    this.name = 'CredentialProtectionError'
  }
}

export class CredentialFileCorruptionError extends Error {
  constructor() {
    super('Stored hosted OAuth credential is invalid')
    this.name = 'CredentialFileCorruptionError'
  }
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error
    ? String(error.code)
    : undefined
}

/**
 * Windows ACL verifications already passed in this process, per protector, as
 * path -> file identity. The PowerShell check costs a process round trip, and
 * every command read the credential directory and file at least once; a path
 * whose identity (inode, change and modify time, size) is unchanged since it
 * was verified keeps its verified ACL, because an ACL rewrite updates the
 * change time and a replaced file gets a new inode.
 */
const verifiedWindowsPaths = new WeakMap<WindowsAclProtector, Map<string, string>>()
let sharedWindowsAcl: WindowsAclProtector | undefined

/** Exact (bigint) metadata: a 64-bit NTFS file id does not fit a double. */
function lstatExact(path: string) {
  return lstat(path, { bigint: true })
}

type PathMetadata = Awaited<ReturnType<typeof lstatExact>>

export function pathIdentity(kind: 'directory' | 'file', metadata: PathMetadata): string {
  return `${kind}:${metadata.ino}:${metadata.ctimeNs}:${metadata.mtimeNs}:${metadata.size}`
}

const MAX_LEDGER_ENTRIES = 32

/**
 * The path -> identity record of Windows ACL verifications, kept in a file so
 * the next command skips the PowerShell round trip (about 2 s to start, on the
 * machine this was measured on). A record is trusted only while the path's
 * identity still equals the one stored: an ACL rewrite and any content write
 * update the change and modify time, a replaced file gets a new file id, and a
 * changed size shows too. A missing, unreadable or malformed ledger is empty,
 * so the worst case is a normal verification. Entries are written only after
 * the helper reported success, never for a failed check.
 */
export class WindowsVerificationLedger {
  readonly #file: string | undefined
  #entries: Map<string, string> | undefined

  constructor(file: string | undefined) {
    this.#file = file
  }

  async get(path: string): Promise<string | undefined> {
    if (this.#file === undefined) return undefined
    this.#entries ??= await this.#read(this.#file)
    return this.#entries.get(path)
  }

  async set(path: string, identity: string): Promise<void> {
    if (this.#file === undefined) return
    const entries = this.#entries ?? (await this.#read(this.#file))
    entries.delete(path)
    entries.set(path, identity)
    // Keep the most recently verified entries only.
    while (entries.size > MAX_LEDGER_ENTRIES) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
    this.#entries = entries
    await this.#write(this.#file, entries)
  }

  async delete(path: string): Promise<void> {
    if (this.#file === undefined) return
    const entries = this.#entries ?? (await this.#read(this.#file))
    this.#entries = entries
    if (entries.delete(path)) await this.#write(this.#file, entries)
  }

  async #read(file: string): Promise<Map<string, string>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
      const entries = (parsed as { entries?: unknown } | null)?.entries
      if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) {
        return new Map()
      }
      return new Map(
        Object.entries(entries).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
    } catch {
      return new Map()
    }
  }

  async #write(file: string, entries: Map<string, string>): Promise<void> {
    // A ledger that cannot be written only costs the next command a check.
    const temporary = `${file}.${process.pid}.tmp`
    try {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(
        temporary,
        `${JSON.stringify({ schemaVersion: 1, entries: Object.fromEntries(entries) })}\n`,
      )
      await rename(temporary, file)
    } catch {
      await rm(temporary, { force: true }).catch(() => undefined)
    }
  }
}

function credentialFileName(key: HostedOAuthCredentialKey): string {
  const canonical = `${key.kind}\0${key.provider}\0${key.accountId}`
  return `${createHash('sha256').update(canonical).digest('hex')}.json`
}

/**
 * Protected-file fallback for hosted OAuth only. Unix permissions are verified
 * as 0600/0700; Windows ACL application and current-user-only verification are
 * mandatory before any credential is committed or read.
 */
export class ProtectedFileCredentialStore implements CredentialStore {
  readonly #directory: string
  readonly #platform: 'win32' | 'unix'
  readonly #windowsAcl: WindowsAclProtector
  readonly #createNonce: () => string
  readonly #ledger: WindowsVerificationLedger

  constructor(directory: string, options: ProtectedFileCredentialStoreOptions = {}) {
    if (!isAbsolute(directory)) throw new TypeError('Credential directory must be absolute')
    this.#directory = directory
    this.#platform = options.platform ?? (process.platform === 'win32' ? 'win32' : 'unix')
    // One protector (so one PowerShell worker and one verification cache) per
    // process unless a caller injects its own.
    if (options.windowsAclProtector === undefined && sharedWindowsAcl === undefined) {
      sharedWindowsAcl = new PowerShellWindowsAclProtector()
    }
    this.#windowsAcl = options.windowsAclProtector ?? (sharedWindowsAcl as WindowsAclProtector)
    this.#createNonce = options.createNonce ?? randomUUID
    this.#ledger = new WindowsVerificationLedger(options.verificationFile)
  }

  async get(key: HostedOAuthCredentialKey): Promise<HostedOAuthCredential | null> {
    const parsedKey = HostedOAuthCredentialKeySchema.parse(key)
    await this.#ensureProtectedDirectory()
    const path = join(this.#directory, credentialFileName(parsedKey))
    try {
      await this.#verifyProtectedPath(path, 'file')
      const candidate: unknown = JSON.parse(await readFile(path, 'utf8'))
      const parsed = CredentialFileSchema.parse(candidate)
      if (
        parsed.key.kind !== parsedKey.kind ||
        parsed.key.provider !== parsedKey.provider ||
        parsed.key.accountId !== parsedKey.accountId
      ) {
        throw new CredentialFileCorruptionError()
      }
      return parsed.credential
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null
      if (error instanceof CredentialProtectionError) throw error
      throw new CredentialFileCorruptionError()
    }
  }

  async set(key: HostedOAuthCredentialKey, credential: HostedOAuthCredential): Promise<void> {
    const parsedKey = HostedOAuthCredentialKeySchema.parse(key)
    const parsedCredential = HostedOAuthCredentialSchema.parse(credential)
    await this.#ensureProtectedDirectory()
    const destination = join(this.#directory, credentialFileName(parsedKey))
    const temporary = `${destination}.tmp.${this.#createNonce()}`
    let handle: Awaited<ReturnType<typeof open>> | undefined
    let committed = false
    try {
      handle = await open(temporary, 'wx', 0o600)
      // Verify protection on the empty file before any credential bytes are written.
      await this.#protectAndVerify(temporary, 'file')
      await handle.writeFile(
        `${JSON.stringify({ schemaVersion: 1, key: parsedKey, credential: parsedCredential })}\n`,
        'utf8',
      )
      await handle.sync()
      await handle.close()
      handle = undefined
      await this.#protectAndVerify(temporary, 'file')
      await rename(temporary, destination)
      committed = true
      await this.#verifyProtectedPath(destination, 'file')
      // The rename changed the directory's modify time, so its recorded identity
      // is stale. Verify it again now, while the helper is warm, so the next
      // command does not have to start one just for the directory.
      if (this.#platform === 'win32') {
        await this.#protectAndVerify(this.#directory, 'directory', true)
      }
    } catch (error) {
      await handle?.close()
      await rm(temporary, { force: true })
      if (committed && error instanceof CredentialProtectionError) {
        await rm(destination, { force: true })
      }
      throw error
    }
  }

  async delete(key: HostedOAuthCredentialKey): Promise<void> {
    const parsedKey = HostedOAuthCredentialKeySchema.parse(key)
    const path = join(this.#directory, credentialFileName(parsedKey))
    try {
      await unlink(path)
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error
    }
  }

  async #ensureProtectedDirectory(): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 })
    await this.#protectAndVerify(this.#directory, 'directory', true)
  }

  /**
   * Runs the Windows ACL helper, at most once per unchanged path when
   * `cacheable`, and retries a failed answer once: the helper is a PowerShell
   * child that can lose a request to a slow start or a recycled worker, and
   * that transient must not surface as a permissions failure.
   */
  async #windowsProtect(
    path: string,
    kind: 'directory' | 'file',
    metadata: PathMetadata,
    cacheable: boolean,
  ): Promise<void> {
    let verified = verifiedWindowsPaths.get(this.#windowsAcl)
    if (verified === undefined) {
      verified = new Map()
      verifiedWindowsPaths.set(this.#windowsAcl, verified)
    }
    if (cacheable) {
      const identity = pathIdentity(kind, metadata)
      if (verified.get(path) === identity) return
      // Verified by an earlier command and untouched since.
      if ((await this.#ledger.get(path)) === identity) {
        verified.set(path, identity)
        return
      }
    }
    verified.delete(path)
    const ok =
      (await this.#windowsAcl.protectAndVerify(path, kind)) ||
      (await this.#windowsAcl.protectAndVerify(path, kind))
    if (!ok) {
      await this.#ledger.delete(path)
      throw new CredentialProtectionError()
    }
    // Protecting may itself rewrite the ACL and so the change time; remember
    // the identity the path has after verification.
    if (cacheable) {
      const identity = pathIdentity(kind, await lstatExact(path))
      verified.set(path, identity)
      await this.#ledger.set(path, identity)
    }
  }

  async #protectAndVerify(
    path: string,
    kind: 'directory' | 'file',
    cacheable = false,
  ): Promise<void> {
    const metadata = await lstatExact(path)
    if (
      metadata.isSymbolicLink() ||
      (kind === 'directory' ? !metadata.isDirectory() : !metadata.isFile())
    ) {
      throw new CredentialProtectionError()
    }
    if (this.#platform === 'win32') {
      await this.#windowsProtect(path, kind, metadata, cacheable)
      return
    }
    await chmod(path, kind === 'directory' ? 0o700 : 0o600)
    await this.#verifyProtectedPath(path, kind)
  }

  async #verifyProtectedPath(path: string, kind: 'directory' | 'file'): Promise<void> {
    const metadata = await lstatExact(path)
    if (
      metadata.isSymbolicLink() ||
      (kind === 'directory' ? !metadata.isDirectory() : !metadata.isFile())
    ) {
      throw new CredentialProtectionError()
    }
    if (this.#platform === 'win32') {
      await this.#windowsProtect(path, kind, metadata, true)
      return
    }
    const expectedMode = kind === 'directory' ? 0o700 : 0o600
    if (metadata.isSymbolicLink() || (Number(metadata.mode) & 0o777) !== expectedMode) {
      throw new CredentialProtectionError()
    }
    if (kind === 'file' && !metadata.isFile()) throw new CredentialProtectionError()
    if (kind === 'directory' && !metadata.isDirectory()) throw new CredentialProtectionError()
  }
}
