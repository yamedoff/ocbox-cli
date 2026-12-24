import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import type { AddressInfo } from 'node:net'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { TargetError } from '../targets/contract.js'
import type { AgentName } from './agents.js'
import type { Upstream } from './tunnel.js'

/**
 * CLIProxyAPI turns a Claude or ChatGPT subscription into an address the agents can talk to. It
 * runs on this computer, only while the agent is open, and keeps the sign-in here.
 */
const VERSION = '8.1.23'
const ARCHIVES: Readonly<Record<string, readonly [suffix: string, sha256: string]>> = {
  'darwin-arm64': [
    'darwin_aarch64.tar.gz',
    'f519c572bfaa06244e9ce9c2146255e6b628bd5f034138d8c983b2eb4b610619',
  ],
  'darwin-x64': [
    'darwin_amd64.tar.gz',
    '9dfebec66113bc611c247cf805aef5d5c62194475e16c016c83cf25cc2a17d2f',
  ],
  'linux-arm64': [
    'linux_aarch64.tar.gz',
    '69595e2bd2d9f96bf97ab0c62f6c17030df1ed39f249d7930212845561a8a2d8',
  ],
  'linux-x64': [
    'linux_amd64.tar.gz',
    '29bf9f8e78220c627e3bb04e7a9cded00daa0286e7cbdd6fb590abbd1d01ebb2',
  ],
  'win32-arm64': [
    'windows_aarch64.zip',
    'aad2ed2b1077837474e559e04814dba407f5eaa1f80773fc1819ec1413eef839',
  ],
  'win32-x64': [
    'windows_amd64.zip',
    '7c8a392659ae2a7a68cc7a3ebee3c7f839710d5cb33c5c5312a783e551b999cf',
  ],
}

export interface Subscription extends Upstream {
  close(): Promise<void>
}

/** Downloads the proxy once, and only the exact bytes named above. */
async function installed(folder: string, signal: AbortSignal): Promise<string> {
  const platform = `${process.platform}-${process.arch}`
  const [suffix, sha256] = ARCHIVES[platform] ?? []
  if (suffix === undefined)
    throw new TargetError(
      `Your subscription cannot be used from this kind of computer (${platform}).`,
    )
  const program = process.platform === 'win32' ? 'cli-proxy-api.exe' : 'cli-proxy-api'
  const release = join(folder, 'releases', VERSION, platform)
  if (existsSync(join(release, program))) return join(release, program)

  const name = `CLIProxyAPI_${VERSION}_${suffix}`
  const response = await fetch(
    `https://github.com/router-for-me/CLIProxyAPI/releases/download/v${VERSION}/${name}`,
    { signal },
  ).catch(() => undefined)
  if (response?.ok !== true) throw new TargetError(`Could not download ${name} from GitHub.`)
  const archive = Buffer.from(await response.arrayBuffer())
  if (createHash('sha256').update(archive).digest('hex') !== sha256)
    throw new TargetError(`${name} is not the file it should be. It was not installed.`)

  mkdirSync(dirname(release), { recursive: true, mode: 0o700 })
  const staging = mkdtempSync(join(dirname(release), 'new-'))
  try {
    writeFileSync(join(staging, name), archive)
    // Windows has a tar that reads zip files; one from Git, first in the path, does not.
    const tar =
      process.platform === 'win32'
        ? join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe')
        : 'tar'
    await promisify(execFile)(tar, ['-xf', join(staging, name), '-C', staging, program])
    chmodSync(join(staging, program), 0o700)
    rmSync(join(staging, name))
    // Another `ocbox` may have been first, with the same bytes.
    if (!existsSync(release)) renameSync(staging, release)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  return join(release, program)
}

function settings(folder: string, port: number, key: string): string {
  const text = JSON.stringify
  return `config-version: 8
server:
  host: "127.0.0.1"
  port: ${port}
  kv-store:
    disabled: true
management:
  allow-remote: false
  secret-key: ""
  disable-control-panel: true
access:
  api-keys:
    - ${text(key)}
routing:
  retry:
    request-retry: 0
oauth:
  auth-dir: ${text(join(folder, 'auth'))}
  providers:
    claude:
      disable-claude-cloak-mode: true
    codex:
      disable-codex-cloaking: true
observability:
  logs:
    debug: false
    logging-to-file: false
    request-log: false
  usage:
    usage-statistics-enabled: false
  pprof:
    enable: false
plugins:
  enabled: false
`
}

async function freePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close()
  await once(server, 'close')
  return port
}

function signedIn(folder: string, agent: AgentName): boolean {
  return readdirSync(join(folder, 'auth')).some(
    (name) => name.startsWith(`${agent}-`) && name.endsWith('.json'),
  )
}

/** Its own words are shown: it opens the browser, or says which address to open. */
async function signIn(program: string, config: string, agent: AgentName): Promise<void> {
  const child = spawn(program, ['--config', config, `--${agent}-login`], { stdio: 'inherit' })
  const [code] = (await once(child, 'close')) as [number | null]
  if (code !== 0) throw new TargetError('You are not signed in to your subscription.')
}

async function answers(child: ChildProcess, port: number, signal: AbortSignal): Promise<void> {
  for (let tries = 0; tries < 100; tries += 1) {
    signal.throwIfAborted()
    if (child.exitCode !== null || child.signalCode !== null) break
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal }).catch(
      () => undefined,
    )
    await response?.body?.cancel()
    if (response?.ok === true) return
    await sleep(100, undefined, { signal })
  }
  child.kill()
  throw new TargetError('The proxy for your subscription did not start.')
}

/** `folder` holds the proxy and the sign-ins; `again` asks for a sign-in even if there is one. */
export async function openSubscription(
  folder: string,
  agent: AgentName,
  options: { readonly again: boolean; readonly signal: AbortSignal },
): Promise<Subscription> {
  const { again, signal } = options
  mkdirSync(join(folder, 'auth'), { recursive: true, mode: 0o700 })
  const program = await installed(folder, signal)
  const [port, key] = [await freePort(), `ocbox-local-${randomBytes(32).toString('base64url')}`]
  const own = mkdtempSync(join(folder, 'run-'))
  const config = join(own, 'config.yaml')
  writeFileSync(config, settings(folder, port, key), { mode: 0o600 })
  try {
    if (again || !signedIn(folder, agent)) {
      await signIn(program, config, agent)
      if (!signedIn(folder, agent))
        throw new TargetError('You are not signed in to your subscription.')
    }
    const child = spawn(program, ['--config', config], { stdio: 'ignore', windowsHide: true })
    child.once('error', () => {})
    await answers(child, port, signal)
    return {
      port,
      key,
      close: async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill()
          await once(child, 'close')
        }
        rmSync(own, { recursive: true, force: true })
      },
    }
  } catch (error) {
    rmSync(own, { recursive: true, force: true })
    throw error
  }
}
