import { createHash } from 'node:crypto'
import { type Api, ApiError } from '../account/api.js'
import { AccountError, NotReached } from '../account/sign-in.js'
import type { MachineFile } from './contract.js'
import { SKIPPED } from './shell-machine.js'

/** The service's limits for one read. */
const MAX_FILE = 2.5 * 1024 * 1024
const MAX_TOTAL = 12 * 1024 * 1024
const MAX_PATHS = 500
const MAX_AT_ONCE = 3
/** SSH takes over when the service is busy or silent, so neither is waited for. */
const PATIENCE = { once: true, timeoutMs: 15_000 }

interface Listed extends MachineFile {
  readonly size: number
}

/** An answer this road cannot use; the read then goes over SSH. */
class Unusable extends Error {}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isHash = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
const isSize = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u

/** A failure before `choose` that belongs to the caller, not to this road. */
const refusedSignIn = (error: unknown): boolean =>
  error instanceof ApiError
    ? error.status === 401 || error.status === 403
    : error instanceof AccountError && !(error instanceof NotReached)

function listedFrom(answer: unknown): readonly Listed[] {
  if (!isObject(answer)) throw new Unusable()
  const { kind, files } = answer
  if (kind !== 'list' || !Array.isArray(files)) throw new Unusable()
  const seen = new Set<string>()
  return files.map((entry) => {
    if (!isObject(entry)) throw new Unusable()
    const { path, hash, size, executable } = entry
    if (
      typeof path !== 'string' ||
      seen.has(path) ||
      !isHash(hash) ||
      !isSize(size) ||
      typeof executable !== 'boolean'
    )
      throw new Unusable()
    seen.add(path)
    return { path, hash, size, executable }
  })
}

function decode(content: unknown, size: number, hash: string): Buffer {
  if (typeof content !== 'string' || content.length % 4 !== 0 || !BASE64.test(content))
    throw new Unusable()
  const data = Buffer.from(content, 'base64')
  if (data.toString('base64') !== content || data.length !== size) throw new Unusable()
  if (createHash('sha256').update(data).digest('hex') !== hash) throw new Unusable()
  return data
}

function accept(asked: readonly string[], answer: unknown, files: Map<string, Buffer>): void {
  if (!isObject(answer)) throw new Unusable()
  const { kind, files: got, missing } = answer
  if (kind !== 'read' || !Array.isArray(got) || !Array.isArray(missing)) throw new Unusable()
  const wanted = new Set(asked)
  const seen = new Set<string>()
  for (const entry of got) {
    if (!isObject(entry)) throw new Unusable()
    const { path, hash, size, content } = entry
    if (
      typeof path !== 'string' ||
      !wanted.has(path) ||
      seen.has(path) ||
      !isHash(hash) ||
      !isSize(size)
    )
      throw new Unusable()
    seen.add(path)
    files.set(path, decode(content, size, hash))
  }
  for (const path of missing) {
    if (typeof path !== 'string' || !wanted.has(path) || seen.has(path)) throw new Unusable()
    seen.add(path)
  }
  if (seen.size !== wanted.size) throw new Unusable()
}

function split(chosen: readonly string[], sizes: ReadonlyMap<string, number>): string[][] {
  const groups: string[][] = []
  let group: string[] = []
  let bytes = 0
  for (const path of chosen) {
    const size = sizes.get(path) as number
    if (group.length === MAX_PATHS || bytes + size > MAX_FILE) {
      groups.push(group)
      group = []
      bytes = 0
    }
    group.push(path)
    bytes += size
  }
  if (group.length > 0) groups.push(group)
  return groups
}

async function readGroups(
  api: Api,
  box: string,
  groups: readonly string[][],
  signal: AbortSignal,
): Promise<Map<string, Buffer>> {
  const stop = new AbortController()
  const combined = AbortSignal.any([signal, stop.signal])
  const files = new Map<string, Buffer>()
  let failing: unknown
  let next = 0
  const work = async (): Promise<void> => {
    while (failing === undefined) {
      const group = groups[next++]
      if (group === undefined) return
      try {
        const answer = await api.call<unknown>('POST', `sessions/${box}/source/read`, {
          body: { kind: 'read', paths: group },
          signal: combined,
          ...PATIENCE,
        })
        if (failing === undefined) accept(group, answer, files)
      } catch (error) {
        if (!signal.aborted && failing === undefined) failing = error
        stop.abort(error)
        return
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_AT_ONCE, groups.length) }, work))
  signal.throwIfAborted()
  if (failing !== undefined) throw failing
  return files
}

export async function readBoxFiles(options: {
  readonly api: Api
  readonly box: string
  readonly choose: (files: readonly MachineFile[]) => readonly string[]
  readonly signal: AbortSignal
  readonly overSsh: (
    choose: (files: readonly MachineFile[]) => readonly string[],
  ) => Promise<ReadonlyMap<string, Buffer>>
}): Promise<ReadonlyMap<string, Buffer>> {
  const { api, box, choose, signal, overSsh } = options
  signal.throwIfAborted()
  let listed: readonly Listed[]
  try {
    const answer = await api.call<unknown>('POST', `sessions/${box}/source/read`, {
      body: { kind: 'list', skip: SKIPPED },
      signal,
      ...PATIENCE,
    })
    listed = listedFrom(answer)
  } catch (error) {
    signal.throwIfAborted()
    if (refusedSignIn(error)) throw error
    return overSsh(choose)
  }
  signal.throwIfAborted()
  const files = listed.map(({ path, hash, executable }) => ({ path, hash, executable }))
  const chosen = [...new Set(choose(files))]
  signal.throwIfAborted()
  if (chosen.length === 0) return new Map()
  const sizes = new Map(listed.map((file) => [file.path, file.size]))
  let total = 0
  let tooMuch = false
  for (const path of chosen) {
    const size = sizes.get(path)
    if (size === undefined || size > MAX_FILE) tooMuch = true
    else total += size
  }
  if (tooMuch || total > MAX_TOTAL) return overSsh(() => chosen)
  try {
    return await readGroups(api, box, split(chosen, sizes), signal)
  } catch {
    signal.throwIfAborted()
    return overSsh(() => chosen)
  }
}
