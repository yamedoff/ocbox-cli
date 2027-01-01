import { setTimeout as sleep } from 'node:timers/promises'
import { type Api, ApiError } from './api.js'
import { AccountError } from './sign-in.js'

/** What a box has, as the service reports it. A field left out is not printed. */
export interface BoxSpec {
  readonly cpu?: number
  readonly memoryGib?: number
  readonly diskGib?: number
  readonly gpuType?: string
  readonly gpuCount?: number
  readonly usdPerHour?: number
}

export interface BoxInfo {
  readonly id: string
  readonly createdAt: string
  readonly normalizedState: string
  readonly effectiveSpec?: BoxSpec | null
  readonly failure?: { readonly message: string } | null
}

/** What a box is asked to have. A field left out takes the plan's default. */
export interface BoxRequest {
  readonly cpu?: number
  readonly memoryGib?: number
  readonly diskGib?: number
  readonly gpuType?: string
  readonly gpuCount?: number
  readonly lifetimeSeconds?: number
}

export interface BoxRange {
  readonly min: number
  readonly max: number
  readonly default: number
}

export interface BoxExample {
  readonly cpu: number
  readonly memoryGib: number
  readonly diskGib: number
  readonly usdPerHour: number
  readonly planHoursPerHour: number
}

export interface BoxGpuOption {
  readonly gpuType: string
  readonly gpuCounts: readonly number[]
  readonly perGpu: { readonly cpu: number; readonly memoryGib: number; readonly diskGib: number }
  readonly adjustable: boolean
  readonly lifetimeSeconds: BoxRange
  readonly usdPerGpuHour: number
}

export interface BoxOptions {
  readonly cpuBox: {
    readonly cpu: BoxRange
    readonly memoryGib: BoxRange
    readonly diskGib: BoxRange
    readonly lifetimeSeconds: BoxRange
    readonly examples: readonly BoxExample[]
  }
  readonly gpuTypes: readonly BoxGpuOption[]
}

export interface BoxProblem {
  readonly field: string
  readonly reason:
    | 'unknown_field'
    | 'wrong_type'
    | 'out_of_range'
    | 'not_offered'
    | 'needs_gpu_type'
  readonly message: string
  readonly use?: string
  readonly requested?: number | string
  readonly min?: number
  readonly max?: number
  readonly values?: readonly (number | string)[]
  readonly limitedBy?: 'plan' | 'catalog'
}

export interface BoxCheckAccepted {
  readonly ok: true
  readonly box: {
    readonly cpu: number
    readonly memoryGib: number
    readonly diskGib: number
    readonly gpuType?: string
    readonly gpuCount?: number
    readonly lifetimeSeconds: number
  }
  readonly usdPerHour: number
  readonly planHoursPerHour?: number
  readonly capacity?: 'free' | 'unknown'
  readonly message: string
}

export interface BoxCheckRefused {
  readonly ok: false
  readonly reasonCode: string
  readonly message: string
  readonly nextStep: string
  readonly problems: readonly BoxProblem[]
  readonly gpuAlternatives?: readonly { readonly gpuType: string; readonly gpuCount: number }[]
}

export type BoxCheck = BoxCheckAccepted | BoxCheckRefused

interface Page<Item> {
  readonly data: readonly Item[]
  readonly nextCursor: string | null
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

/** What the caller's plan allows a box to ask for. */
export function boxOptions(api: Api, signal?: AbortSignal): Promise<BoxOptions> {
  return api.call<BoxOptions>('GET', 'box-options', { signal })
}

/** Whether the plan allows exactly this box and what it costs. Creates nothing. */
export function checkBox(api: Api, spec: BoxRequest, signal?: AbortSignal): Promise<BoxCheck> {
  return api.call<BoxCheck>('POST', 'box-check', { body: { requestedSpec: spec }, signal })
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
    readonly spec: BoxRequest
    readonly signal?: AbortSignal
  },
): Promise<BoxInfo> {
  const { project, spec, signal } = options
  const owner = await projectNamed(api, project, signal)
  const { session } = await api.call<{ session: { id: string } }>(
    'POST',
    `projects/${owner}/sessions`,
    { body: { requestedSpec: spec }, signal },
  )
  const box = await untilRunning(api, session.id, signal)
  return { ...box, id: session.id }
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

async function untilRunning(api: Api, box: string, signal?: AbortSignal): Promise<BoxInfo> {
  const giveUp = Date.now() + STATE_LIMIT_MS
  for (;;) {
    const info = await api.call<BoxInfo>('GET', `sessions/${box}`, { signal })
    const { normalizedState, failure } = info
    if (normalizedState === 'running') return info
    if (['failed', 'destroying', 'destroyed'].includes(normalizedState))
      throw new AccountError(failure?.message ?? `The box is ${normalizedState}.`)
    if (Date.now() > giveUp) throw new AccountError(`The box is still ${normalizedState}.`)
    await sleep(300, undefined, { signal })
  }
}
