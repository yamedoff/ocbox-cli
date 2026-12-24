import manifest from '../../package.json' with { type: 'json' }
import { send } from './http.js'

export const USER_AGENT = `ocbox/${manifest.version}`

const SCRIPTS = 'https://raw.githubusercontent.com/yamedoff/ocbox-cli/main'
/** The same line as in the README; running it again updates ocbox. */
export const INSTALL_LINE =
  process.platform === 'win32'
    ? `irm ${SCRIPTS}/install.ps1 | iex`
    : `curl -fsSL ${SCRIPTS}/install.sh | sh`

/** Answers that can mean the service no longer knows a request the way this version makes it. */
const MISUNDERSTOOD = new Set([400, 401, 404, 405, 410, 415, 422, 426])

const numbers = (version: string): number[] | undefined =>
  /^(\d+)\.(\d+)\.(\d+)/u.exec(version)?.slice(1).map(Number)

export function olderThan(version: string, minimum: string): boolean {
  const [have, need] = [numbers(version), numbers(minimum)]
  if (have === undefined || need === undefined) return false
  const at = need.findIndex((part, index) => part !== have[index])
  return at !== -1 && (have[at] as number) < (need[at] as number)
}

/**
 * What to say when this version is too old for the service. It is asked only after a refusal,
 * so a command that works never waits for it, and no answer means the refusal stands as it is.
 */
export async function tooOld(
  api: URL,
  status: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!MISUNDERSTOOD.has(status)) return undefined
  try {
    const answer = await send({
      method: 'GET',
      url: new URL('meta', api),
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      signal,
      timeoutMs: 2_000,
    })
    const { minCliVersion } = JSON.parse(answer.text) as { minCliVersion: string }
    if (answer.status !== 200 || !olderThan(manifest.version, minCliVersion)) return undefined
    return `ocbox ${manifest.version} is too old for OpenCloudBox, which needs ${minCliVersion} or newer. Update it with:\n  ${INSTALL_LINE}`
  } catch {
    return undefined
  }
}
