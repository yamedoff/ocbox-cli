import { randomBytes, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  CredentialProtectionError,
  PowerShellWindowsAclProtector,
  type WindowsAclProtector,
} from '../credentials/index.js'
import { ExclusiveFileLock } from '../state/exclusive-file-lock.js'
import {
  AGENT_PROXY_KEY_PREFIX,
  assertAgentProxyClientKey,
  type AgentProxyPaths,
} from './config.js'

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error
    ? String(error.code)
    : undefined
}

export interface AgentProxyClientKeyStoreOptions {
  readonly platform?: NodeJS.Platform | undefined
  readonly windowsAcl?: WindowsAclProtector | undefined
  readonly createKey?: (() => string) | undefined
  readonly createNonce?: (() => string) | undefined
}

/**
 * An opaque local client key, stored with the same owner-only file/Windows ACL
 * controls as src/credentials. It is not a hosted or provider subscription token.
 */
export class AgentProxyClientKeyStore {
  readonly #paths: AgentProxyPaths
  readonly #file: string
  readonly #platform: NodeJS.Platform
  readonly #windowsAcl: WindowsAclProtector
  readonly #createKey: () => string
  readonly #createNonce: () => string

  constructor(paths: AgentProxyPaths, options: AgentProxyClientKeyStoreOptions = {}) {
    this.#paths = paths
    this.#file = join(paths.credentialsDirectory, 'client-key.json')
    this.#platform = options.platform ?? process.platform
    this.#windowsAcl = options.windowsAcl ?? new PowerShellWindowsAclProtector()
    this.#createKey = options.createKey ?? defaultClientKey
    this.#createNonce = options.createNonce ?? randomUUID
  }

  async read(): Promise<string | null> {
    await this.#ensureDirectory()
    try {
      await this.#verify(this.#file, 'file')
      const value: unknown = JSON.parse(await readFile(this.#file, 'utf8'))
      if (
        value === null ||
        typeof value !== 'object' ||
        !('clientKey' in value) ||
        typeof value.clientKey !== 'string'
      ) {
        throw new TypeError()
      }
      assertAgentProxyClientKey(value.clientKey)
      return value.clientKey
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null
      if (error instanceof CredentialProtectionError) throw error
      throw new Error('The stored ocbox agent proxy client key is invalid')
    }
  }

  async getOrCreate(signal?: AbortSignal): Promise<string> {
    const lock = new ExclusiveFileLock({
      createCancelledError: () => new Error('Agent proxy client-key creation was cancelled'),
      createTimeoutError: () =>
        new Error('Another agent proxy client-key creation is taking too long'),
      ...(this.#createNonce === randomUUID ? {} : { createNonce: this.#createNonce }),
    })
    return lock.withLock(`${this.#file}.lock`, signal, async () => {
      const existing = await this.read()
      if (existing !== null) return existing
      const clientKey = this.#createKey()
      assertAgentProxyClientKey(clientKey)
      await this.#write(clientKey)
      return clientKey
    })
  }

  async #write(clientKey: string): Promise<void> {
    const temporary = `${this.#file}.${this.#createNonce()}.tmp`
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(temporary, 'wx', 0o600)
      await this.#protect(temporary, 'file')
      await handle.writeFile(`${JSON.stringify({ schemaVersion: 1, clientKey })}\n`, 'utf8')
      await handle.sync()
      await handle.close()
      handle = undefined
      await this.#verify(temporary, 'file')
      await rename(temporary, this.#file)
      await this.#verify(this.#file, 'file')
    } catch (error) {
      await handle?.close()
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }

  async #ensureDirectory(): Promise<void> {
    await mkdir(this.#paths.credentialsDirectory, { recursive: true, mode: 0o700 })
    await this.#protect(this.#paths.credentialsDirectory, 'directory')
  }

  async #protect(path: string, kind: 'directory' | 'file'): Promise<void> {
    const metadata = await lstat(path)
    if (
      metadata.isSymbolicLink() ||
      (kind === 'directory' ? !metadata.isDirectory() : !metadata.isFile())
    ) {
      throw new CredentialProtectionError()
    }
    if (this.#platform === 'win32') {
      if (!(await this.#windowsAcl.protectAndVerify(path, kind))) {
        throw new CredentialProtectionError()
      }
    } else {
      await chmod(path, kind === 'directory' ? 0o700 : 0o600)
      await this.#verify(path, kind)
    }
  }

  async #verify(path: string, kind: 'directory' | 'file'): Promise<void> {
    const metadata = await lstat(path)
    if (
      metadata.isSymbolicLink() ||
      (kind === 'directory' ? !metadata.isDirectory() : !metadata.isFile())
    ) {
      throw new CredentialProtectionError()
    }
    if (this.#platform === 'win32') {
      if (!(await this.#windowsAcl.protectAndVerify(path, kind))) {
        throw new CredentialProtectionError()
      }
      return
    }
    const expected = kind === 'directory' ? 0o700 : 0o600
    if ((metadata.mode & 0o777) !== expected) throw new CredentialProtectionError()
  }
}

export function defaultClientKey(): string {
  return `${AGENT_PROXY_KEY_PREFIX}${randomBytes(32).toString('base64url')}`
}
