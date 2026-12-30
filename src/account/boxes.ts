import { setTimeout as sleep } from 'node:timers/promises'
import { type Api, ApiError } from './api.js'
import { AccountError } from './sign-in.js'

export interface BoxInfo {
  readonly id: string
  readonly createdAt: string
  readonly normalizedState: string
  readonly effectiveSpec: { readonly sizeId?: string } | null
  readonly failure?: { readonly message: string } | null
}

interface Page<Item> {
  readonly data: readonly Item[]
  readonly nextCursor: string | null
}

export interface BoxSize {
  readonly id: string
  readonly gpuType: string | null
  readonly gpuCount: number
  readonly cpuMillicores: number
  readonly memoryBytes: number
  readonly price: { readonly microUsdPerHour: number }
}

async function all<Item>(api: Api, path: string, signal?: AbortSignal): Promise<Item[]> {
  const items: Item[] = []
  let cursor: string | null = null
  do {
    const query: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`
    const page: Page<Item> = await api.call('GET', `${path}?limit=100${query}`, { signal })
    items.push(...page.data)
    cursor = page.nextCursor
  } while (cursor !== null)
  return items
}

export function listBoxes(api: Api, signal?: AbortSignal): Promise<BoxInfo[]> {
  return all(api, 'sessions', signal)
}

/** The hours left on the account's plan, in words, or nothing for an account that has no limit. */
export async function hoursLeft(api: Api, signal?: AbortSignal): Promise<string | undefined> {
  const { hoursLeft: left, hoursUntil: until } = await api.call<{
    hoursLeft?: number | null
    hoursUntil?: string | null
  }>('GET', 'billing', { signal })
  if (typeof left !== 'number') return undefined
  const day =
    typeof until === 'string'
      ? ` until ${new Date(until).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' })}`
      : ''
  return `${left} ${left === 1 ? 'hour' : 'hours'} left${day}`
}

export async function listSizes(api: Api, signal?: AbortSignal): Promise<readonly BoxSize[]> {
  const { data } = await api.call<{ data: readonly BoxSize[] }>('GET', 'sizes', { signal })
  return data
}

/** Boxes belong to a project of the account; ours carries the name of the folder. */
async function projectNamed(api: Api, name: string, signal?: AbortSignal): Promise<string> {
  const known = await all<{ id: string; name: string }>(api, 'projects', signal)
  const found = known.find((project) => project.name === name)
  if (found !== undefined) return found.id
  const made = await api.call<{ id: string }>('POST', 'projects', { body: { name }, signal })
  return made.id
}

export async function createBox(
  api: Api,
  options: {
    readonly project: string
    readonly spec: Readonly<Record<string, unknown>>
    readonly signal?: AbortSignal
  },
): Promise<string> {
  const { project, spec, signal } = options
  const owner = await projectNamed(api, project, signal)
  const { session } = await api.call<{ session: { id: string } }>(
    'POST',
    `projects/${owner}/sessions`,
    { body: { requestedSpec: spec }, signal },
  )
  await untilRunning(api, session.id, signal)
  return session.id
}

export async function deleteBox(api: Api, box: string, signal?: AbortSignal): Promise<void> {
  await api.call('POST', `sessions/${box}/destroy`, { body: {}, signal })
}

export interface Link {
  readonly id: string
  readonly sessionId: string
  readonly target: { readonly port: number }
  readonly access: string
  readonly wakesBox: boolean
  readonly url: string
  readonly createdAt: string
}

/** A lasting link to a port in the box; it opens through the web app. */
export function createLink(
  api: Api,
  box: string,
  port: number,
  signal?: AbortSignal,
): Promise<Link> {
  return api.call<Link>('POST', `sessions/${box}/links`, {
    body: { target: { port } },
    signal,
  })
}

/** `stop` keeps the box's files; `pause` keeps its running programs too. Returns once it is done. */
export async function restBox(
  api: Api,
  box: string,
  how: 'stop' | 'pause',
  signal?: AbortSignal,
): Promise<void> {
  if (how === 'stop') await api.call('POST', `sessions/${box}/stop`, { body: {}, signal })
  else await api.call('POST', `sessions/${box}/pause`, { body: {}, signal })
  const [going, done] = how === 'stop' ? ['stopping', 'stopped'] : ['pausing', 'paused']
  const giveUp = Date.now() + STATE_LIMIT_MS
  for (let left = false; ; ) {
    const { normalizedState, failure } = await api.call<BoxInfo>('GET', `sessions/${box}`, {
      signal,
    })
    if (normalizedState === done) return
    if (normalizedState === going) left = true
    // Back to running, or gone another way: it will not get there any more.
    else if (left || normalizedState !== 'running')
      throw new AccountError(
        failure?.message ?? `The box did not ${how}; it is ${normalizedState} now.`,
      )
    if (Date.now() > giveUp) throw new AccountError(`The box is still ${normalizedState}.`)
    await sleep(300, undefined, { signal })
  }
}

export function stopped(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    (error.reason === 'box_stopped' || error.reason === 'api_box_state_conflict')
  )
}

export async function startBox(api: Api, box: string, signal?: AbortSignal): Promise<void> {
  const { normalizedState } = await api.call<BoxInfo>('GET', `sessions/${box}`, { signal })
  if (['stopping', 'stopped', 'pausing', 'paused'].includes(normalizedState))
    await api.call('POST', `sessions/${box}/start`, { body: {}, signal })
  await untilRunning(api, box, signal)
}

const STATE_LIMIT_MS = 120_000

async function untilRunning(api: Api, box: string, signal?: AbortSignal): Promise<void> {
  const giveUp = Date.now() + STATE_LIMIT_MS
  for (;;) {
    const { normalizedState, failure } = await api.call<BoxInfo>('GET', `sessions/${box}`, {
      signal,
    })
    if (normalizedState === 'running') return
    if (['failed', 'destroying', 'destroyed'].includes(normalizedState))
      throw new AccountError(failure?.message ?? `The box is ${normalizedState}.`)
    if (Date.now() > giveUp) throw new AccountError(`The box is still ${normalizedState}.`)
    await sleep(300, undefined, { signal })
  }
}
