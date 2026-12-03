import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process'
import { existsSync, lstatSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { backgroundWorkAllowed, type PrivacySettings } from '../privacy/do-not-track.js'
import type { HostedSessionCache } from '../providers/ocbox/session-cache.js'
import { type HostedSession, HostedSessionSchema } from '../providers/ocbox/wire.js'
import {
  parseWarmConnection,
  type WarmConnection,
  warmConnectionFile,
  warmSocketPath,
  type WarmSessionScope,
} from './paths.js'
import {
  encodeWarmMessage,
  type WarmRequest,
  type WarmResponse,
  WarmResponseSchema,
} from './protocol.js'

const DEFAULT_CONNECT_TIMEOUT_MILLISECONDS = 200
const DEFAULT_REQUEST_TIMEOUT_MILLISECONDS = 2_000
const DEFAULT_IDLE_TIMEOUT_MILLISECONDS = 10 * 60_000
const DEFAULT_SESSION_TTL_MILLISECONDS = 10 * 60_000

/** Minimal child-process shape used to start the optional daemon. */
export type WarmSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => { unref?: () => void }

export interface WarmSessionClientOptions extends WarmSessionScope {
  readonly environment?: NodeJS.ProcessEnv | undefined
  readonly platform?: NodeJS.Platform | undefined
  readonly socketPath?: string | undefined
  readonly daemonEntry?: string | undefined
  readonly idleTimeoutMilliseconds?: number | undefined
  readonly sessionTtlMilliseconds?: number | undefined
  readonly connectTimeoutMilliseconds?: number | undefined
  readonly requestTimeoutMilliseconds?: number | undefined
  readonly spawn?: WarmSpawn | undefined
  readonly daemonEntryExists?: ((path: string) => boolean) | undefined
  /** The project file's `[privacy]` table, when one was declared. */
  readonly privacy?: PrivacySettings | undefined
}

/**
 * True only for a socket in an owner-only directory, both owned by this user.
 * Another local user could otherwise plant a socket first and answer for the
 * daemon.
 */
function isPrivateSocket(socketPath: string): boolean {
  try {
    const directory = lstatSync(dirname(socketPath))
    const socket = lstatSync(socketPath)
    const uid = process.getuid?.()
    if (!directory.isDirectory() || !socket.isSocket()) return false
    if (uid !== undefined && (directory.uid !== uid || socket.uid !== uid)) return false
    return (directory.mode & 0o077) === 0
  } catch {
    return false
  }
}
interface WarmSocketConnection {
  readonly secret: string | undefined
  readonly socket: Socket
}

function withSecret(request: WarmRequest, secret: string | undefined): WarmRequest {
  return secret === undefined ? request : { ...request, secret }
}

/**
 * Opt out with OCBOX_WARM=0 for debugging or hosts that disallow daemons, or
 * with the shared privacy switch (DO_NOT_TRACK=1, OCBOX_TELEMETRY=0, or
 * `[privacy] background = false` in the project file).
 */
export function warmSessionsEnabled(
  environment: NodeJS.ProcessEnv = process.env,
  settings?: PrivacySettings | undefined,
): boolean {
  // Environment is an index signature; bracket access is required by TypeScript.
  // biome-ignore lint/complexity/useLiteralKeys: see explanation above
  if (environment['OCBOX_WARM'] === '0') return false
  return backgroundWorkAllowed({ environment, settings })
}

function defaultDaemonEntry(): string | undefined {
  const candidates = new Set<string>()
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    candidates.add(join(here, 'warm-daemon.js'))
    // A bundled shared chunk lives one level below the dist root.
    candidates.add(join(here, '..', 'warm-daemon.js'))
  } catch {
    // import.meta.url is always available in the CLI's ESM build; keep going.
  }
  const script = process.argv[1]
  if (script !== undefined) candidates.add(join(dirname(script), 'warm-daemon.js'))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Client for the optional warm-session daemon. Every method is best-effort:
 * an absent, stale, or slow daemon returns `null`/does nothing so the provider
 * falls back to its direct API read.
 */
export class WarmSessionClient implements HostedSessionCache {
  readonly #scope: WarmSessionScope
  readonly #environment: NodeJS.ProcessEnv
  readonly #platform: NodeJS.Platform
  readonly #socketPath: string
  readonly #daemonEntry: string | undefined
  readonly #idleTimeoutMilliseconds: number
  readonly #sessionTtlMilliseconds: number
  readonly #connectTimeoutMilliseconds: number
  readonly #requestTimeoutMilliseconds: number
  readonly #spawn: WarmSpawn
  readonly #daemonEntryExists: (path: string) => boolean
  readonly #privacy: PrivacySettings | undefined
  #spawnAttempted = false
  #closed = false

  constructor(options: WarmSessionClientOptions) {
    this.#scope = {
      apiUrl: options.apiUrl,
      projectId: options.projectId,
      stateDirectory: options.stateDirectory,
    }
    this.#environment = options.environment ?? process.env
    this.#platform = options.platform ?? process.platform
    this.#socketPath =
      options.socketPath ??
      warmSocketPath(this.#scope, {
        environment: this.#environment,
        platform: this.#platform,
      })
    this.#daemonEntry = options.daemonEntry ?? defaultDaemonEntry()
    this.#idleTimeoutMilliseconds =
      options.idleTimeoutMilliseconds ?? DEFAULT_IDLE_TIMEOUT_MILLISECONDS
    this.#sessionTtlMilliseconds =
      options.sessionTtlMilliseconds ?? DEFAULT_SESSION_TTL_MILLISECONDS
    this.#connectTimeoutMilliseconds =
      options.connectTimeoutMilliseconds ?? DEFAULT_CONNECT_TIMEOUT_MILLISECONDS
    this.#requestTimeoutMilliseconds =
      options.requestTimeoutMilliseconds ?? DEFAULT_REQUEST_TIMEOUT_MILLISECONDS
    this.#spawn = options.spawn ?? nodeSpawn
    this.#daemonEntryExists = options.daemonEntryExists ?? existsSync
    this.#privacy = options.privacy
  }

  get socketPath(): string {
    return this.#socketPath
  }

  async get(hostedSessionId: string): Promise<HostedSession | null> {
    const response = await this.#request({
      hostedSessionId,
      op: 'get',
      v: 1,
    })
    if (response?.ok !== true || response.session === undefined) return null
    const parsed = HostedSessionSchema.safeParse(response.session)
    return parsed.success ? parsed.data : null
  }

  async remember(hostedSessionId: string, session: HostedSession): Promise<void> {
    const request: WarmRequest = {
      hostedSessionId,
      op: 'remember',
      session,
      v: 1,
    }
    const first = await this.#request(request)
    if (first !== null || !this.#spawnAttempted) return
    // The first command may have raced the daemon's startup. It is allowed to
    // take a few seconds, so wait briefly and seed the cache for the next one.
    if (await this.#waitForSocket(750)) await this.#request(request)
  }

  close(): void {
    this.#closed = true
  }

  /**
   * Asks a warm daemon left by an earlier command to stop, so turning
   * background work off ends the feature instead of only its next start. The
   * daemon answers `shutdown` and exits; a stale socket, a foreign daemon or a
   * slow one is ignored — it expires on its own idle timeout.
   */
  async stopDaemon(): Promise<void> {
    const connection = await this.#connect()
    if (connection === null) return
    try {
      await this.#roundTrip(
        connection.socket,
        withSecret({ op: 'shutdown', v: 1 }, connection.secret),
      )
    } catch {
      /* Best effort: a daemon that does not answer is not this switch's job. */
    } finally {
      connection.socket.destroy()
    }
  }

  async #request(request: WarmRequest): Promise<WarmResponse | null> {
    if (this.#closed) return null
    const connection = await this.#connect()
    if (connection === null) {
      this.#start()
      return null
    }
    try {
      return await this.#roundTrip(connection.socket, withSecret(request, connection.secret))
    } catch {
      return null
    } finally {
      connection.socket.destroy()
    }
  }

  async #connect(): Promise<WarmSocketConnection | null> {
    let socketPath = this.#socketPath
    let secret: string | undefined
    if (this.#platform === 'win32') {
      const connection = await this.#readConnection()
      if (connection === null) return null
      socketPath = connection.pipe
      secret = connection.secret
    } else if (!isPrivateSocket(socketPath)) {
      return null
    }
    const socket = await this.#openSocket(socketPath)
    if (socket === null) return null
    return { secret, socket }
  }

  #openSocket(socketPath: string): Promise<Socket | null> {
    return new Promise((resolve) => {
      const socket = createConnection(socketPath)
      let settled = false
      const done = (value: Socket | null): void => {
        if (settled) return
        settled = true
        socket.setTimeout(0)
        socket.removeAllListeners('error')
        if (value === null) {
          socket.destroy()
        } else {
          // Keep an error listener for the hand-off to the request phase.
          socket.on('error', () => socket.destroy())
        }
        resolve(value)
      }
      socket.setTimeout(this.#connectTimeoutMilliseconds, () => done(null))
      socket.once('connect', () => done(socket))
      // A leftover socket from a crashed daemon is cleaned up by the daemon's
      // own listen path; unlinking it here could race a daemon that is starting.
      socket.once('error', () => done(null))
    })
  }

  async #readConnection(): Promise<WarmConnection | null> {
    try {
      const text = await readFile(
        warmConnectionFile(this.#scope.stateDirectory, this.#socketPath),
        'utf8',
      )
      return parseWarmConnection(JSON.parse(text))
    } catch {
      return null
    }
  }

  #roundTrip(socket: Socket, request: WarmRequest): Promise<WarmResponse | null> {
    return new Promise((resolve) => {
      let buffer = ''
      let settled = false
      const done = (value: WarmResponse | null): void => {
        if (settled) return
        settled = true
        socket.setTimeout(0)
        socket.removeListener('data', onData)
        socket.removeListener('error', onError)
        socket.removeListener('close', onClose)
        resolve(value)
      }
      const onData = (chunk: Buffer | string): void => {
        buffer += chunk.toString()
        const newline = buffer.indexOf('\n')
        if (newline === -1) return
        try {
          const parsed = WarmResponseSchema.safeParse(JSON.parse(buffer.slice(0, newline)))
          done(parsed.success ? parsed.data : null)
        } catch {
          done(null)
        }
      }
      const onError = (): void => done(null)
      const onClose = (): void => done(null)
      socket.setTimeout(this.#requestTimeoutMilliseconds, () => done(null))
      socket.on('data', onData)
      socket.once('error', onError)
      socket.once('close', onClose)
      socket.write(encodeWarmMessage(request))
    })
  }

  async #waitForSocket(timeoutMilliseconds: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMilliseconds
    for (;;) {
      const connection = await this.#connect()
      if (connection !== null) {
        connection.socket.destroy()
        return true
      }
      if (Date.now() >= deadline || this.#closed) return false
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }

  #start(): void {
    if (this.#spawnAttempted || this.#closed) return
    if (!warmSessionsEnabled(this.#environment, this.#privacy)) return
    const entry = this.#daemonEntry
    if (entry === undefined || !this.#daemonEntryExists(entry)) return
    this.#spawnAttempted = true
    try {
      const child = this.#spawn(process.execPath, [entry], {
        // A detached daemon must not keep the caller's project directory as its
        // cwd: on Windows that locks the directory until the daemon exits.
        cwd: tmpdir(),
        detached: true,
        env: {
          ...this.#environment,
          OCBOX_WARM_API_URL: this.#scope.apiUrl,
          OCBOX_WARM_IDLE_MS: String(this.#idleTimeoutMilliseconds),
          OCBOX_WARM_PROJECT_ID: this.#scope.projectId,
          OCBOX_WARM_SOCKET: this.#socketPath,
          OCBOX_WARM_STATE_DIR: this.#scope.stateDirectory,
          OCBOX_WARM_TTL_MS: String(this.#sessionTtlMilliseconds),
        },
        stdio: 'ignore',
        windowsHide: true,
      })
      child.unref?.()
    } catch {
      // The direct path is always available when a daemon cannot start.
    }
  }
}

export function createWarmSessionCache(options: WarmSessionClientOptions): WarmSessionClient {
  return new WarmSessionClient(options)
}
