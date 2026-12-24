import { spawn } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { send } from './http.js'
import {
  AccountError,
  apiAddress,
  CLIENT_ID,
  type Environment,
  readSignIn,
  removeSignIn,
  requestTokens,
  saveSignIn,
} from './sign-in.js'

const SCOPES = 'source:read product:read product:edit product:run offline_access'
const WAIT_MS = 5 * 60_000

const page = (text: string): string =>
  `<!doctype html><meta charset="utf-8"><title>ocbox</title><p>${text}</p>`

/**
 * Signs in with the browser: the service sends it back to a one-time address on this computer
 * with a code, and only this process holds the secret that turns the code into a token.
 */
export async function signInWithBrowser(
  environment: Environment,
  options: { readonly signal: AbortSignal; show(url: string): void; readonly open: boolean },
): Promise<void> {
  const api = apiAddress(environment)
  const secret = randomBytes(32).toString('base64url')
  const state = randomBytes(32).toString('base64url')
  const { address, code, close } = await listenForCode(state, options.signal)
  try {
    const url = new URL('auth/oauth2/authorize', api)
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: address,
      scope: SCOPES,
      state,
      code_challenge: createHash('sha256').update(secret).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString()
    options.show(url.href)
    if (options.open) openBrowser(url.href)
    const signIn = await requestTokens(
      api,
      {
        grant_type: 'authorization_code',
        code: await code,
        code_verifier: secret,
        redirect_uri: address,
      },
      options.signal,
    )
    if (signIn === undefined) throw new AccountError('The service refused the sign-in. Try again.')
    saveSignIn(environment, signIn)
  } finally {
    close()
  }
}

function same(left: string, right: string): boolean {
  const [a, b] = [Buffer.from(left), Buffer.from(right)]
  return a.length === b.length && timingSafeEqual(a, b)
}

async function listenForCode(
  state: string,
  signal: AbortSignal,
): Promise<{ readonly address: string; readonly code: Promise<string>; close(): void }> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`
  const code = new Promise<string>((resolve, reject) => {
    const late = setTimeout(
      () => reject(new AccountError('The browser did not come back in five minutes. Try again.')),
      WAIT_MS,
    )
    server.once('close', () => clearTimeout(late))
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    server.on('request', (request, response) => {
      const url = new URL(request.url ?? '/', `http://${host}`)
      const answer = (status: number, text: string): void => {
        response.writeHead(status, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'close',
        })
        response.end(page(text))
      }
      // The exact host, so a web page that points its own name at this computer gets nowhere.
      const ours =
        request.method === 'GET' &&
        request.headers.host === host &&
        url.pathname === '/callback' &&
        same(url.searchParams.get('state') ?? '', state)
      if (!ours) return answer(400, 'This is not the sign-in that ocbox is waiting for.')
      const given = url.searchParams.get('code')
      if (given === null) {
        answer(200, 'You did not sign in. You can close this window.')
        reject(new AccountError('The sign-in was refused in the browser.'))
      } else {
        answer(200, 'You are signed in. You can close this window.')
        resolve(given)
      }
    })
  })
  // A refusal can arrive before anybody waits for the code.
  code.catch(() => {})
  return {
    address: `http://${host}/callback`,
    code,
    close: () => {
      server.close()
      server.closeIdleConnections()
    },
  }
}

/** Best effort: the address is on screen too. No shell sees it. */
function openBrowser(url: string): void {
  const [program, ...args] =
    process.platform === 'win32'
      ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
      : [process.platform === 'darwin' ? 'open' : 'xdg-open', url]
  spawn(program as string, args, { stdio: 'ignore', detached: true })
    .on('error', () => {})
    .unref()
}

/** Ends the sign-in here, and at the service when it can be reached. */
export async function signOut(environment: Environment): Promise<boolean> {
  const saved = readSignIn(environment)
  if (saved === undefined) return false
  removeSignIn(environment)
  await send({
    method: 'POST',
    url: new URL('auth/oauth2/revoke', saved.api),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      token: saved.refreshToken ?? saved.accessToken,
    }).toString(),
    timeoutMs: 5_000,
  }).catch(() => undefined)
  return true
}
