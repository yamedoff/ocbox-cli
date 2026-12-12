import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { ExclusiveFileLock } from '../state/exclusive-file-lock.js'
import {
  AGENT_PROXY_HOST,
  type AgentName,
  type AgentProxyPaths,
  writeAgentProxyConfig,
  renderAgentProxyConfig,
} from './config.js'

const execFileAsync = promisify(execFile)
const CONTROL_LOCK_TIMEOUT_MS = 30_000
const HEALTH_PATH = '/healthz'
const START_TIMEOUT_MS = 10_000
const STOP_TIMEOUT_MS = 5_000
const HEALTH_TIMEOUT_MS = 750
const HEALTH_BODY_LIMIT = 4_096

interface AgentProxyRuntime {
  readonly schemaVersion: 1
  readonly pid: number
  readonly port: number
  readonly releaseVersion: string
  readonly startedAt: string
  readonly binaryPath: string
  readonly processIdentity: string
}

export interface AgentProxyStatus {
  readonly installed: boolean
  readonly running: boolean
  readonly endpoint: string | null
  readonly releaseVersion: string | null
}

export interface AgentProxyStartInput {
  readonly binaryPath: string
  readonly clientKey: string
  readonly releaseVersion: string
  readonly signal?: AbortSignal | undefined
}

export interface AgentProxyLoginInput {
  readonly agent: AgentName
  readonly binaryPath: string
  readonly noBrowser: boolean
  readonly signal?: AbortSignal | undefined
  readonly onAuthorizationUrl?: ((url: string) => void) | undefined
  readonly onPrompt?: ((prompt: string) => void) | undefined
}

export interface AgentProxyProcessOptions {
  readonly executablePath?: string | undefined
  readonly platform?: NodeJS.Platform | undefined
  readonly spawnProcess?: typeof spawn | undefined
  readonly fetch?: typeof fetch | undefined
  readonly reservePort?: (() => Promise<number>) | undefined
  readonly isProcessAlive?: ((pid: number) => boolean) | undefined
  readonly killProcess?: ((pid: number, signal: NodeJS.Signals) => void) | undefined
  readonly readProcessIdentity?: ((pid: number) => Promise<string | null>) | undefined
  readonly startupTimeoutMs?: number | undefined
  readonly pollIntervalMs?: number | undefined
  readonly now?: (() => Date) | undefined
  readonly createNonce?: (() => string) | undefined
}

export type AgentSignInStatus = 'signed-in' | 'not-signed-in'

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error
    ? String(error.code)
    : undefined
}

async function nativeProcessIdentity(
  platform: NodeJS.Platform,
  pid: number,
): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try {
    if (platform === 'win32') {
      const script =
        `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; ` +
        'if ($null -eq $p -or $null -eq $p.Path) { exit 1 }; ' +
        '[Console]::Write($p.StartTime.ToUniversalTime().Ticks.ToString() + " " + $p.Path)'
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: 5_000, windowsHide: true },
      )
      const identity = stdout.trim()
      return identity.length > 0 && identity.length <= 8_192 ? identity : null
    }
    if (platform !== 'linux' && platform !== 'darwin') return null
    const { stdout } = await execFileAsync(
      'ps',
      ['-p', String(pid), '-o', 'lstart=', '-o', 'comm='],
      { timeout: 2_000, windowsHide: true },
    )
    const match = stdout.trim().match(/^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.+)$/)
    if (match?.[1] === undefined || match[2] === undefined) return null
    return `${match[1]} ${match[2]}`
  } catch {
    return null
  }
}

function defaultProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errorCode(error) === 'EPERM'
  }
}

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', () => reject(new Error('Could not reserve a loopback port for CLIProxy')))
    server.listen({ host: AGENT_PROXY_HOST, port: 0, exclusive: true }, () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        reject(new Error('Could not reserve a loopback port for CLIProxy'))
        return
      }
      const { port } = address
      server.close((error) => {
        if (error) reject(new Error('Could not release the temporary CLIProxy port reservation'))
        else resolve(port)
      })
    })
  })
}

function parseRuntime(value: unknown): AgentProxyRuntime | null {
  if (value === null || typeof value !== 'object') return null
  if (
    !('schemaVersion' in value) ||
    value.schemaVersion !== 1 ||
    !('pid' in value) ||
    !Number.isSafeInteger(value.pid) ||
    (value.pid as number) <= 0 ||
    !('port' in value) ||
    !Number.isInteger(value.port) ||
    (value.port as number) < 1 ||
    (value.port as number) > 65_535 ||
    !('releaseVersion' in value) ||
    typeof value.releaseVersion !== 'string' ||
    !('startedAt' in value) ||
    typeof value.startedAt !== 'string' ||
    !('binaryPath' in value) ||
    typeof value.binaryPath !== 'string' ||
    value.binaryPath.length === 0 ||
    !('processIdentity' in value) ||
    typeof value.processIdentity !== 'string' ||
    value.processIdentity.length === 0
  ) {
    return null
  }
  return value as AgentProxyRuntime
}

async function readSmallHealthBody(response: Response): Promise<boolean> {
  if (response.body === null) return false
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > HEALTH_BODY_LIMIT) {
        await reader.cancel().catch(() => undefined)
        return false
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return value !== null && typeof value === 'object' && 'status' in value && value.status === 'ok'
  } catch {
    return false
  } finally {
    reader.releaseLock()
  }
}

/** Filenames and metadata only: credential contents are never read by status or login confirmation. */
export async function snapshotAgentCredentials(
  paths: AgentProxyPaths,
  agent: AgentName,
): Promise<ReadonlyMap<string, string>> {
  const snapshot = new Map<string, string>()
  let entries: Dirent<string>[]
  try {
    entries = await readdir(paths.authDirectory, { withFileTypes: true })
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return snapshot
    throw new Error('The CLIProxy login directory could not be inspected')
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(`${agent}-`) || !entry.name.endsWith('.json')) {
      continue
    }
    try {
      const metadata = await lstat(join(paths.authDirectory, entry.name), { bigint: true })
      if (!metadata.isFile() || metadata.isSymbolicLink()) continue
      // These values stay in an in-memory comparison map and are never output.
      snapshot.set(
        entry.name,
        `${metadata.ino}:${metadata.size}:${metadata.mtimeNs}:${metadata.ctimeNs}`,
      )
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        throw new Error('The CLIProxy login directory could not be inspected')
      }
    }
  }
  return snapshot
}

export async function agentSignInStatus(
  paths: AgentProxyPaths,
  agent: AgentName,
): Promise<AgentSignInStatus> {
  return (await snapshotAgentCredentials(paths, agent)).size > 0 ? 'signed-in' : 'not-signed-in'
}

function credentialWasStored(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): boolean {
  for (const [name, metadata] of after) {
    if (before.get(name) !== metadata) return true
  }
  return false
}

type VendorOutputHandler = (line: string) => void

/**
 * Accepts only the pinned provider's authorization request. OAuth state and the
 * public PKCE challenge remain intact; callback codes, tokens and other URLs do
 * not pass this boundary.
 */
export function vendorAuthorizationUrl(agent: AgentName, candidate: string): string | null {
  let url: URL
  try {
    url = new URL(candidate)
  } catch {
    return null
  }
  const claude = agent === 'claude'
  const expectedOrigin = claude ? 'https://claude.ai' : 'https://auth.openai.com'
  const expectedPath = '/oauth/authorize'
  const expectedClient = claude
    ? '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
    : 'app_EMoamEEZ73f0CkXaXp7hrann'
  const expectedRedirect = claude
    ? 'http://localhost:54545/callback'
    : 'http://localhost:1455/auth/callback'
  const allowed = new Set([
    'client_id',
    'code',
    'code_challenge',
    'code_challenge_method',
    'codex_cli_simplified_flow',
    'id_token_add_organizations',
    'prompt',
    'redirect_uri',
    'response_type',
    'scope',
    'state',
  ])
  if (
    url.origin !== expectedOrigin ||
    url.pathname !== expectedPath ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== '' ||
    url.searchParams.get('client_id') !== expectedClient ||
    url.searchParams.get('redirect_uri') !== expectedRedirect ||
    url.searchParams.get('response_type') !== 'code' ||
    url.searchParams.get('code_challenge_method') !== 'S256' ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(url.searchParams.get('code_challenge') ?? '') ||
    !/^[A-Za-z0-9_-]{8,512}$/.test(url.searchParams.get('state') ?? '')
  ) {
    return null
  }
  for (const key of new Set(url.searchParams.keys())) {
    if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) return null
    if (key === 'code' && (!claude || url.searchParams.get(key) !== 'true')) return null
    if (key !== 'code' && key !== 'state' && key !== 'code_challenge') {
      for (const value of url.searchParams.getAll(key)) {
        if (value.length > 2_048) return null
      }
    }
  }
  return url.toString()
}

/** One locked, detached CLIProxy per ocbox state directory. */
export class AgentProxyProcess {
  readonly #paths: AgentProxyPaths
  readonly #executablePath: string | undefined
  readonly #platform: NodeJS.Platform
  readonly #spawn: typeof spawn
  readonly #fetch: typeof fetch
  readonly #reservePort: () => Promise<number>
  readonly #isAlive: (pid: number) => boolean
  readonly #kill: (pid: number, signal: NodeJS.Signals) => void
  readonly #readProcessIdentity: (pid: number) => Promise<string | null>
  readonly #startupTimeoutMs: number
  readonly #pollIntervalMs: number
  readonly #now: () => Date
  readonly #createNonce: () => string

  constructor(paths: AgentProxyPaths, options: AgentProxyProcessOptions = {}) {
    this.#paths = paths
    this.#executablePath = options.executablePath
    this.#platform = options.platform ?? process.platform
    this.#spawn = options.spawnProcess ?? spawn
    this.#fetch = options.fetch ?? fetch
    this.#reservePort = options.reservePort ?? reserveLoopbackPort
    this.#isAlive = options.isProcessAlive ?? defaultProcessAlive
    this.#kill = options.killProcess ?? ((pid, signal) => process.kill(pid, signal))
    this.#readProcessIdentity =
      options.readProcessIdentity ?? ((pid) => nativeProcessIdentity(this.#platform, pid))
    this.#startupTimeoutMs = options.startupTimeoutMs ?? START_TIMEOUT_MS
    this.#pollIntervalMs = options.pollIntervalMs ?? 50
    this.#now = options.now ?? (() => new Date())
    this.#createNonce = options.createNonce ?? randomUUID
  }

  async status(): Promise<AgentProxyStatus> {
    let installed = false
    if (this.#executablePath !== undefined) {
      try {
        const metadata = await lstat(this.#executablePath)
        installed = metadata.isFile() && !metadata.isSymbolicLink()
      } catch {
        installed = false
      }
    }
    const runtime = await this.#readRuntime()
    if (runtime === null || !(await this.#isCurrentManagedRuntime(runtime))) {
      return {
        installed,
        running: false,
        endpoint: null,
        releaseVersion: runtime?.releaseVersion ?? null,
      }
    }
    const running = await this.#healthy(runtime.port)
    return {
      installed,
      running,
      endpoint: running ? endpoint(runtime.port) : null,
      releaseVersion: runtime.releaseVersion,
    }
  }

  async start(input: AgentProxyStartInput): Promise<AgentProxyStatus> {
    return this.#controlLock().withLock(this.#paths.controlLockFile, input.signal, async () => {
      const existing = await this.#readRuntime()
      const existingIsManaged = existing !== null && (await this.#isCurrentManagedRuntime(existing))
      const port =
        existing !== null && existingIsManaged ? existing.port : await this.#reservePort()
      if (existing !== null && existingIsManaged) {
        if (
          (await this.#configurationMatches(existing, input)) &&
          (await this.#healthy(existing.port))
        ) {
          return {
            installed: true,
            running: true,
            endpoint: endpoint(existing.port),
            releaseVersion: existing.releaseVersion,
          }
        }
        await this.#terminateManaged(existing, input.signal)
      }
      await rm(this.#paths.runtimeFile, { force: true })
      await mkdir(this.#paths.rootDirectory, { recursive: true, mode: 0o700 })
      await writeAgentProxyConfig(
        this.#paths,
        { clientKey: input.clientKey, port },
        { platform: this.#platform, createNonce: this.#createNonce },
      )
      let child: ReturnType<typeof spawn>
      try {
        child = this.#spawn(input.binaryPath, ['--config', this.#paths.configFile], {
          cwd: this.#paths.rootDirectory,
          detached: true,
          env: process.env,
          stdio: 'ignore',
          windowsHide: true,
        })
      } catch {
        throw new Error('The pinned CLIProxy process could not be started')
      }
      const pid = child.pid
      if (pid === undefined) {
        child.kill('SIGTERM')
        throw new Error('The pinned CLIProxy process did not provide a process ID')
      }
      let exited = false
      child.once('error', () => {
        exited = true
      })
      child.once('exit', () => {
        exited = true
      })
      child.unref()
      try {
        const processIdentity = await this.#captureProcessIdentity(pid)
        const runtime: AgentProxyRuntime = {
          schemaVersion: 1,
          pid,
          port,
          releaseVersion: input.releaseVersion,
          startedAt: this.#now().toISOString(),
          binaryPath: input.binaryPath,
          processIdentity,
        }
        await this.#writeRuntime(runtime)
        await this.#waitUntilHealthy(runtime, input.signal, () => exited)
      } catch (error) {
        try {
          if (this.#isAlive(pid)) this.#kill(pid, 'SIGTERM')
        } catch {
          // The just-spawned child may already have exited.
        }
        await rm(this.#paths.runtimeFile, { force: true }).catch(() => undefined)
        throw error
      }
      return {
        installed: true,
        running: true,
        endpoint: endpoint(port),
        releaseVersion: input.releaseVersion,
      }
    })
  }

  async stop(signal?: AbortSignal): Promise<boolean> {
    return this.#controlLock().withLock(this.#paths.controlLockFile, signal, async () => {
      const runtime = await this.#readRuntime()
      if (runtime === null) return false
      if (!(await this.#isCurrentManagedRuntime(runtime))) {
        if (!this.#isAlive(runtime.pid)) {
          await rm(this.#paths.runtimeFile, { force: true })
          return false
        }
        throw new Error('Refusing to signal a process whose recorded identity no longer matches')
      }
      await this.#terminateManaged(runtime, signal)
      await rm(this.#paths.runtimeFile, { force: true })
      return true
    })
  }

  async login(input: AgentProxyLoginInput): Promise<'signed-in'> {
    const before = await snapshotAgentCredentials(this.#paths, input.agent)
    const args = [
      '--config',
      this.#paths.configFile,
      input.agent === 'claude' ? '--claude-login' : '--codex-login',
    ]
    if (input.noBrowser) args.push('--no-browser')
    const child = this.#spawn(input.binaryPath, args, {
      cwd: this.#paths.rootDirectory,
      env: process.env,
      stdio: ['inherit', 'pipe', 'pipe'],
      windowsHide: true,
    })
    if (child.stdout === null || child.stderr === null) {
      child.kill('SIGTERM')
      throw new Error('CLIProxy login output could not be bounded')
    }
    // Raw vendor stderr is intentionally discarded: it may contain URLs, paths,
    // authorization details or upstream response material.
    child.stderr.resume()
    let buffer = ''
    let announcedUrl = false
    const prompt = `Paste the ${input.agent === 'claude' ? 'Claude' : 'Codex'} callback URL (or press Enter to keep waiting): `
    const publishLine: VendorOutputHandler = (rawLine) => {
      const line = rawLine.trim()
      if (announcedUrl || !line.startsWith('https://')) return
      const url = vendorAuthorizationUrl(input.agent, line)
      if (url === null) return
      announcedUrl = true
      input.onAuthorizationUrl?.(url)
    }
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      if (buffer.length > 65_536) {
        buffer = ''
        return
      }
      if (buffer.includes(prompt)) {
        buffer = buffer.replace(prompt, '')
        input.onPrompt?.(prompt)
      }
      while (buffer.includes('\n')) {
        const index = buffer.indexOf('\n')
        publishLine(buffer.slice(0, index))
        buffer = buffer.slice(index + 1)
      }
    })
    const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        const abort = (): void => {
          child.kill('SIGTERM')
        }
        if (input.signal?.aborted === true) abort()
        else input.signal?.addEventListener('abort', abort, { once: true })
        child.once('error', () => {
          input.signal?.removeEventListener('abort', abort)
          resolve({ code: null, signal: null })
        })
        child.once('close', (code, signal) => {
          input.signal?.removeEventListener('abort', abort)
          resolve({ code, signal })
        })
      },
    )
    if (input.signal?.aborted === true) throw new Error('CLIProxy sign-in was cancelled')
    const after = await snapshotAgentCredentials(this.#paths, input.agent)
    if (outcome.code !== 0 || !credentialWasStored(before, after)) {
      throw new Error(
        `CLIProxy did not store a new ${input.agent === 'claude' ? 'Claude' : 'Codex'} sign-in`,
      )
    }
    return 'signed-in'
  }

  async #isCurrentManagedRuntime(runtime: AgentProxyRuntime): Promise<boolean> {
    if (!this.#isAlive(runtime.pid)) return false
    return (await this.#readProcessIdentity(runtime.pid)) === runtime.processIdentity
  }

  async #captureProcessIdentity(pid: number): Promise<string> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const identity = await this.#readProcessIdentity(pid)
      if (identity !== null) return identity
      if (attempt < 9) {
        await delay(this.#pollIntervalMs).catch(() => undefined)
      }
    }
    throw new Error('The started CLIProxy process identity could not be verified')
  }

  async #configurationMatches(
    runtime: AgentProxyRuntime,
    input: AgentProxyStartInput,
  ): Promise<boolean> {
    if (
      runtime.releaseVersion !== input.releaseVersion ||
      runtime.binaryPath !== input.binaryPath
    ) {
      return false
    }
    try {
      const actual = await readFile(this.#paths.configFile, 'utf8')
      const expected = renderAgentProxyConfig({
        authDirectory: this.#paths.authDirectory,
        clientKey: input.clientKey,
        port: runtime.port,
      })
      return actual === expected
    } catch {
      return false
    }
  }

  async #terminateManaged(
    runtime: AgentProxyRuntime,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    try {
      this.#kill(runtime.pid, 'SIGTERM')
    } catch (error) {
      if (errorCode(error) !== 'ESRCH') {
        throw new Error('The managed CLIProxy process could not be stopped')
      }
    }
    const deadline = Date.now() + STOP_TIMEOUT_MS
    while (this.#isAlive(runtime.pid)) {
      if (Date.now() >= deadline) {
        throw new Error('The managed CLIProxy process did not stop in time')
      }
      await delay(this.#pollIntervalMs, undefined, signal === undefined ? {} : { signal }).catch(
        () => {
          throw new Error('The managed CLIProxy process stop was cancelled')
        },
      )
    }
  }

  #controlLock(): ExclusiveFileLock {
    return new ExclusiveFileLock({
      createCancelledError: () => new Error('The CLIProxy process operation was cancelled'),
      createTimeoutError: () => new Error('Another CLIProxy process operation is taking too long'),
      timeoutMilliseconds: CONTROL_LOCK_TIMEOUT_MS,
      ...(this.#createNonce === randomUUID ? {} : { createNonce: this.#createNonce }),
    })
  }

  async #readRuntime(): Promise<AgentProxyRuntime | null> {
    try {
      return parseRuntime(JSON.parse(await readFile(this.#paths.runtimeFile, 'utf8')))
    } catch {
      return null
    }
  }

  async #writeRuntime(runtime: AgentProxyRuntime, requirePid = true): Promise<void> {
    if (requirePid && runtime.pid <= 0) throw new TypeError('A running CLIProxy PID is required')
    const temporary = `${this.#paths.runtimeFile}.${this.#createNonce()}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify(runtime)}\n`, { mode: 0o600 })
      await rename(temporary, this.#paths.runtimeFile)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }

  async #healthy(port: number, signal?: AbortSignal): Promise<boolean> {
    const timeout = AbortSignal.timeout(HEALTH_TIMEOUT_MS)
    const combined = signal === undefined ? timeout : AbortSignal.any([timeout, signal])
    try {
      const response = await this.#fetch(`http://${AGENT_PROXY_HOST}:${port}${HEALTH_PATH}`, {
        headers: { Accept: 'application/json', 'User-Agent': 'ocbox-cli' },
        redirect: 'error',
        signal: combined,
      })
      return response.status === 200 && (await readSmallHealthBody(response))
    } catch {
      return false
    }
  }

  async #waitUntilHealthy(
    runtime: AgentProxyRuntime,
    signal: AbortSignal | undefined,
    exited: () => boolean,
  ): Promise<void> {
    const deadline = Date.now() + this.#startupTimeoutMs
    while (true) {
      if (signal?.aborted === true) throw new Error('CLIProxy startup was cancelled')
      if (exited()) throw new Error('The pinned CLIProxy process exited before becoming healthy')
      if (await this.#healthy(runtime.port, signal)) {
        // A transient inspection miss is not evidence that the child changed.
        // Reuse the bounded identity retry, but never accept a different identity.
        if (
          this.#isAlive(runtime.pid) &&
          (await this.#captureProcessIdentity(runtime.pid)) === runtime.processIdentity
        ) {
          return
        }
        throw new Error('The CLIProxy process identity changed before its health check completed')
      }
      if (Date.now() >= deadline)
        throw new Error('The pinned CLIProxy loopback listener did not become healthy')
      await delay(this.#pollIntervalMs, undefined, signal === undefined ? {} : { signal }).catch(
        () => {
          throw new Error('CLIProxy startup was cancelled')
        },
      )
    }
  }
}

export function endpoint(port: number): string {
  return `http://${AGENT_PROXY_HOST}:${port}`
}
