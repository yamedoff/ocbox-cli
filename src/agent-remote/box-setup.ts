import { createHash, createHmac } from 'node:crypto'
import { parse, stringify } from 'smol-toml'
import type { AgentName } from '../agent-proxy/config.js'
import type { RemoteFiles } from './ssh.js'

export const REMOTE_BRIDGE_PATH = '.ocbox/bin/ocbox-bridge.js'
const MANIFEST_PATH = '.ocbox/agent-remote/manifest.json'
const BACKUP_ROOT = '.ocbox/agent-remote/backups'
const CLAUDE_SETTINGS_PATH = '.claude/settings.json'
const CODEX_CONFIG_PATH = '.codex/config.toml'
const CODEX_AUTH_PATH = '.codex/auth.json'

interface ClaudeInstallation {
  readonly settingsSha256: string
  readonly settingsExisted: boolean
  readonly settingsInstalled: string
}

interface CodexInstallation {
  readonly configSha256: string
  readonly configExisted: boolean
  readonly configInstalled: string
  readonly authSha256: string
  readonly authExisted: boolean
  readonly authInstalled: string
}

interface AgentRemoteManifest {
  readonly schemaVersion: 1
  readonly agents: {
    claude?: ClaudeInstallation | undefined
    codex?: CodexInstallation | undefined
  }
}

interface AgentPaths {
  readonly settings: string
  readonly backup: string
  readonly auth?: string
  readonly authBackup?: string
}

const PATHS: Record<AgentName, AgentPaths> = {
  claude: {
    settings: CLAUDE_SETTINGS_PATH,
    backup: `${BACKUP_ROOT}/claude-settings.json`,
  },
  codex: {
    settings: CODEX_CONFIG_PATH,
    backup: `${BACKUP_ROOT}/codex-config.toml`,
    auth: CODEX_AUTH_PATH,
    authBackup: `${BACKUP_ROOT}/codex-auth.json`,
  },
}

function sha256(contents: Buffer): string {
  return createHash('sha256').update(contents).digest('hex')
}

function sameContents(left: Buffer | null, right: Buffer | null): boolean {
  return left === null ? right === null : right !== null && left.equals(right)
}

function text(contents: Buffer | null): string | null {
  return contents?.toString('utf8') ?? null
}

function bytes(value: string): Buffer {
  return Buffer.from(value, 'utf8')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseJsonObject(source: string | null, label: string): Record<string, unknown> {
  if (source === null || source.trim() === '') return {}
  try {
    const value: unknown = JSON.parse(source)
    if (!isRecord(value)) throw new TypeError()
    return value
  } catch {
    throw new Error(`The remote ${label} is not a valid JSON object`)
  }
}

function parseToml(source: string | null): Record<string, unknown> {
  if (source === null || source.trim() === '') return {}
  try {
    return parse(source) as Record<string, unknown>
  } catch {
    throw new Error('The remote Codex config.toml is not valid TOML')
  }
}

function serializeJson(value: object): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

function serializeToml(value: Record<string, unknown>): string {
  return stringify(value)
}

function equalValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/** The only Claude-owned values. Every other root/env key remains untouched. */
export function installClaudeSettings(source: string | null, dummyKey: string): string {
  const document = parseJsonObject(source, 'Claude settings.json')
  const existingEnv = document['env']
  if (existingEnv !== undefined && !isRecord(existingEnv)) {
    throw new Error('The remote Claude env setting must be an object')
  }
  document['env'] = {
    ...(existingEnv ?? {}),
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317',
    ANTHROPIC_AUTH_TOKEN: dummyKey,
  }
  return serializeJson(document)
}

export function restoreClaudeSettings(
  currentSource: string | null,
  originalSource: string | null,
  installedSource: string,
): string | null {
  const current = parseJsonObject(currentSource, 'Claude settings.json')
  const original = parseJsonObject(originalSource, 'Claude settings.json')
  const installed = parseJsonObject(installedSource, 'installed Claude settings.json')
  if (currentSource === null) return originalSource
  const originalEnv = isRecord(original['env']) ? original['env'] : {}
  const installedEnv = isRecord(installed['env']) ? installed['env'] : {}
  const currentEnv = isRecord(current['env']) ? current['env'] : undefined
  if (currentEnv !== undefined) {
    for (const key of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']) {
      if (!equalValue(currentEnv[key], installedEnv[key])) continue
      if (Object.hasOwn(originalEnv, key)) currentEnv[key] = originalEnv[key]
      else delete currentEnv[key]
    }
    if (Object.keys(currentEnv).length === 0 && !Object.hasOwn(original, 'env')) {
      delete current['env']
    }
  }
  if (Object.keys(current).length === 0 && originalSource === null) return null
  return serializeJson(current)
}

/** Installs only the selected provider and four owned fields in its table. */
export function installCodexConfig(source: string | null): string {
  const document = parseToml(source)
  const existingProviders = document['model_providers']
  if (existingProviders !== undefined && !isRecord(existingProviders)) {
    throw new Error('The remote Codex model_providers setting must be a table')
  }
  const providers = existingProviders ?? {}
  const existingProvider = providers['ocbox']
  if (existingProvider !== undefined && !isRecord(existingProvider)) {
    throw new Error('The remote Codex ocbox provider must be a table')
  }
  providers['ocbox'] = {
    ...(existingProvider ?? {}),
    name: 'ocbox local subscription',
    base_url: 'http://127.0.0.1:8317/v1',
    wire_api: 'responses',
    requires_openai_auth: true,
  }
  document['model_provider'] = 'ocbox'
  document['model_providers'] = providers
  return serializeToml(document)
}

export function restoreCodexConfig(
  currentSource: string | null,
  originalSource: string | null,
  installedSource: string,
): string | null {
  const current = parseToml(currentSource)
  const original = parseToml(originalSource)
  const installed = parseToml(installedSource)
  if (currentSource === null) return originalSource
  if (equalValue(current['model_provider'], installed['model_provider'])) {
    if (Object.hasOwn(original, 'model_provider')) {
      current['model_provider'] = original['model_provider']
    } else {
      delete current['model_provider']
    }
  }
  const currentProviders = isRecord(current['model_providers'])
    ? current['model_providers']
    : undefined
  const originalProviders = isRecord(original['model_providers']) ? original['model_providers'] : {}
  const installedProviders = isRecord(installed['model_providers'])
    ? installed['model_providers']
    : {}
  if (currentProviders !== undefined) {
    const provider = isRecord(currentProviders['ocbox']) ? currentProviders['ocbox'] : undefined
    const originalProvider = isRecord(originalProviders['ocbox']) ? originalProviders['ocbox'] : {}
    const installedProvider = isRecord(installedProviders['ocbox'])
      ? installedProviders['ocbox']
      : {}
    if (provider !== undefined) {
      for (const key of ['name', 'base_url', 'wire_api', 'requires_openai_auth']) {
        if (!equalValue(currentProvidersValue(provider, key), installedProvider[key])) continue
        if (Object.hasOwn(originalProvider, key)) provider[key] = originalProvider[key]
        else delete provider[key]
      }
      if (Object.keys(provider).length === 0 && !Object.hasOwn(originalProviders, 'ocbox')) {
        delete currentProviders['ocbox']
      }
    }
    if (Object.keys(currentProviders).length === 0 && !Object.hasOwn(original, 'model_providers')) {
      delete current['model_providers']
    }
  }
  if (Object.keys(current).length === 0 && originalSource === null) return null
  return serializeToml(current)
}

function currentProvidersValue(provider: Record<string, unknown>, key: string): unknown {
  return provider[key]
}

export function codexDummyAuth(dummyKey: string): string {
  return serializeJson({ OPENAI_API_KEY: dummyKey })
}

/** Stable per-destination dummy credentials; the accepted local proxy key never leaves the laptop. */
export function perHostDummyKey(clientKey: string, destination: string): string {
  return `ocbox-host-${createHmac('sha256', clientKey)
    .update(`agent-remote\u0000${destination}`)
    .digest('base64url')}`
}

export function remoteAgentSessionName(agent: AgentName, destination: string): string {
  const host = createHash('sha256').update(destination).digest('hex').slice(0, 16)
  return `ocbox-${agent}-${host}`
}

function parseManifest(contents: Buffer | null): AgentRemoteManifest {
  if (contents === null) return { schemaVersion: 1, agents: {} }
  try {
    const value: unknown = JSON.parse(contents.toString('utf8'))
    if (!isRecord(value) || value['schemaVersion'] !== 1 || !isRecord(value['agents'])) {
      throw new TypeError()
    }
    const agents = value['agents']
    for (const agent of ['claude', 'codex'] as const) {
      const record = agents[agent]
      if (record === undefined) continue
      if (!isRecord(record)) throw new TypeError()
      const hashed = agent === 'claude' ? ['settingsSha256'] : ['configSha256', 'authSha256']
      const installed =
        agent === 'claude' ? ['settingsInstalled'] : ['configInstalled', 'authInstalled']
      const existed = agent === 'claude' ? ['settingsExisted'] : ['configExisted', 'authExisted']
      for (const key of hashed) {
        if (typeof record[key] !== 'string' || !/^[0-9a-f]{64}$/.test(record[key] as string)) {
          throw new TypeError()
        }
      }
      for (const key of installed) {
        if (typeof record[key] !== 'string') throw new TypeError()
      }
      for (const key of existed) {
        if (typeof record[key] !== 'boolean') throw new TypeError()
      }
      if (agent === 'claude') {
        parseJsonObject(record['settingsInstalled'] as string, 'installed Claude settings.json')
      } else {
        parseToml(record['configInstalled'] as string)
        parseJsonObject(record['authInstalled'] as string, 'installed Codex auth.json')
      }
    }
    return value as unknown as AgentRemoteManifest
  } catch {
    throw new Error('The remote ocbox agent ownership manifest is invalid')
  }
}

async function readOriginal(
  files: RemoteFiles,
  path: string,
  existed: boolean,
): Promise<Buffer | null> {
  const original = await files.read(path)
  if (existed && original === null) {
    throw new Error('A remote ocbox settings backup is missing; refusing to remove settings')
  }
  return original
}

export interface InstallRemoteAgentInput {
  readonly files: RemoteFiles
  readonly agent: AgentName
  readonly destination: string
  readonly clientKey: string
  readonly bridge: Uint8Array
}

export async function installRemoteAgent(input: InstallRemoteAgentInput): Promise<void> {
  const { agent, files } = input
  const paths = PATHS[agent]
  const manifest = parseManifest(await files.read(MANIFEST_PATH))
  const previous = manifest.agents[agent]
  const current = await files.read(paths.settings)
  const currentAuth = paths.auth === undefined ? null : await files.read(paths.auth)
  const settingsExisted =
    previous === undefined
      ? false
      : 'settingsExisted' in previous
        ? previous.settingsExisted
        : previous.configExisted
  const authExisted = previous !== undefined && 'authExisted' in previous && previous.authExisted
  const original = await readOriginal(files, paths.backup, settingsExisted)
  const originalAuth =
    paths.authBackup === undefined ? null : await readOriginal(files, paths.authBackup, authExisted)
  if (agent === 'codex') {
    // Validate present login inputs without materializing or exposing them. An absent file is valid.
    parseJsonObject(text(currentAuth), 'current Codex auth.json')
    parseJsonObject(text(originalAuth), 'original Codex auth.json')
  }
  const dummyKey = perHostDummyKey(input.clientKey, input.destination)

  if (
    agent === 'codex' &&
    previous !== undefined &&
    'authSha256' in previous &&
    currentAuth !== null &&
    sha256(currentAuth) !== previous.authSha256
  ) {
    throw new Error('The remote Codex auth.json changed after setup; refusing to overwrite it')
  }
  // Compute and validate the complete merge before any write. Reinstall coalesces non-owned
  // edits into the baseline, so an unchanged new snapshot cannot hide them at removal time.
  const baseline =
    previous === undefined ? current : coalescedBaseline(agent, current, original, previous)
  const installed =
    agent === 'claude'
      ? installClaudeSettings(text(baseline), dummyKey)
      : installCodexConfig(text(baseline))
  const installedAuth = agent === 'codex' ? codexDummyAuth(dummyKey) : null

  if (previous === undefined && current !== null) await files.write(paths.backup, current)
  if (previous === undefined && currentAuth !== null && paths.authBackup !== undefined) {
    await files.write(paths.authBackup, currentAuth)
  }
  if (previous !== undefined && !sameContents(baseline, original) && baseline !== null) {
    await files.write(paths.backup, baseline)
  }

  await files.write(REMOTE_BRIDGE_PATH, input.bridge, 0o700)
  await files.write(paths.settings, bytes(installed))
  if (paths.auth !== undefined && installedAuth !== null) {
    await files.write(paths.auth, bytes(installedAuth))
  }
  const next: AgentRemoteManifest = {
    schemaVersion: 1,
    agents: { ...manifest.agents },
  }
  if (agent === 'claude') {
    next.agents.claude = {
      settingsSha256: sha256(bytes(installed)),
      settingsExisted: previous === undefined ? current !== null : settingsExisted,
      settingsInstalled: installed,
    }
  } else {
    next.agents.codex = {
      configSha256: sha256(bytes(installed)),
      configExisted: previous === undefined ? current !== null : settingsExisted,
      configInstalled: installed,
      authSha256: sha256(bytes(installedAuth ?? '')),
      authExisted: previous === undefined ? currentAuth !== null : authExisted,
      authInstalled: installedAuth ?? '',
    }
  }
  await files.write(MANIFEST_PATH, bytes(serializeJson(next)))
}

interface Restoration {
  readonly path: string
  readonly original: Buffer | null
  readonly current: Buffer | null
  readonly installedSha256: string
  readonly installed: string
  readonly restore: (
    current: string | null,
    original: string | null,
    installed: string,
  ) => string | null
}

function restoredContents(restoration: Restoration): Buffer | null {
  // Always validate current, backup, and installed snapshot semantics. Byte/hash equality only
  // decides whether exact original bytes can be retained after that validation succeeds.
  const merged = restoration.restore(
    text(restoration.current),
    text(restoration.original),
    restoration.installed,
  )
  if (
    sameContents(restoration.current, restoration.original) ||
    (restoration.current !== null && sha256(restoration.current) === restoration.installedSha256)
  ) {
    return restoration.original
  }
  return merged === null ? null : bytes(merged)
}

function coalescedBaseline(
  agent: AgentName,
  current: Buffer | null,
  original: Buffer | null,
  previous: ClaudeInstallation | CodexInstallation,
): Buffer | null {
  if (agent === 'claude' && 'settingsInstalled' in previous) {
    return restoredContents({
      path: CLAUDE_SETTINGS_PATH,
      original,
      current,
      installedSha256: previous.settingsSha256,
      installed: previous.settingsInstalled,
      restore: restoreClaudeSettings,
    })
  }
  if (agent === 'codex' && 'configInstalled' in previous) {
    return restoredContents({
      path: CODEX_CONFIG_PATH,
      original,
      current,
      installedSha256: previous.configSha256,
      installed: previous.configInstalled,
      restore: restoreCodexConfig,
    })
  }
  throw new Error('The remote agent ownership record does not match its adapter')
}

async function writeRestored(
  files: RemoteFiles,
  path: string,
  contents: Buffer | null,
): Promise<void> {
  if (contents === null) await files.remove(path)
  else await files.write(path, contents)
}

/** Restores exact originals when untouched, or merges only still-owned fields after edits. */
export async function removeRemoteAgents(
  files: RemoteFiles,
  requested: readonly AgentName[],
): Promise<AgentName[]> {
  const manifest = parseManifest(await files.read(MANIFEST_PATH))
  const selected = [...new Set(requested)].filter((agent) => manifest.agents[agent] !== undefined)
  const restorations: Restoration[] = []
  let codexAuth: { original: Buffer | null; current: Buffer | null } | undefined

  for (const agent of selected) {
    const paths = PATHS[agent]
    const record = manifest.agents[agent]
    if (record === undefined) continue
    if (agent === 'claude' && 'settingsInstalled' in record) {
      restorations.push({
        path: paths.settings,
        original: await readOriginal(files, paths.backup, record.settingsExisted),
        current: await files.read(paths.settings),
        installedSha256: record.settingsSha256,
        installed: record.settingsInstalled,
        restore: restoreClaudeSettings,
      })
    } else if (agent === 'codex' && 'configInstalled' in record) {
      restorations.push({
        path: paths.settings,
        original: await readOriginal(files, paths.backup, record.configExisted),
        current: await files.read(paths.settings),
        installedSha256: record.configSha256,
        installed: record.configInstalled,
        restore: restoreCodexConfig,
      })
      if (paths.auth === undefined || paths.authBackup === undefined) throw new TypeError()
      const originalAuth = await readOriginal(files, paths.authBackup, record.authExisted)
      const currentAuth = await files.read(paths.auth)
      // Auth JSON is a restoration input too: neither an equality match nor an owned dummy hash
      // may return a syntactically invalid original/current file. The installed snapshot was
      // already validated by parseManifest before any restoration read.
      parseJsonObject(text(currentAuth), 'current Codex auth.json')
      parseJsonObject(text(originalAuth), 'original Codex auth.json')
      const authRestorable =
        currentAuth === null ||
        sha256(currentAuth) === record.authSha256 ||
        sameContents(currentAuth, originalAuth)
      if (!authRestorable) {
        throw new Error('The remote Codex auth.json changed after setup; refusing to overwrite it')
      }
      codexAuth = { original: originalAuth, current: currentAuth }
    }
  }

  // Compute every merge before the first write, so malformed settings cannot cause partial removal.
  const outputs = restorations.map((restoration) => ({
    path: restoration.path,
    contents: restoredContents(restoration),
  }))
  for (const output of outputs) await writeRestored(files, output.path, output.contents)
  if (codexAuth !== undefined) {
    // An absent current file is an intentional no-auth state, not permission to resurrect a
    // baseline login. Restore original bytes only when dummy/original ownership was proved above.
    await writeRestored(
      files,
      CODEX_AUTH_PATH,
      codexAuth.current === null ? null : codexAuth.original,
    )
  }

  for (const agent of selected) {
    const paths = PATHS[agent]
    await files.remove(paths.backup)
    if (paths.authBackup !== undefined) await files.remove(paths.authBackup)
    delete manifest.agents[agent]
  }
  if (Object.keys(manifest.agents).length === 0) {
    await files.remove(MANIFEST_PATH)
    await files.remove(REMOTE_BRIDGE_PATH)
  } else {
    await files.write(MANIFEST_PATH, bytes(serializeJson(manifest)))
  }
  return selected
}
