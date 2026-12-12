import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, open, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import {
  CredentialProtectionError,
  PowerShellWindowsAclProtector,
  type WindowsAclProtector,
} from '../credentials/index.js'

export const AGENT_PROXY_HOST = '127.0.0.1'
export const AGENT_PROXY_KEY_PREFIX = 'ocbox-local-'

export type AgentName = 'claude' | 'codex'

export interface AgentProxyPaths {
  readonly rootDirectory: string
  readonly authDirectory: string
  readonly configFile: string
  readonly credentialsDirectory: string
  readonly controlLockFile: string
  readonly runtimeFile: string
}

/** All managed state stays below the state directory resolved by src/platform/paths.ts. */
export function resolveAgentProxyPaths(stateDirectory: string): AgentProxyPaths {
  if (!isAbsolute(stateDirectory))
    throw new TypeError('The agent proxy state directory must be absolute')
  const rootDirectory = join(resolve(stateDirectory), 'agent-proxy')
  return {
    rootDirectory,
    authDirectory: join(rootDirectory, 'auth'),
    configFile: join(rootDirectory, 'config.yaml'),
    credentialsDirectory: join(resolve(stateDirectory), 'credentials', 'agent-proxy'),
    controlLockFile: join(rootDirectory, 'control.lock'),
    runtimeFile: join(rootDirectory, 'runtime.json'),
  }
}

export interface AgentProxyConfigInput {
  readonly authDirectory: string
  readonly clientKey: string
  readonly port: number
}

/** Only these ocbox-issued client credentials are ever written to the proxy config. */
export function assertAgentProxyClientKey(value: string): void {
  if (!/^ocbox-local-[A-Za-z0-9_-]{43,128}$/.test(value)) {
    throw new TypeError('Invalid ocbox agent proxy client key')
  }
}

function yamlString(value: string): string {
  return JSON.stringify(value)
}

function serverId(authDirectory: string): string {
  const hex = createHash('sha256').update(`ocbox-agent-proxy\0${authDirectory}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * Uses the pinned release's v8 layout. The OAuth provider cloak paths are the
 * requested compatibility spellings supported by that exact release.
 */
export function renderAgentProxyConfig(input: AgentProxyConfigInput): string {
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65_535) {
    throw new TypeError('The agent proxy port must be a valid TCP port')
  }
  if (!isAbsolute(input.authDirectory)) {
    throw new TypeError('The agent proxy auth directory must be absolute')
  }
  assertAgentProxyClientKey(input.clientKey)
  return `config-version: 8
server:
  server-id: "${serverId(input.authDirectory)}"
  host: ${yamlString(AGENT_PROXY_HOST)}
  port: ${input.port}
  kv-store:
    disabled: true
management:
  allow-remote: false
  secret-key: ""
  disable-control-panel: true
access:
  api-keys:
    - ${yamlString(input.clientKey)}
routing:
  retry:
    request-retry: 0
oauth:
  auth-dir: ${yamlString(input.authDirectory)}
  providers:
    claude:
      disable-claude-cloak-mode: true
    codex:
      disable-codex-cloaking: true
observability:
  logs:
    debug: false
    logging-to-file: false
    logs-max-total-size-mb: 0
    error-logs-max-files: 0
    request-log: false
  usage:
    usage-statistics-enabled: false
  pprof:
    enable: false
    addr: "${AGENT_PROXY_HOST}:0"
plugins:
  enabled: false
`
}

export interface WriteAgentProxyConfigOptions {
  readonly platform?: NodeJS.Platform | undefined
  readonly windowsAcl?: WindowsAclProtector | undefined
  readonly createNonce?: (() => string) | undefined
}

async function protectConfig(
  path: string,
  platform: NodeJS.Platform,
  windowsAcl: WindowsAclProtector,
): Promise<void> {
  const metadata = await lstat(path)
  if (metadata.isSymbolicLink() || !metadata.isFile()) throw new CredentialProtectionError()
  if (platform === 'win32') {
    if (!(await windowsAcl.protectAndVerify(path, 'file'))) throw new CredentialProtectionError()
    return
  }
  await chmod(path, 0o600)
}

async function assertRealDirectory(path: string): Promise<void> {
  const metadata = await lstat(path)
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) throw new CredentialProtectionError()
}

/** Writes client-key-bearing config without temporarily exposing permissive bytes. */
export async function writeAgentProxyConfig(
  paths: AgentProxyPaths,
  input: Omit<AgentProxyConfigInput, 'authDirectory'>,
  options: WriteAgentProxyConfigOptions = {},
): Promise<void> {
  const text = renderAgentProxyConfig({ ...input, authDirectory: paths.authDirectory })
  const platform = options.platform ?? process.platform
  const windowsAcl = options.windowsAcl ?? new PowerShellWindowsAclProtector()
  const createNonce = options.createNonce ?? randomUUID
  await mkdir(paths.rootDirectory, { recursive: true, mode: 0o700 })
  await mkdir(paths.authDirectory, { recursive: true, mode: 0o700 })
  await assertRealDirectory(paths.rootDirectory)
  await assertRealDirectory(paths.authDirectory)
  if (platform !== 'win32') {
    await chmod(paths.rootDirectory, 0o700)
    await chmod(paths.authDirectory, 0o700)
  } else if (
    !(await windowsAcl.protectAndVerify(paths.rootDirectory, 'directory')) ||
    !(await windowsAcl.protectAndVerify(paths.authDirectory, 'directory'))
  ) {
    throw new CredentialProtectionError()
  }
  const temporary = `${paths.configFile}.${createNonce()}.tmp`
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(temporary, 'wx', 0o600)
    await protectConfig(temporary, platform, windowsAcl)
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await protectConfig(temporary, platform, windowsAcl)
    await rename(temporary, paths.configFile)
    await protectConfig(paths.configFile, platform, windowsAcl)
  } catch (error) {
    await handle?.close()
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}
