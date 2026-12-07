import { readFile } from 'node:fs/promises'
import { homedir, platform } from 'node:os'
import { resolve } from 'node:path'
import { projectIdForPath } from '../../lifecycle/index.js'
import { errorCode } from '../errors.js'
import { isRecord, type MutableDocument } from './document.js'
import { CodexAdapterManifestSchema, type CodexAdapterManifest } from './manifest.js'
import { resolveCodexPaths, type CodexHostPlatform, type CodexPaths } from './paths.js'

export interface SessionSelection {
  readonly sessionId: string | null
  readonly recorded: boolean
}

function currentPlatform(): CodexHostPlatform {
  const current = platform()
  if (current === 'win32' || current === 'darwin' || current === 'linux') return current
  throw new TypeError(`Unsupported host platform: ${current}`)
}

export interface AgentPathOptions {
  readonly codexHome?: string | undefined
  readonly projectDir?: string | undefined
  readonly stateDirectory?: string | undefined
}

export function resolveAgentCodexPaths(options: AgentPathOptions): CodexPaths {
  const host = currentPlatform()
  const codexHomeEnv = options.codexHome ?? process.env['CODEX_HOME']
  return resolveCodexPaths({
    platform: host,
    homeDirectory: homedir(),
    ...(codexHomeEnv === undefined ? {} : { codexHomeEnv }),
    projectDirectory: resolve(options.projectDir ?? process.cwd()),
    isWsl: host === 'linux' && process.env['WSL_DISTRO_NAME'] !== undefined,
    environment: process.env,
    ...(options.stateDirectory === undefined ? {} : { stateDirectory: options.stateDirectory }),
  })
}

export async function readTextOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
    throw error
  }
}

function parseObject(text: string): MutableDocument | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    if (error instanceof SyntaxError) return null
    throw error
  }
  return isRecord(parsed) ? parsed : null
}

export async function readManifestSafe(
  path: string,
): Promise<{ readonly manifest: CodexAdapterManifest | null; readonly warning: string | null }> {
  const text = await readTextOrNull(path)
  if (text === null) return { manifest: null, warning: null }
  const result = CodexAdapterManifestSchema.safeParse(parseObject(text))
  if (!result.success) {
    return {
      manifest: null,
      warning: 'Adapter manifest is corrupted; treating setup as not applied.',
    }
  }
  return { manifest: result.data, warning: null }
}

export async function resolveSessionSelection(
  stateDirectory: string,
  projectDirectory: string,
  explicitSessionId: string | undefined,
): Promise<SessionSelection> {
  if (explicitSessionId !== undefined && explicitSessionId.length > 0) {
    const recorded = await isSessionRecorded(stateDirectory, projectDirectory, explicitSessionId)
    return { sessionId: explicitSessionId, recorded }
  }
  const text = await readTextOrNull(lifecycleStateFile(stateDirectory, projectDirectory))
  if (text === null) return { sessionId: null, recorded: false }
  const record = parseObject(text)
  const active = record?.['activeSessionId']
  if (typeof active !== 'string' || active.length === 0) {
    return { sessionId: null, recorded: false }
  }
  const sessions = record?.['sessions']
  return {
    sessionId: active,
    recorded: isRecord(sessions) && Object.hasOwn(sessions, active),
  }
}

async function isSessionRecorded(
  stateDirectory: string,
  projectDirectory: string,
  sessionId: string,
): Promise<boolean> {
  const text = await readTextOrNull(lifecycleStateFile(stateDirectory, projectDirectory))
  if (text === null) return false
  const sessions = parseObject(text)?.['sessions']
  return isRecord(sessions) && Object.hasOwn(sessions, sessionId)
}

function lifecycleStateFile(stateDirectory: string, projectDirectory: string): string {
  return `${stateDirectory}/lifecycle/${projectIdForPath(resolve(projectDirectory))}.json`
}

export function projectTrustLevel(
  tomlText: string | null,
  candidates: readonly string[],
  parse: (text: string) => MutableDocument,
): string | null {
  if (tomlText === null) return null
  let document: MutableDocument
  try {
    document = parse(tomlText)
  } catch {
    return null
  }
  const projects = document['projects']
  if (!isRecord(projects)) return null
  for (const candidate of candidates) {
    const entry = projects[candidate]
    if (!isRecord(entry)) continue
    const level = entry['trust_level']
    if (typeof level === 'string') return level
  }
  return null
}
