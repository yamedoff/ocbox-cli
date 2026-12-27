import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { tryLock, unlock } from '../platform/file-lock.js'
import { resolveCurrentPlatformPaths } from '../platform/paths.js'
import { neverConnected, send } from './http.js'
import { tooOld } from './version.js'

export const CLIENT_ID = 'ocb_cli'
const DEFAULT_API = 'https://api.opencloudbox.dev'
/** A token this close to its end may expire on the way. */
const MARGIN_MS = 60_000
const LOCK_STALE_MS = 40_000

export type Environment = Readonly<Record<string, string | undefined>>

/** Something about the account: signed out, or refused. The message is printed as it is. */
export class AccountError extends Error {
  override readonly name = 'AccountError'
}

/** The service could not be asked at all just now, so nothing was sent. Later it may work. */
export class NotReached extends AccountError {}

export const notConnected = (host: string): NotReached =>
  new NotReached(`Could not connect to ${host}. Check your network and try again.`)

export interface SignIn {
  /** The tokens belong to this service and are never sent to another. */
  readonly api: string
  readonly accessToken: string
  readonly refreshToken?: string
  /** Milliseconds since 1970. */
  readonly expiresAt: number
}

export function apiAddress(environment: Environment): URL {
  const given = environment['OCBOX_API_URL'] || DEFAULT_API
  let url: URL
  try {
    url = new URL(given)
  } catch {
    throw new AccountError(`OCBOX_API_URL is not a web address: ${given}`)
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
    throw new AccountError('OCBOX_API_URL must use https')
  return new URL(`${url.pathname.replace(/\/(?:v1\/?)?$/u, '')}/v1/`, url.origin)
}

export function signInPath(environment: Environment): string {
  return join(resolveCurrentPlatformPaths(environment).stateDirectory, 'sign-in.json')
}

export function readSignIn(environment: Environment): SignIn | undefined {
  try {
    const saved = JSON.parse(readFileSync(signInPath(environment), 'utf8')) as SignIn
    return typeof saved.accessToken === 'string' && typeof saved.api === 'string'
      ? saved
      : undefined
  } catch {
    return undefined
  }
}

/** Only this user can read the file: mode 0600, and on Windows the user's own profile folder. */
export function saveSignIn(environment: Environment, signIn: SignIn): void {
  const path = signInPath(environment)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const next = `${path}.${process.pid}`
  writeFileSync(next, JSON.stringify(signIn), { mode: 0o600 })
  renameSync(next, path)
}

export function removeSignIn(environment: Environment): void {
  rmSync(signInPath(environment), { force: true })
}

/** Turns the token endpoint's answer into what is saved, or `undefined` when it refused. */
export async function requestTokens(
  api: URL,
  fields: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<SignIn | undefined> {
  const answer = await send({
    method: 'POST',
    url: new URL('auth/oauth2/token', api),
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...fields }).toString(),
    signal,
  }).catch((error: unknown) => {
    if (signal?.aborted) throw error
    if (neverConnected(error)) throw notConnected(api.host)
    throw new NotReached(`Signing in failed: ${error instanceof Error ? error.message : error}.`)
  })
  if (answer.status === 400 || answer.status === 401) {
    const old = await tooOld(api, answer.status, signal)
    if (old !== undefined) throw new AccountError(old)
    return undefined
  }
  if (answer.status >= 500 || answer.status === 429)
    throw new NotReached(`Signing in failed: the service answered ${answer.status}.`)
  if (answer.status !== 200)
    throw new AccountError(`Signing in failed: the service answered ${answer.status}.`)
  const tokens = JSON.parse(answer.text) as {
    access_token: string
    refresh_token?: string
    expires_in: number | string
  }
  return {
    api: api.href,
    accessToken: tokens.access_token,
    ...(tokens.refresh_token === undefined ? {} : { refreshToken: tokens.refresh_token }),
    expiresAt: Date.now() + Number(tokens.expires_in) * 1000,
  }
}

const SIGNED_OUT = 'You are not signed in to OpenCloudBox. Run `ocbox login`.'

/** The token to send: `OCBOX_TOKEN` when set, else the saved sign-in, renewed when it is due. */
export async function accessToken(
  environment: Environment,
  options: { readonly refused?: string; readonly signal?: AbortSignal | undefined } = {},
): Promise<string> {
  const given = environment['OCBOX_TOKEN']
  if (given !== undefined && given !== '') {
    if (options.refused === given) throw new AccountError('The service refused OCBOX_TOKEN.')
    return given
  }
  const api = apiAddress(environment)
  const usable = (): string | undefined => {
    const saved = readSignIn(environment)
    if (saved?.api !== api.href) throw new AccountError(SIGNED_OUT)
    const fresh = saved.expiresAt - MARGIN_MS > Date.now() && saved.accessToken !== options.refused
    return fresh ? saved.accessToken : undefined
  }
  const now = usable()
  if (now !== undefined) return now
  // A renewal ends the old tokens, so two commands must not both do it.
  const lock = `${signInPath(environment)}.lock`
  while (!tryLock(lock, LOCK_STALE_MS)) await sleep(50, undefined, { signal: options.signal })
  try {
    const renewed = usable()
    if (renewed !== undefined) return renewed
    const refreshToken = readSignIn(environment)?.refreshToken
    const next =
      refreshToken === undefined
        ? undefined
        : await requestTokens(
            api,
            { grant_type: 'refresh_token', refresh_token: refreshToken },
            options.signal,
          )
    if (next === undefined) throw new AccountError('Your sign-in has ended. Run `ocbox login`.')
    saveSignIn(environment, refreshToken === undefined ? next : { refreshToken, ...next })
    return next.accessToken
  } finally {
    unlock(lock)
  }
}
