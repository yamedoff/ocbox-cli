import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer, request, type Server } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { AgentName } from '../agent-proxy/config.js'
import { resolveAgentProxyPaths } from '../agent-proxy/config.js'
import { AgentProxyClientKeyStore } from '../agent-proxy/keys.js'
import { AgentProxyProcess } from '../agent-proxy/process.js'
import { ensureAgentProxyInstalled } from '../agent-proxy/release.js'
import { runLaptopBridge } from '../bridge/laptop-side.js'
import {
  installRemoteAgent,
  REMOTE_BRIDGE_PATH,
  remoteAgentSessionName,
  removeRemoteAgents,
} from './box-setup.js'
import { type RemoteFiles, SshCommandError, type SshSpawnOptions, SystemSshFiles } from './ssh.js'

const REMOTE_AGENT_PORT = 8317
export const REMOTE_BRIDGE_PROBE_SCRIPT = `
const socket = require('node:net').connect(Number(process.argv[1]), '127.0.0.1');
const timer = setTimeout(() => { socket.destroy(); process.exit(1); }, 750);
socket.once('connect', () => { clearTimeout(timer); socket.destroy(); process.exit(0); });
socket.once('error', () => { clearTimeout(timer); process.exit(1); });
`

export interface RemoteAgentHost extends RemoteFiles {
  run(remoteArgv: readonly string[], input?: Uint8Array): Promise<Buffer>
  spawn(remoteArgv: readonly string[], options?: SshSpawnOptions): ChildProcess
}

interface LocalProxy {
  readonly endpoint: string
  readonly clientKey: string
}

export interface RemoteAgentDependencies {
  readonly remote?: RemoteAgentHost | undefined
  readonly ensureLocalProxy?: ((stateDirectory: string) => Promise<LocalProxy>) | undefined
  readonly bridge?: Uint8Array | undefined
  readonly initialRetryDelayMs?: number | undefined
  readonly maximumRetryDelayMs?: number | undefined
  readonly sleep?: ((milliseconds: number) => Promise<void>) | undefined
  readonly diagnostics?: Pick<NodeJS.WriteStream, 'write'> | undefined
  readonly signal?: AbortSignal | undefined
}

export interface RunRemoteAgentInput {
  readonly agent: AgentName
  readonly destination: string
  readonly stateDirectory: string
  readonly dependencies?: RemoteAgentDependencies | undefined
}

async function ensureLocalProxy(stateDirectory: string): Promise<LocalProxy> {
  const paths = resolveAgentProxyPaths(stateDirectory)
  const installation = await ensureAgentProxyInstalled({ stateDirectory })
  const clientKey = await new AgentProxyClientKeyStore(paths).getOrCreate()
  const process = new AgentProxyProcess(paths, { executablePath: installation.binaryPath })
  const started = await process.start({
    binaryPath: installation.binaryPath,
    clientKey,
    releaseVersion: installation.asset.version,
  })
  if (started.endpoint === null) throw new Error('The local CLIProxy did not become available')
  return { endpoint: started.endpoint, clientKey }
}

function localProxyPort(endpoint: string): number {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    throw new Error('The local CLIProxy endpoint is invalid')
  }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
    throw new Error('The local CLIProxy endpoint must use IPv4 loopback HTTP')
  }
  const port = Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('The local CLIProxy endpoint has no valid port')
  }
  return port
}

export interface AgentProxyForwarder {
  readonly port: number
  readonly close: () => Promise<void>
}

/**
 * Replaces only authorization headers on loopback HTTP requests. The per-host dummy key is
 * therefore usable by either agent without ever copying CLIProxy's accepted key to the box.
 */
export async function startAgentProxyForwarder(
  endpoint: string,
  clientKey: string,
): Promise<AgentProxyForwarder> {
  const upstreamPort = localProxyPort(endpoint)
  const server: Server = createServer((incoming, outgoing) => {
    const upstream = request(
      {
        host: '127.0.0.1',
        port: upstreamPort,
        method: incoming.method,
        path: incoming.url ?? '/',
        agent: false,
        headers: {
          ...incoming.headers,
          host: `127.0.0.1:${upstreamPort}`,
          authorization: `Bearer ${clientKey}`,
          'x-api-key': clientKey,
        },
      },
      (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.statusMessage, response.headers)
        response.pipe(outgoing)
      },
    )
    upstream.once('error', () => outgoing.destroy())
    incoming.once('aborted', () => upstream.destroy())
    incoming.pipe(upstream)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('The local agent forwarding listener did not start')
  }
  return {
    port: address.port,
    close: async () => {
      server.closeAllConnections()
      if (!server.listening) return
      const closed = once(server, 'close')
      server.close()
      await closed
    },
  }
}

async function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.kill('SIGTERM')
  await Promise.race([exited, delay(2_000)])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await exited
  }
}

async function waitForRemoteBridge(remote: RemoteAgentHost, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 10_000
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error('The remote SSH bridge exited before listening')
    }
    try {
      await remote.run(['node', '-e', REMOTE_BRIDGE_PROBE_SCRIPT, String(REMOTE_AGENT_PORT)])
      return
    } catch {
      if (Date.now() >= deadline) throw new Error('The remote SSH bridge did not listen')
      await delay(50)
    }
  }
}

interface AttachmentResult {
  readonly reconnect: boolean
  readonly exitCode: number | null
}

function abortRequested(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

async function attachOnce(
  remote: RemoteAgentHost,
  agent: AgentName,
  destination: string,
  forwarderPort: number,
  signal: AbortSignal | undefined,
): Promise<AttachmentResult> {
  const bridge = remote.spawn(
    ['node', REMOTE_BRIDGE_PATH, 'listen', `127.0.0.1:${REMOTE_AGENT_PORT}`],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  )
  if (bridge.stdin === null || bridge.stdout === null || bridge.stderr === null) {
    await terminate(bridge)
    throw new Error('The remote SSH bridge stdio could not be opened')
  }
  // The bridge has a fixed diagnostic only, and disconnects are normal. Do not print it once
  // per reconnect. Its protocol channel remains exclusively stdin/stdout.
  bridge.stderr.resume()
  bridge.on('error', () => {})
  const laptop = runLaptopBridge({
    input: bridge.stdout,
    output: bridge.stdin,
    target: { host: '127.0.0.1', port: forwarderPort },
  })
  const laptopSettled = laptop.then(
    () => undefined,
    () => undefined,
  )
  const abortBridge = (): void => {
    bridge.kill('SIGTERM')
  }
  if (signal?.aborted === true) abortBridge()
  else signal?.addEventListener('abort', abortBridge, { once: true })

  let attachment: ChildProcess | undefined
  const abortAttachment = (): void => {
    attachment?.kill('SIGTERM')
  }
  try {
    await waitForRemoteBridge(remote, bridge)
    if (signal?.aborted === true) return { reconnect: false, exitCode: null }
    attachment = remote.spawn(
      [
        'tmux',
        'new-session',
        '-A',
        '-s',
        remoteAgentSessionName(agent, destination),
        `exec ${agent}`,
      ],
      { allocateTty: true, stdio: 'inherit' },
    )
    attachment.on('error', () => {})
    signal?.addEventListener('abort', abortAttachment, { once: true })
    const attachmentDone = new Promise<number | null>((resolve) => {
      attachment?.once('error', () => resolve(null))
      attachment?.once('close', (code) => resolve(code))
    })
    const bridgeDone = new Promise<null>((resolve) => {
      bridge.once('close', () => resolve(null))
      void laptopSettled.then(() => {
        if (attachment?.exitCode === null && attachment.signalCode === null) {
          attachment.kill('SIGTERM')
        }
      })
    })
    const outcome = await Promise.race([
      attachmentDone.then((exitCode) => ({ type: 'attachment' as const, exitCode })),
      bridgeDone.then(() => ({ type: 'bridge' as const })),
    ])
    if (outcome.type === 'attachment' && outcome.exitCode !== null && outcome.exitCode !== 255) {
      if (outcome.exitCode !== 0) {
        throw new Error(`The remote agent attach failed with exit code ${outcome.exitCode}`)
      }
      return { reconnect: false, exitCode: outcome.exitCode }
    }
    if (abortRequested(signal)) return { reconnect: false, exitCode: null }
    return { reconnect: true, exitCode: null }
  } finally {
    signal?.removeEventListener('abort', abortBridge)
    signal?.removeEventListener('abort', abortAttachment)
    await Promise.all([
      terminate(bridge),
      attachment === undefined ? Promise.resolve() : terminate(attachment),
    ])
    await laptopSettled
  }
}

async function loadDefaultBridge(): Promise<Buffer> {
  for (const candidate of ['./ocbox-bridge.js', '../../dist/ocbox-bridge.js']) {
    try {
      return await readFile(fileURLToPath(new URL(candidate, import.meta.url)))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  throw new Error('The built ocbox SSH bridge is missing')
}

/** Ensures local/remote state once, then reconnects the same tmux session with bounded backoff. */
export async function runRemoteAgent(input: RunRemoteAgentInput): Promise<void> {
  const dependencies = input.dependencies ?? {}
  const remote = dependencies.remote ?? new SystemSshFiles(input.destination)
  const proxy = await (dependencies.ensureLocalProxy ?? ensureLocalProxy)(input.stateDirectory)
  const bridge = dependencies.bridge ?? (await loadDefaultBridge())
  await installRemoteAgent({
    files: remote,
    agent: input.agent,
    destination: input.destination,
    clientKey: proxy.clientKey,
    bridge,
  })
  const version = await remote.run(['node', REMOTE_BRIDGE_PATH, '--protocol-version'])
  if (version.toString('utf8') !== '1\n')
    throw new Error('The remote bridge protocol is unsupported')

  const forwarder = await startAgentProxyForwarder(proxy.endpoint, proxy.clientKey)
  const sleep = dependencies.sleep ?? ((milliseconds: number) => delay(milliseconds))
  const diagnostics = dependencies.diagnostics ?? process.stderr
  const initialDelay = dependencies.initialRetryDelayMs ?? 1_000
  const maximumDelay = Math.max(initialDelay, dependencies.maximumRetryDelayMs ?? 30_000)
  let retryDelay = initialDelay
  try {
    for (;;) {
      try {
        const result = await attachOnce(
          remote,
          input.agent,
          input.destination,
          forwarder.port,
          dependencies.signal,
        )
        if (!result.reconnect) return
      } catch (error) {
        if (dependencies.signal?.aborted === true) return
        if (error instanceof Error && error.message.startsWith('The remote agent attach failed')) {
          throw error
        }
      }
      diagnostics.write(`SSH connection lost; reconnecting in ${Math.ceil(retryDelay / 1000)}s\n`)
      await sleep(retryDelay)
      retryDelay = Math.min(maximumDelay, Math.max(1, retryDelay * 2))
    }
  } finally {
    await forwarder.close()
  }
}

export async function removeRemoteAgentHost(
  destination: string,
  agents: readonly AgentName[],
): Promise<AgentName[]> {
  const remote = new SystemSshFiles(destination)
  const removed = await removeRemoteAgents(remote, agents)
  for (const agent of removed) {
    try {
      await remote.run([
        'tmux',
        'kill-session',
        '-t',
        `=${remoteAgentSessionName(agent, destination)}`,
      ])
    } catch (error) {
      if (!(error instanceof SshCommandError) || error.exitCode !== 1) throw error
      // No surviving owned session is already the required removal state.
    }
  }
  return removed
}
