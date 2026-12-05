#!/usr/bin/env node
/**
 * Release staging smoke. Drives the installed `ocbox` command through the
 * public happy path — prove the stored login is accepted by the configured
 * hosted API, create or reuse the workspace project, list sizes, start a box,
 * run one command in it, list the Sessions, destroy — and always attempts the
 * destroy from a finally step. After a dedicated hosted login, it then runs
 * `ocbox auth logout --json` so the issued OAuth family is revoked instead of
 * merely losing its local copy with the temporary home.
 *
 * Self-test (no secrets, fake `ocbox` on PATH):
 *   node scripts/staging-smoke.mjs --self-test
 *
 * Live run (the workflow supplies both secrets):
 *   OCB_STAGING_API_URL=... OCB_STAGING_CLI_TOKEN=... node scripts/staging-smoke.mjs
 *
 * The live path needs the built CLI in this checkout (`pnpm run build`) so it
 * can place the supplied access token in the same protected credential store
 * the CLI reads. It never prints either secret and never prints a size id or a
 * raw HTTP body.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const defaultTimeoutMilliseconds = 120_000
const startTimeoutMilliseconds = 900_000
const destroyTimeoutMilliseconds = 300_000
const logoutTimeoutMilliseconds = 120_000
const defaultSetupTimeoutMilliseconds = 300_000
const maximumOutputBytes = 16 * 1024 * 1024
const runMarkerPattern = /^ocb-smoke-[A-Za-z0-9-]{1,64}$/
const argumentPattern = /^[A-Za-z0-9._:-]{1,128}$/

function fail(message) {
  throw new Error(message)
}

function lastNonEmptyLine(output) {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  return lines.at(-1) ?? ''
}

function parseJsonLine(line) {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

/**
 * Reads the CLI's own output. `--json` prints one pretty-printed envelope
 * across many lines (src/output/writer.ts), while `--jsonl` prints one compact
 * envelope per line. The whole text is read first and the JSONL stream is the
 * fallback, so neither shape is mistaken for the other.
 */
function jsonDocuments(text) {
  const trimmed = text.trim()
  if (trimmed !== '') {
    const document = parseJsonLine(trimmed)
    if (document !== null) return [document]
  }
  const documents = []
  for (const line of text.split(/\r?\n/)) {
    const candidate = line.trim()
    if (candidate === '') continue
    const document = parseJsonLine(candidate)
    if (document !== null) documents.push(document)
  }
  return documents
}

function errorText(envelope) {
  const data = envelope?.data
  if (data !== null && typeof data === 'object') {
    const code = typeof data.code === 'string' ? data.code : undefined
    const message = typeof data.message === 'string' ? data.message : undefined
    if (code !== undefined && message !== undefined) return `${code}: ${message}`
    if (message !== undefined) return message
  }
  return 'the CLI reported an error'
}

/** Returns the CLI's own error line, never a whole response body. */
export function cliErrorLine(stderr, stdout) {
  for (const document of jsonDocuments(stderr).reverse()) {
    if (document?.kind === 'error') return errorText(document)
  }
  for (const document of jsonDocuments(stdout).reverse()) {
    if (document?.kind === 'error') return errorText(document)
    if (document?.kind === 'result' && document.outcome === 'infrastructure_error') {
      return errorText({ data: document.error })
    }
    if (document?.kind === 'result' && typeof document.result?.exitCode === 'number') {
      return `remote command exited with code ${document.result.exitCode}`
    }
    if (
      document?.kind === 'event' &&
      document.event === 'completed' &&
      typeof document.result?.exitCode === 'number'
    ) {
      return `remote command exited with code ${document.result.exitCode}`
    }
  }
  return lastNonEmptyLine(stderr) || lastNonEmptyLine(stdout) || 'the CLI printed no error line'
}

/** One command failure that names the command, its exit code and the CLI's line. */
export function formatCliFailure(command, result) {
  const timeout = result.timedOut ? ' (timed out)' : ''
  const status = result.status ?? 'none'
  return `ocbox ${command} failed with exit code ${status}${timeout}: ${cliErrorLine(
    result.stderr,
    result.stdout,
  )}`
}

/**
 * Reads the `auth.status` facts `--verify` printed and checks the session the
 * CLI reports is usable and bound to the configured hosted API. This is not an
 * independent server-reachability assertion: `--verify` retains stored facts
 * while an identity check is unavailable; the real `init` and subsequent HTTP
 * calls prove acceptance. No redacted expiry metadata is inferred from here.
 *
 * The data is the published `AuthStatusView` (`src/auth/service.ts`):
 * `loggedIn`, `issuer`, `scopes`, `expired` and the two expiry fields. There is
 * no separate `source` field; `--verify`'s own evidence is that `issuer` names
 * the configured hosted API and the command exited 0 (it exits 1 when
 * `loggedIn` is false, and a refusal raises an error instead of a result). The
 * redaction pass masks any key containing "token", so `accessTokenExpiresAt`
 * arrives as `[REDACTED]` and is not a fact this check can read.
 *
 * The issuer is compared canonicalized (`URL.origin` plus the trimmed
 * pathname, with a trailing `/v1` removed once) because `normalizeIssuer`
 * strips a trailing slash and the pinned API version segment from the
 * configured base, and a deployment subpath is preserved.
 */
export function authenticatedSessionFromStatus(data, expectedIssuer) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    fail('ocbox auth status --verify did not print a status object')
  }
  // An expired credential also carries `loggedIn: false`, so name the precise
  // fact first; the generic line is for a session the CLI never held.
  if (data.expired !== false) {
    fail('ocbox auth status --verify reported an expired credential')
  }
  if (data.loggedIn !== true) {
    const reason = typeof data.reasonCode === 'string' ? ` (Reason ${data.reasonCode})` : ''
    fail(`ocbox auth status --verify did not prove a signed-in session${reason}`)
  }
  if (!Array.isArray(data.scopes) || data.scopes.length === 0) {
    fail('ocbox auth status --verify did not report the session scopes')
  }
  if (typeof data.issuer !== 'string' || !sameHostedIssuer(data.issuer, expectedIssuer)) {
    fail('ocbox auth status --verify is not bound to the configured hosted API')
  }
  return data
}

/**
 * One issuer spelling, the way `normalizeIssuer` writes it: trailing slashes
 * trimmed, then a trailing `/v1` trimmed once (the pinned API version segment).
 * A deployment subpath is preserved.
 */
function canonicalIssuer(value) {
  // `normalizeIssuer` trims the input first, so a padded value is the same
  // issuer rather than a rejection.
  const parsed = new URL(value.trim())
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '').replace(/\/v1\/?$/, '')}`
}

function sameHostedIssuer(reported, expected) {
  try {
    return canonicalIssuer(reported) === canonicalIssuer(expected)
  } catch {
    return false
  }
}

/**
 * Runs `ocbox auth status --verify --json` and requires the result to prove the
 * session the configured hosted API accepts. Shared by the live journey and
 * the self-test so both interpret the real envelope the same way.
 *
 * The exit code is not the signal on its own: `auth status` exits 1 for a
 * signed-out session while still printing the `auth.status` result envelope
 * (`src/commands/auth/status.ts`). So a result envelope is read whatever the
 * exit code, an error envelope is reported with the CLI's own line, and only
 * a run with neither is a spawned-command failure. A verified status that
 * still exited non-zero is refused.
 */
export async function verifyInstalledAuth({
  command,
  env,
  cwd,
  expectedIssuer,
  timeoutMilliseconds,
}) {
  let result
  try {
    result = await runProcess(command, ['auth', 'status', '--verify', '--json'], {
      env,
      cwd,
      timeoutMilliseconds: timeoutMilliseconds ?? defaultTimeoutMilliseconds,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    fail(`ocbox auth could not run: ${message}`)
  }
  let status
  for (const document of jsonDocuments(result.stdout).reverse()) {
    if (document?.kind === 'result' && document.name === 'auth.status') {
      status = document.data
      break
    }
  }
  if (status === undefined) {
    for (const document of [...jsonDocuments(result.stderr), ...jsonDocuments(result.stdout)]) {
      if (document?.kind === 'error') fail(errorText(document))
    }
    return fail(formatCliFailure('auth status --verify', result))
  }
  const data = authenticatedSessionFromStatus(status, expectedIssuer)
  // The command exits 0 exactly when it reports a signed-in session; a status
  // that reports one but exits non-zero is not a check this smoke can trust.
  if (result.status !== 0) {
    fail(`ocbox auth status --verify exited ${result.status ?? 'none'} while reporting a session`)
  }
  return data
}

/**
 * Validates the CLI's own `auth.logout --json` outcome.
 *
 * The CLI keeps logout's exit code 0 even when the remote revoke call fails
 * (`src/auth/service.ts` returns `revoked: false` and still clears local
 * material, `src/auth/views.ts` calls it a server-side failure). A bare exit
 * code therefore cannot prove the OAuth family is gone, so the result envelope
 * is what the smoke checks: a non-zero exit, a missing envelope or a
 * non-boolean field is a failure, and a truthfully unrevoked logout is
 * returned as `revoked: false` for the caller to report.
 */
export function authLogoutView(result) {
  if (result.status !== 0) fail(formatCliFailure('auth logout', result))
  // Structured output sends a command error to stderr and exits 1, but read
  // the error envelope here too so a status-0 run is never reported as a
  // missing result when the CLI named its own error.
  for (const document of jsonDocuments(result.stderr).reverse()) {
    if (document?.kind === 'error') fail(errorText(document))
  }
  const view = parseResultEnvelope(result.stdout, 'auth.logged_out')
  if (view?.loggedOut !== true) fail('ocbox auth logout did not report loggedOut: true')
  if (typeof view.revoked !== 'boolean') {
    fail('ocbox auth logout did not report whether the credential was revoked')
  }
  return view
}

/** Runs `ocbox auth logout --json` and returns the validated outcome. */
async function runAuthLogout({ command, env, cwd, timeoutMilliseconds }) {
  let result
  try {
    result = await runProcess(command, ['auth', 'logout', '--json'], {
      cwd,
      env,
      timeoutMilliseconds: timeoutMilliseconds ?? logoutTimeoutMilliseconds,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    fail(`ocbox auth logout could not run: ${message}`)
  }
  return authLogoutView(result)
}

/** Finds one result envelope by name and returns its data. */
export function parseResultEnvelope(stdout, expectedName) {
  for (const document of jsonDocuments(stdout).reverse()) {
    if (document?.kind === 'error') fail(errorText(document))
    if (document?.kind === 'result' && document.name === expectedName) return document.data
  }
  return fail(`ocbox did not print a ${expectedName} result`)
}

/** Decodes the JSONL stream from `ocbox exec --jsonl`. */
export function parseExecOutput(stdout) {
  const chunks = []
  let exitCode = null
  let error = null
  for (const document of jsonDocuments(stdout)) {
    if (document?.kind === 'error') {
      error = errorText(document)
      continue
    }
    if (
      document?.kind === 'event' &&
      document.event === 'stdout' &&
      document.encoding === 'base64' &&
      typeof document.data === 'string'
    ) {
      chunks.push(Buffer.from(document.data, 'base64').toString('utf8'))
    }
    if (
      document?.kind === 'event' &&
      document.event === 'completed' &&
      document.result !== undefined
    ) {
      exitCode = document.result.exitCode ?? null
    }
    if (document?.kind === 'result' && document.result !== undefined) {
      exitCode = document.result.exitCode ?? null
    }
    if (document?.kind === 'result' && document.outcome === 'infrastructure_error') {
      error = errorText({ data: document.error })
    }
  }
  return { output: chunks.join(''), exitCode, error }
}

/**
 * Picks the smallest size the list returned: CPU first, then memory, then disk.
 * A size that omits a measure sorts after one that reports it; equal measures
 * break on the id so the choice is deterministic.
 */
export function smallestSize(sizes) {
  if (!Array.isArray(sizes) || sizes.length === 0) fail('ocbox sizes returned no sizes')
  const measure = (size, key) => {
    const value = size?.[key]
    return typeof value === 'number' && Number.isFinite(value) ? value : Number.POSITIVE_INFINITY
  }
  return [...sizes].sort((left, right) => {
    for (const key of ['cpuMillicores', 'memoryBytes', 'diskBytes']) {
      const leftValue = measure(left, key)
      const rightValue = measure(right, key)
      if (leftValue < rightValue) return -1
      if (leftValue > rightValue) return 1
    }
    return String(left?.id ?? '').localeCompare(String(right?.id ?? ''))
  })[0]
}

function assertSafeArgument(value, label) {
  if (typeof value !== 'string' || !argumentPattern.test(value)) {
    fail(`${label} contains characters the smoke does not pass to a command`)
  }
}

function quoteWindowsArgument(value) {
  if (!/[\s"]/.test(value)) return value
  return `"${value.replaceAll('"', '\\"')}"`
}

/**
 * Builds the `cmd.exe /c` line for the Windows runners. A bare command name
 * stays unquoted: cmd expands `%~dp0` to the current directory when a batch
 * file is invoked as `"ocbox"`, so the installed npm-style `ocbox.cmd` would
 * look for its files in the workspace. A quoted full path still expands
 * correctly, so only arguments (and paths with spaces) get quotes.
 */
export function windowsCommandLine(command, args) {
  // cmd.exe /s strips the outer quote pair; the inner command line is what runs.
  return `"${[command, ...args].map(quoteWindowsArgument).join(' ')}"`
}

function invocationFor(command, args) {
  if (process.platform !== 'win32') return { command, args }
  return {
    command: process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', windowsCommandLine(command, args)],
    windowsVerbatimArguments: true,
  }
}

function runProcess(command, args, options) {
  return new Promise((resolvePromise, rejectPromise) => {
    const invocation = invocationFor(command, args)
    const child = spawn(invocation.command, invocation.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments === true,
    })
    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let timedOut = false
    let settled = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, options.timeoutMilliseconds)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (stdoutBytes >= maximumOutputBytes) return
      stdout += chunk
      stdoutBytes += Buffer.byteLength(chunk)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      if (stderrBytes >= maximumOutputBytes) return
      stderr += chunk
      stderrBytes += Buffer.byteLength(chunk)
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      rejectPromise(error)
    })
    child.once('close', (status) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      resolvePromise({ status, stdout, stderr, timedOut })
    })
  })
}

async function runCli({
  command,
  args,
  env,
  cwd,
  timeoutMilliseconds = defaultTimeoutMilliseconds,
}) {
  const name = args[0] ?? 'ocbox'
  let result
  try {
    result = await runProcess(command, args, { env, cwd, timeoutMilliseconds })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    fail(`ocbox ${name} could not run: ${message}`)
  }
  if (result.status !== 0) fail(formatCliFailure(name, result))
  return result
}

/**
 * The named smoke flow. `auth status --verify`, `init` and the dedicated-login
 * logout belong to {@link runStagingJourney} because a fresh workspace needs a
 * proven session and a project before `start`, and the issued OAuth family is
 * revoked only after the Session is gone; this function itself runs exactly
 * sizes, start, exec, ls and destroy.
 */
export async function runSmoke(options) {
  const {
    command = 'ocbox',
    env = process.env,
    cwd,
    marker,
    timeoutMilliseconds = defaultTimeoutMilliseconds,
  } = options
  assertSafeArgument(marker, 'run marker')
  if (!runMarkerPattern.test(marker)) fail('run marker does not have the ocb-smoke- shape')

  const cli = (args, timeout) =>
    runCli({
      command,
      args,
      env,
      cwd,
      timeoutMilliseconds: timeout ?? timeoutMilliseconds,
    })

  const listed = await cli(['sizes', '--json'])
  const sizes = parseResultEnvelope(listed.stdout, 'sizes.listed').sizes
  const size = smallestSize(sizes)
  assertSafeArgument(size.id, 'size id')

  let startAttempted = false
  let sessionId
  let failure
  try {
    startAttempted = true
    const started = await cli(['start', '--size', size.id, '--json'], startTimeoutMilliseconds)
    const view = parseResultEnvelope(started.stdout, 'session.started')
    sessionId = view?.session?.id
    if (typeof sessionId !== 'string' || sessionId === '') {
      fail('ocbox start returned no session id')
    }

    const executed = await cli(['exec', '--jsonl', '--', 'echo', marker])
    const output = parseExecOutput(executed.stdout)
    if (output.error !== null) fail(`ocbox exec failed: ${output.error}`)
    if (!output.output.includes(marker)) fail('ocbox exec did not print the smoke marker')
    if (output.exitCode !== null && output.exitCode !== 0) {
      fail(`ocbox exec reported exit code ${output.exitCode}`)
    }

    const lists = await cli(['ls', '--json'])
    const views = parseResultEnvelope(lists.stdout, 'sessions.listed')
    if (!Array.isArray(views)) fail('ocbox ls did not print a list of Sessions')
    if (!views.some((view) => view?.session?.id === sessionId)) {
      fail('ocbox ls did not list the Session the smoke started')
    }
  } catch (error) {
    failure = error
  } finally {
    if (startAttempted) {
      try {
        const destroyed = await cli(['destroy', '--yes', '--json'], destroyTimeoutMilliseconds)
        const view = parseResultEnvelope(destroyed.stdout, 'session.destroyed')
        if (view?.session?.state !== 'destroyed') {
          fail('ocbox destroy did not report a destroyed session')
        }
      } catch (error) {
        if (failure === undefined) {
          failure = error
        } else {
          const message = error instanceof Error ? error.message : String(error)
          failure.message = `${failure.message}; destroy also failed: ${message}`
        }
      }
    }
  }

  if (failure !== undefined) throw failure
  return { marker, sizeId: size.id, sessionId }
}

/**
 * Copies the process environment for an installed CLI child. Every
 * `OCB_STAGING_*` name is dropped, whatever its suffix: the workflow passes
 * the staging secrets in that namespace, and a name added later must not reach
 * a child by inheritance. Matching ignores case because Windows child
 * environments are case-insensitive. The process environment itself is never
 * changed, so a setup callback can still read the values it needs.
 */
function childEnvironment(environment) {
  const scrubbed = {}
  for (const [name, value] of Object.entries(environment)) {
    if (/^OCB_STAGING_/i.test(name)) continue
    scrubbed[name] = value
  }
  return scrubbed
}

function isolatedEnvironment(root, apiUrl, environment) {
  const home = join(root, 'home')
  const state = join(root, 'state')
  const config = join(root, 'config')
  const cache = join(root, 'cache')
  const local = join(root, 'local')
  const roaming = join(root, 'roaming')
  const xdgState = join(root, 'xdg-state')
  const env = {
    ...childEnvironment(environment),
    ...(process.platform === 'win32'
      ? {
          HOME: home,
          USERPROFILE: home,
          APPDATA: roaming,
          LOCALAPPDATA: local,
        }
      : process.platform === 'darwin'
        ? { HOME: home }
        : {
            HOME: home,
            XDG_CONFIG_HOME: config,
            XDG_STATE_HOME: xdgState,
            XDG_CACHE_HOME: cache,
          }),
    OCBOX_API_URL: apiUrl,
    OCBOX_STATE_DIR: state,
    // A detached warm daemon would outlive this one-shot smoke.
    OCBOX_WARM: '0',
    NO_COLOR: '1',
  }
  // The token is handed to the credential store, never to a child process.
  return {
    home,
    state,
    xdgState,
    directories: [home, state, config, cache, local, roaming, xdgState],
    env,
  }
}

/**
 * Seeds the shared static staging token into the protected store the installed
 * CLI reads. It reports `dedicatedLogin: false`: this credential is one
 * repository secret shared by every OS job and must never be sent to
 * `auth logout`. The dedicated-login handoff replaces this seeding and reports
 * `dedicatedLogin: true`.
 */
async function installCredential({ apiUrl, token, env, home, state, packageRoot }) {
  const infrastructurePath = join(packageRoot, 'dist', 'infrastructure.js')
  let infrastructure
  try {
    infrastructure = await import(pathToFileURL(infrastructurePath).href)
  } catch {
    fail(
      `The built CLI infrastructure entrypoint is unavailable at ${infrastructurePath}; ` +
        'run `pnpm run build` first.',
    )
  }

  const platform =
    process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
  const paths = infrastructure.resolvePlatformPaths({
    platform,
    homeDirectory: home,
    environment: env,
    isWsl: false,
  })
  if (paths.credentialDirectory === null) {
    fail('Protected credential storage is unavailable for this staging smoke')
  }

  let endpoints
  try {
    endpoints = infrastructure.protocolEndpointsFromIssuer(apiUrl)
  } catch {
    fail('OCB_STAGING_API_URL is not a valid hosted API origin')
  }

  const key = {
    accountId: infrastructure.CLI_CREDENTIAL_ACCOUNT_ID,
    kind: 'hosted-oauth',
    provider: infrastructure.CLI_CREDENTIAL_PROVIDER,
  }
  const scopes = [...infrastructure.DEFAULT_SCOPES]
  const store = new infrastructure.ProtectedFileCredentialStore(paths.credentialDirectory)
  await store.set(key, {
    accessToken: token,
    // The supplied staging token is not a rotating OAuth family. A null expiry
    // keeps the CLI from trying to refresh it; a rejected token fails closed.
    expiresAt: null,
    scopes,
    tokenType: 'Bearer',
  })
  const metadata = new infrastructure.AuthMetadataStore(join(state, 'auth.json'))
  await metadata.save({
    schemaVersion: 1,
    clientId: endpoints.clientId,
    expiresAt: null,
    identity: key,
    issuer: endpoints.issuer,
    scopes,
    updatedAt: new Date().toISOString(),
  })
  return { dedicatedLogin: false }
}

function requiredSecret(environment, name) {
  const value = environment[name]
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function smokeRunId(environment) {
  const raw = environment.GITHUB_RUN_ID ?? randomUUID()
  const cleaned = raw.replace(/[^A-Za-z0-9-]/g, '').slice(0, 48)
  return cleaned === '' ? randomUUID() : cleaned
}

/**
 * Runs one installed-CLI staging journey in throwaway directories, all with
 * the same isolated environment, and always removes the temporary root.
 *
 * Order: the injected `setup`, then `auth status --verify`, then `init`, then
 * the lifecycle smoke, then — only when the setup reported a truly dedicated
 * per-run login — `auth logout`. The Session destroy still precedes logout and
 * runs on failures, as before.
 *
 * `setup` is the seam a login probe plugs into. It is called after the
 * isolated directories and the workspace exist and before the verification,
 * with the paths and environment every installed CLI command will use, and it
 * places whatever credentials the CLI needs inside them. Its context's `env`
 * is the scrubbed environment of the CLI children, so it must not add secrets
 * to it; the parent process environment is untouched and still holds any value
 * the setup itself needs. Nothing is copied out of the setup: the CLI reads
 * the same directories it wrote.
 *
 * The setup's resolved value decides the logout: `{ dedicatedLogin: true }`
 * means the credential is a per-run login whose issued OAuth family must be
 * revoked. Anything else — including the legacy shared static credential
 * seed — is left alone, because revoking it in one OS job would break the
 * others. A setup that rejects or times out fails the journey before
 * verification, `init` or any lifecycle command, and still removes the
 * temporary root. If that callback eventually settles, the root is removed
 * again so late writes cannot survive cleanup. Dedicated setups must stop and
 * revoke their own operations on failure/timeout and cannot depend on local
 * directory deletion to do that. A cleanup failure is appended to the
 * journey's primary error rather than replacing it.
 *
 * A logout whose exit status or envelope fails is a command failure composed
 * with any primary error, so neither is hidden. A logout that reports
 * `revoked: false` cleared local material but could not revoke the hosted
 * family: `src/auth/service.ts` returns exit 0 with that field and
 * `src/auth/views.ts` calls it a server-side failure, so the CLI itself does
 * not treat it as a command failure. The smoke mirrors that contract with an
 * explicit warning naming the CLI's own `revocationReason` (and a line in a
 * failed run), never claiming revocation happened when it did not.
 */
export async function runStagingJourney({
  apiUrl,
  setup,
  command = 'ocbox',
  environment = process.env,
  temporaryDirectory = tmpdir(),
  setupTimeoutMilliseconds = defaultSetupTimeoutMilliseconds,
  cleanupDirectory = rm,
}) {
  if (typeof setup !== 'function') fail('the staging journey needs a setup callback')
  const root = await mkdtemp(join(temporaryDirectory, 'ocbox-staging-smoke-'))
  let failure
  let journeyResult
  try {
    const isolated = isolatedEnvironment(root, apiUrl, environment)
    await Promise.all(
      isolated.directories.map((directory) => mkdir(directory, { recursive: true })),
    )

    // A stable workspace name lets `init` reuse the same hosted project on the
    // next release instead of creating one per run.
    const cwd = join(root, 'ocb-staging-smoke')
    await mkdir(cwd, { recursive: true })

    const setupPromise = Promise.resolve().then(() => setup({ root, cwd, ...isolated }))
    const setupOutcome = await runSetup(
      setupPromise,
      setupTimeoutMilliseconds,
      cleanupDirectory,
      root,
    )
    // Only an explicit dedicated-login marker authorizes the logout leg.
    const dedicatedLogin = setupOutcome?.dedicatedLogin === true

    let result
    let logoutView
    try {
      await verifyInstalledAuth({
        command,
        env: isolated.env,
        cwd,
        expectedIssuer: apiUrl,
      })
      await runCli({
        command,
        args: ['init', '--json'],
        env: isolated.env,
        cwd,
      })
      result = await runSmoke({
        command,
        env: isolated.env,
        cwd,
        marker: `ocb-smoke-${smokeRunId(environment)}`,
      })
    } catch (error) {
      failure = error
    }
    const warnings = []
    if (dedicatedLogin) {
      try {
        logoutView = await runAuthLogout({ command, env: isolated.env, cwd })
      } catch (error) {
        if (failure === undefined) {
          failure = error
        } else {
          const message = error instanceof Error ? error.message : String(error)
          failure.message = `${failure.message}; logout also failed: ${message}`
        }
      }
      if (logoutView?.revoked === false) {
        const warning =
          'ocbox auth logout cleared the local credential but did not confirm hosted ' +
          `revocation (Reason ${logoutView.revocationReason}); the issued OAuth family ` +
          'may remain active until expiry'
        if (failure === undefined) {
          warnings.push(warning)
        } else {
          failure.message = `${failure.message}; ${warning}`
        }
      }
    }
    if (failure !== undefined) throw failure
    journeyResult = { ...result, logout: logoutView ?? null, warnings }
  } catch (error) {
    // Cleanup runs after any setup or command failure without hiding its cause.
    failure ??= error
  }
  try {
    await cleanupDirectory(root, { recursive: true, force: true })
  } catch (error) {
    if (failure === undefined) throw error
    const message = error instanceof Error ? error.message : String(error)
    failure.message = `${failure.message}; cleanup also failed: ${message}`
  }
  if (failure !== undefined) throw failure
  return journeyResult
}

const setupTimedOut = Symbol('setup timed out')

/** Awaits the setup callback, turning a rejection or a timeout into one failure. */
async function runSetup(setupPromise, timeoutMilliseconds, cleanupDirectory, root) {
  let timer
  let outcome
  try {
    outcome = await Promise.race([
      setupPromise,
      new Promise((resolvePromise) => {
        timer = setTimeout(() => resolvePromise(setupTimedOut), timeoutMilliseconds)
      }),
    ])
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    fail(`the staging setup failed: ${message}`)
  } finally {
    clearTimeout(timer)
  }
  if (outcome === setupTimedOut) {
    // Never wait for a callback that continues after the journey timeout, but
    // clean the root again when that callback eventually settles and may have
    // written credentials after the first cleanup. Revocation is the dedicated
    // setup's own failure/timeout responsibility; local deletion does not
    // cancel remote OAuth work or claim that work has stopped.
    void setupPromise
      .then(
        () => cleanupDirectory(root, { recursive: true, force: true }),
        () => cleanupDirectory(root, { recursive: true, force: true }),
      )
      .catch(() => undefined)
    fail(`the staging setup timed out after ${timeoutMilliseconds}ms`)
  }
  return outcome
}

async function liveSmoke({ packageRoot }) {
  const apiUrl = requiredSecret(process.env, 'OCB_STAGING_API_URL')
  const token = requiredSecret(process.env, 'OCB_STAGING_CLI_TOKEN')
  const missing = []
  if (apiUrl === null) missing.push('OCB_STAGING_API_URL')
  if (token === null) missing.push('OCB_STAGING_CLI_TOKEN')
  if (missing.length > 0) {
    fail(`Missing required repository secret(s): ${missing.join(', ')}`)
  }

  // This path still seeds the shared OCB_STAGING_CLI_TOKEN, which all three OS
  // smoke jobs use; installCredential reports no dedicated login, so the
  // journey never logs it out. The dedicated-login handoff replaces this
  // seeding and will report `dedicatedLogin: true`. Until then the verification
  // proves the seeded token is still accepted before `init` touches a project.
  const result = await runStagingJourney({
    apiUrl,
    setup: ({ env, home, state }) =>
      installCredential({ apiUrl, token, env, home, state, packageRoot }),
  })
  console.log(
    result.logout === null
      ? 'staging smoke: auth verified, init, sizes, start, exec, ls, destroy passed'
      : result.logout.revoked === true
        ? 'staging smoke: auth verified, init, sizes, start, exec, ls, destroy, logout (credential revoked) passed'
        : 'staging smoke: auth verified, init, sizes, start, exec, ls, destroy, logout (local material cleared) passed',
  )
  for (const warning of result.warnings) console.warn(`staging smoke: warning: ${warning}`)
  return result
}

/** Captures a directory's identity while it exists, not its OS-specific spelling. */
async function directoryIdentity(path) {
  const canonical = await realpath(path)
  const metadata = await stat(canonical)
  return `${metadata.dev}:${metadata.ino}`
}

const fakeCliSource = `import { appendFileSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const command = argv[0] ?? ''
const jsonl = argv.includes('--jsonl')
const logPath = process.env.OCBOX_FAKE_LOG
const stagingNames = Object.keys(process.env).filter((name) => /^OCB_STAGING_/i.test(name))
let setupProof = null
if (process.env.OCBOX_STATE_DIR) {
  try {
    setupProof = readFileSync(join(process.env.OCBOX_STATE_DIR, 'setup-proof.json'), 'utf8')
  } catch {
    setupProof = null
  }
}
let cwdIdentity = null
try {
  const metadata = statSync(realpathSync(process.cwd()))
  cwdIdentity = metadata.dev + ':' + metadata.ino
} catch {
  cwdIdentity = process.cwd()
}
let cwdReal = null
try {
  cwdReal = realpathSync(process.cwd())
} catch {
  cwdReal = process.cwd()
}
if (logPath) appendFileSync(
  logPath,
  JSON.stringify({
    command,
    args: argv.slice(1),
    cwd: process.cwd(),
    cwdIdentity,
    cwdReal,
    home: process.env.HOME,
    state: process.env.OCBOX_STATE_DIR,
    apiUrl: process.env.OCBOX_API_URL,
    stagingNames,
    setupProof,
  }) + '\\n',
)

function envelope(name, data) {
  return { schemaVersion: 1, kind: 'result', name, timestamp: new Date().toISOString(), data }
}
// The CLI prints one pretty-printed envelope for --json and one compact
// envelope per line for --jsonl.
function write(value) {
  process.stdout.write((jsonl ? JSON.stringify(value) : JSON.stringify(value, null, 2)) + '\\n')
}
// A command failure is one error envelope on stderr.
function failCommand(code, message) {
  process.stderr.write(
    JSON.stringify(
      {
        schemaVersion: 1,
        kind: 'error',
        name: 'error',
        timestamp: new Date().toISOString(),
        data: { code, message, requestId: 'req-smoke' },
      },
      null,
      2,
    ) + '\\n',
  )
  process.exit(1)
}
// A failed remote run ends with a completed event that carries its exit code.
function failRun(exitCode) {
  const timestamp = new Date().toISOString()
  write({
    schemaVersion: 1,
    kind: 'event',
    outcome: 'remote_result',
    event: 'completed',
    executionId: 'exec-smoke',
    sequence: 1,
    timestamp,
    result: { exitCode, signal: null, startedAt: timestamp, completedAt: timestamp },
  })
  process.exit(exitCode)
}
function option(name) {
  const index = argv.indexOf(name)
  return index === -1 ? undefined : argv[index + 1]
}

if (command === 'auth') {
  const topic = argv[1] ?? ''
  if (topic === 'status') {
    // \`auth status --verify --json\` prints one auth.status result whose data
    // is the published AuthStatusView. The fake answers the shape the installed
    // CLI prints for the seeded staging credential (expiresAt null), so the
    // smoke's own checks run against a realistic envelope, and can answer any
    // of the states the real command prints when the session is not usable.
    if (!argv.includes('--verify')) failCommand('INVALID_SPEC', 'fake auth status needs --verify')
    // A token the API refuses prints the CLI's error envelope on stderr and
    // exits 1, exactly like the real --verify facing a 401.
    if (process.env.OCBOX_FAKE_AUTH_STATE === 'refused') {
      failCommand('AUTH_REQUIRED', 'fake session refused')
    }
    const data = {
      accessTokenExpiresAt: '[REDACTED]',
      expired: false,
      expiresAt: null,
      issuer: process.env.OCBOX_FAKE_AUTH_ISSUER ?? process.env.OCBOX_API_URL ?? '',
      loggedIn: true,
      // The scopes installCredential seeds (DEFAULT_SCOPES), which is what the
      // real status prints for this credential.
      scopes: ['source:read', 'product:read', 'product:edit', 'product:run', 'offline_access'],
      ...(process.env.OCBOX_FAKE_AUTH_STATE === 'logged-out'
        ? { loggedIn: false, issuer: null, scopes: [] }
        : process.env.OCBOX_FAKE_AUTH_STATE === 'expired'
          ? { loggedIn: false, expired: true }
          : process.env.OCBOX_FAKE_AUTH_STATE === 'no-scopes'
            ? { scopes: [] }
            : {}),
    }
    write(envelope('auth.status', data))
    if (data.loggedIn !== true) process.exit(1)
  } else if (topic === 'logout') {
    // The CLI's failure envelope can carry either a command-style error or a
    // truthful logged-out result with revoked: false (src/auth/service.ts).
    if (process.env.OCBOX_FAKE_FAIL_LOGOUT === '1') {
      failCommand('AUTH_CLEANUP_FAILED', 'fake logout failed')
    }
    write(
      envelope('auth.logged_out', {
        loggedOut: true,
        revocationAttempted: true,
        revoked: process.env.OCBOX_FAKE_LOGOUT_UNREVOKED !== '1',
        revocationReason:
          process.env.OCBOX_FAKE_LOGOUT_UNREVOKED === '1' ? 'remote_failed' : 'revoked',
      }),
    )
  } else {
    failCommand('INVALID_SPEC', 'fake auth needs the status or logout topic')
  }
} else if (command === 'sizes') {
  write(
    envelope('sizes.listed', {
      sizes: [
        { id: 'size-large', cpuMillicores: 4000, memoryBytes: 8589934592, diskBytes: 107374182400 },
        { id: 'size-small', cpuMillicores: 1000, memoryBytes: 2147483648, diskBytes: 10737418240 },
        { id: 'size-medium', cpuMillicores: 2000, memoryBytes: 4294967296, diskBytes: 53687091200 },
      ],
    }),
  )
} else if (command === 'init') {
  if (process.env.OCBOX_FAKE_FAIL_INIT === '1') {
    failCommand('UPGRADE_REQUIRED', 'fake init failed')
  }
  write(
    envelope('project.initialized', {
      status: 'created',
      provider: 'ocbox',
      projectId: 'project-smoke',
      projectName: 'smoke',
      projectCreated: true,
    }),
  )
} else if (command === 'start') {
  if (option('--size') === undefined) failCommand('INVALID_SPEC', 'fake start needs a size')
  if (process.env.OCBOX_FAKE_FAIL_START === '1') {
    failCommand('CAPACITY_UNAVAILABLE', 'fake start failed')
  }
  write(
    envelope('session.started', {
      selected: true,
      session: { id: 'session-smoke', state: 'active', projectId: 'project-smoke' },
      sandbox: null,
      operation: null,
      capabilities: {},
    }),
  )
} else if (command === 'exec') {
  const separator = argv.indexOf('--')
  const marker =
    separator === -1 || argv[separator + 1] !== 'echo' ? undefined : argv[separator + 2]
  if (typeof marker !== 'string') failCommand('INVALID_SPEC', 'fake exec needs an echo marker')
  const timestamp = new Date().toISOString()
  write({
    schemaVersion: 1,
    kind: 'event',
    outcome: null,
    event: 'started',
    executionId: 'exec-smoke',
    sequence: 0,
    timestamp,
    type: 'started',
  })
  if (process.env.OCBOX_FAKE_FAIL_RUN === '1') failRun(7)
  write({
    schemaVersion: 1,
    kind: 'event',
    outcome: null,
    event: 'stdout',
    executionId: 'exec-smoke',
    sequence: 1,
    timestamp,
    encoding: 'base64',
    data: Buffer.from(marker + '\\n').toString('base64'),
  })
  write({
    schemaVersion: 1,
    kind: 'event',
    outcome: 'remote_result',
    event: 'completed',
    executionId: 'exec-smoke',
    sequence: 2,
    timestamp,
    result: { exitCode: 0, signal: null, startedAt: timestamp, completedAt: timestamp },
  })
} else if (command === 'ls') {
  // ocbox ls --json prints sessions.listed, whose data is an array of views.
  const views =
    process.env.OCBOX_FAKE_LS_DROP_SESSION === '1'
      ? []
      : [
          {
            selected: true,
            session: { id: 'session-smoke', state: 'active', projectId: 'project-smoke' },
            sandbox: null,
            operation: null,
            capabilities: {},
          },
        ]
  write(envelope('sessions.listed', views))
} else if (command === 'destroy') {
  write(
    envelope('session.destroyed', {
      selected: true,
      session: { id: 'session-smoke', state: 'destroyed', projectId: 'project-smoke' },
      destroyOutcome: 'hosted',
    }),
  )
} else {
  process.stderr.write('Error: unknown command ' + command + '\\n')
  process.exit(2)
}
`

async function createFakeCli(root) {
  const directory = join(root, 'fake-cli')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'fake-ocbox.mjs'), fakeCliSource, 'utf8')
  if (process.platform === 'win32') {
    // The npm-installed ocbox.cmd finds its own files through %~dp0 too, so
    // runCli must not quote the bare command name (see windowsCommandLine).
    await writeFile(
      join(directory, 'ocbox.cmd'),
      '@echo off\r\nnode "%~dp0fake-ocbox.mjs" %*\r\n',
      'utf8',
    )
  } else {
    const launcher = join(directory, 'ocbox')
    await writeFile(
      launcher,
      '#!/bin/sh\nexec node "$(dirname "$0")/fake-ocbox.mjs" "$@"\n',
      'utf8',
    )
    await chmod(launcher, 0o755)
  }
  return { directory, log: join(root, 'fake-cli.log') }
}

async function readLog(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return []
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line))
}

/** The command names the fake CLI was asked to run, in order. */
async function loggedCommands(path) {
  return (await readLog(path)).map((entry) => entry.command)
}

/** Proves the flow and the finally-destroy with a fake CLI; needs no secrets. */
export async function selfTest() {
  const root = await mkdtemp(join(tmpdir(), 'ocbox-staging-smoke-self-'))
  try {
    const fake = await createFakeCli(root)
    const cwd = join(root, 'workspace')
    await mkdir(cwd, { recursive: true })
    const env = {
      ...process.env,
      PATH: `${fake.directory}${delimiter}${process.env.PATH ?? ''}`,
      OCBOX_FAKE_LOG: fake.log,
      NO_COLOR: '1',
    }
    delete env.OCB_STAGING_API_URL
    delete env.OCB_STAGING_CLI_TOKEN
    delete env.OCBOX_FAKE_FAIL_START
    delete env.OCBOX_FAKE_FAIL_RUN
    delete env.OCBOX_FAKE_FAIL_INIT
    delete env.OCBOX_FAKE_FAIL_LOGOUT
    delete env.OCBOX_FAKE_LOGOUT_UNREVOKED
    delete env.OCBOX_FAKE_AUTH_STATE
    delete env.OCBOX_FAKE_AUTH_ISSUER
    delete env.OCBOX_FAKE_LS_DROP_SESSION

    // 1. The lifecycle alone: runSmoke still runs exactly sizes, start, exec,
    // ls and destroy, and never runs auth status, init or logout itself.
    await smokeSelfTest(env, cwd, fake)

    // 2. The whole installed-CLI journey, through the same function the live
    // run calls: setup, verification, init, lifecycle and dedicated logout.
    await journeySelfTest(root, fake)
    console.log('staging smoke self-test: passed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/**
 * Proves the lifecycle flow and the finally-destroy with a fake CLI: the
 * passing sequence sizes, start, exec, ls, destroy; that `ls` asks for JSON;
 * that a failed exec, start or ls never skips the destroy; and that a missing
 * Session fails the smoke while the destroy still runs. Needs no secrets.
 */
async function smokeSelfTest(env, cwd, fake) {
  const passed = await runSmoke({
    command: 'ocbox',
    env,
    cwd,
    marker: 'ocb-smoke-selftest',
  })
  const passedLog = await readLog(fake.log)
  assert.deepEqual(
    passedLog.map((entry) => entry.command),
    ['sizes', 'start', 'exec', 'ls', 'destroy'],
    'the smoke must run sizes, start, exec, ls and destroy in order',
  )
  const listed = passedLog.find((entry) => entry.command === 'ls')
  assert.ok(listed?.args.includes('--json'), 'the smoke must list Sessions as JSON')
  const start = passedLog.find((entry) => entry.command === 'start')
  assert.ok(
    start?.args.includes('size-small'),
    'the smoke must pass the smallest size the list returned',
  )
  assert.equal(passed.sessionId, 'session-smoke')

  await writeFile(fake.log, '', 'utf8')
  const failingEnv = { ...env, OCBOX_FAKE_FAIL_RUN: '1' }
  await assert.rejects(
    () =>
      runSmoke({
        command: 'ocbox',
        env: failingEnv,
        cwd,
        marker: 'ocb-smoke-selftest-fail',
      }),
    (error) => {
      assert.match(
        error.message,
        /ocbox exec failed with exit code 7: remote command exited with code 7/,
      )
      return true
    },
  )
  const failedLog = await readLog(fake.log)
  assert.deepEqual(
    failedLog.map((entry) => entry.command),
    ['sizes', 'start', 'exec', 'destroy'],
    'destroy must still run after a failed exec step, and no ls may follow',
  )
  assert.equal(failedLog.at(-1)?.command, 'destroy')

  await writeFile(fake.log, '', 'utf8')
  const startFailingEnv = { ...env, OCBOX_FAKE_FAIL_START: '1' }
  await assert.rejects(
    () =>
      runSmoke({
        command: 'ocbox',
        env: startFailingEnv,
        cwd,
        marker: 'ocb-smoke-selftest-start-fail',
      }),
    (error) => {
      assert.match(
        error.message,
        /ocbox start failed with exit code 1: CAPACITY_UNAVAILABLE: fake start failed/,
      )
      return true
    },
  )
  const startFailedLog = await readLog(fake.log)
  assert.deepEqual(
    startFailedLog.map((entry) => entry.command),
    ['sizes', 'start', 'destroy'],
    'destroy must still run after a failed start step, and no ls may follow',
  )

  await writeFile(fake.log, '', 'utf8')
  await assert.rejects(
    () =>
      runSmoke({
        command: 'ocbox',
        env: { ...env, OCBOX_FAKE_LS_DROP_SESSION: '1' },
        cwd,
        marker: 'ocb-smoke-selftest-ls-fail',
      }),
    /ocbox ls did not list the Session the smoke started/,
  )
  assert.deepEqual(
    await loggedCommands(fake.log),
    ['sizes', 'start', 'exec', 'ls', 'destroy'],
    'destroy must still run after ls does not list the started Session',
  )
}

/** A hostile sentinel that must never reach an installed CLI child. */
const hostileStagingSentinel = 'hostile-staging-sentinel-must-not-leak'

/** A non-secret environment value the setup and the CLI both keep. */
const setupMarkerVariable = { name: 'SMOKE_SETUP_MARKER', value: 'setup-and-cli-keep-this' }

/** The hosted API origin the self-test journeys expect in `auth.status`. */
const stagingIssuer = 'https://api.staging.example.test'

/**
 * Proves the journey seam with a fake CLI: setup runs once, after the
 * isolated directories and workspace exist and before the verification and
 * `init`; every CLI command shares the setup's paths and environment;
 * `OCB_STAGING_*` names do not reach any child while the source environment
 * keeps them for a setup callback; a failed or timed-out setup runs no
 * lifecycle command and still removes the temporary root; and a session the
 * CLI cannot prove stops the journey before it touches a project.
 */
async function journeySelfTest(root, fake) {
  const temporaryDirectory = join(root, 'journeys')
  await mkdir(temporaryDirectory, { recursive: true })
  const proofPath = join(root, 'journey-setup-proof.json')
  const journeyEnv = {
    ...process.env,
    PATH: `${fake.directory}${delimiter}${process.env.PATH ?? ''}`,
    OCBOX_FAKE_LOG: fake.log,
    NO_COLOR: '1',
    OCB_STAGING_API_URL: hostileStagingSentinel,
    OCB_STAGING_CLI_TOKEN: hostileStagingSentinel,
    OCB_STAGING_SOMETHING_NEW: hostileStagingSentinel,
    ocb_staging_lowercase: hostileStagingSentinel,
    [setupMarkerVariable.name]: setupMarkerVariable.value,
  }
  // The journey's own cases set these per run; a stray value in the parent
  // shell must not change what each case exercises.
  for (const name of [
    'OCBOX_FAKE_FAIL_START',
    'OCBOX_FAKE_FAIL_RUN',
    'OCBOX_FAKE_FAIL_INIT',
    'OCBOX_FAKE_FAIL_LOGOUT',
    'OCBOX_FAKE_LOGOUT_UNREVOKED',
    'OCBOX_FAKE_AUTH_STATE',
    'OCBOX_FAKE_AUTH_ISSUER',
    'OCBOX_FAKE_LS_DROP_SESSION',
  ]) {
    delete journeyEnv[name]
  }
  const journeyRoots = async () => (await readdir(temporaryDirectory)).sort()

  // A fake setup records what it received in a file outside the root, and
  // appends its own line to the fake CLI's log so one sequence proves ordering.
  // It reports a dedicated per-run login, the case that also logs out.
  const recordingSetup = async (context) => {
    await writeFile(
      proofPath,
      JSON.stringify({
        cwd: context.cwd,
        cwdIdentity: await directoryIdentity(context.cwd),
        cwdReal: await realpath(context.cwd),
        root: context.root,
        home: context.env.HOME,
        state: context.env.OCBOX_STATE_DIR,
        marker: context.env[setupMarkerVariable.name],
        stagingNames: Object.keys(context.env).filter((name) => /^OCB_STAGING_/i.test(name)),
      }),
      'utf8',
    )
    await writeFile(
      join(context.state, 'setup-proof.json'),
      JSON.stringify({ cwd: context.cwd, home: context.home, root: context.root }),
      'utf8',
    )
    await appendFile(fake.log, `${JSON.stringify({ command: 'setup' })}\n`, 'utf8')
    return { dedicatedLogin: true }
  }

  // Ordering and shared state/env through a whole successful journey.
  await writeFile(fake.log, '', 'utf8')
  const journey = await runStagingJourney({
    apiUrl: stagingIssuer,
    environment: journeyEnv,
    temporaryDirectory,
    setup: recordingSetup,
  })
  assert.equal(journey.sessionId, 'session-smoke')
  const journeyLog = await readLog(fake.log)
  assert.deepEqual(
    journeyLog.map((entry) => entry.command),
    ['setup', 'auth', 'init', 'sizes', 'start', 'exec', 'ls', 'destroy', 'auth'],
    'the journey must verify auth, init, run the lifecycle and log out, in order',
  )
  assert.deepEqual(
    journeyLog[1]?.args,
    ['status', '--verify', '--json'],
    'the auth check must ask the installed CLI to verify the session as JSON',
  )
  assert.deepEqual(journeyLog.at(-1)?.args, ['logout', '--json'])
  assert.equal(journey.logout.revoked, true)
  assert.deepEqual(journey.warnings, [])

  // The setup ran against the same root the children did, with the same paths.
  assert.deepEqual(await journeyRoots(), [], 'the journey must remove its temporary root')
  const recorded = journeyLog.findLast((entry) => entry.command === 'init')
  assert.equal(typeof recorded?.setupProof, 'string', 'setup must run before init')
  const proof = JSON.parse(recorded.setupProof)
  const setupContext = JSON.parse(await readFile(proofPath, 'utf8'))
  assert.equal(proof.cwd, setupContext.cwd, 'the setup and init must share the workspace')
  assert.equal(proof.home, setupContext.home, 'the setup and init must share the home dir')
  assert.equal(recorded.state, setupContext.state, 'the setup and init must share the state dir')
  assert.equal(proof.root, setupContext.root)

  // The setup receives the scrubbed environment, so it sees the variable it
  // needs but no staging value; the source environment keeps the staging
  // values for a setup callback that reads them directly.
  assert.deepEqual(
    setupContext.stagingNames,
    [],
    'no OCB_STAGING_* name may reach the setup context',
  )
  assert.equal(setupContext.marker, setupMarkerVariable.value)
  assert.equal(journeyEnv.OCB_STAGING_API_URL, hostileStagingSentinel)
  assert.equal(journeyEnv.OCB_STAGING_CLI_TOKEN, hostileStagingSentinel)

  // Every child saw the same scrubbed environment and inherited no staging name.
  // Capture the workspace's filesystem identity before the journey removes it:
  // a POSIX symlink may produce different path strings, and Windows may spell
  // one directory using its long name or its 8.3 alias (RUNNER~1/runneradmin).
  const childEntries = journeyLog.filter((entry) => entry.command !== 'setup')
  assert.equal(childEntries.length, 8, 'every CLI command must log its environment')
  for (const entry of childEntries) {
    assert.equal(entry.state, recorded.state, 'every command must use the setup state dir')
    assert.equal(entry.home, recorded.home, 'every command must use the setup home dir')
    assert.equal(
      entry.cwdIdentity,
      setupContext.cwdIdentity,
      'every command must use the same workspace',
    )
    assert.equal(entry.apiUrl, 'https://api.staging.example.test')
    assert.deepEqual(
      entry.stagingNames,
      [],
      'no OCB_STAGING_* name may reach an installed CLI child',
    )
    assert.ok(!JSON.stringify(entry).includes(hostileStagingSentinel))
  }
  assert.ok(
    recorded.state.endsWith(join(proof.root, 'state')),
    'the CLI state dir must sit under the journey root',
  )

  // A session the CLI cannot prove stops the journey before `init`: no project
  // is created or validated and no lifecycle command runs. The dedicated login
  // is already in the credential store, so it is still revoked.
  for (const [state, expected] of [
    ['logged-out', /did not prove a signed-in session/],
    ['expired', /reported an expired credential/],
    ['no-scopes', /did not report the session scopes/],
  ]) {
    await writeFile(fake.log, '', 'utf8')
    await assert.rejects(
      () =>
        runStagingJourney({
          apiUrl: stagingIssuer,
          environment: { ...journeyEnv, OCBOX_FAKE_AUTH_STATE: state },
          temporaryDirectory,
          setup: recordingSetup,
        }),
      expected,
    )
    assert.deepEqual(
      await loggedCommands(fake.log),
      ['setup', 'auth', 'auth'],
      `a ${state} session must stop the journey before init but still log out`,
    )
  }

  // A verified session bound to a different hosted API is not the session this
  // run may use, even though the CLI itself is happy.
  await writeFile(fake.log, '', 'utf8')
  await assert.rejects(
    () =>
      runStagingJourney({
        apiUrl: stagingIssuer,
        environment: { ...journeyEnv, OCBOX_FAKE_AUTH_ISSUER: 'https://other.example.test' },
        temporaryDirectory,
        setup: recordingSetup,
      }),
    /not bound to the configured hosted API/,
  )
  assert.deepEqual(
    await loggedCommands(fake.log),
    ['setup', 'auth', 'auth'],
    'a session for another hosted API must stop the journey before init but still log out',
  )

  // A refused token is the CLI's own error envelope, not a status result: the
  // check reports that line and never reaches init either.
  await writeFile(fake.log, '', 'utf8')
  await assert.rejects(
    () =>
      runStagingJourney({
        apiUrl: stagingIssuer,
        environment: { ...journeyEnv, OCBOX_FAKE_AUTH_STATE: 'refused' },
        temporaryDirectory,
        setup: recordingSetup,
      }),
    /AUTH_REQUIRED: fake session refused/,
  )
  assert.deepEqual(
    await loggedCommands(fake.log),
    ['setup', 'auth', 'auth'],
    'a refused session must stop the journey before init but still log out',
  )

  // A failed exec still destroys and then logs out; the primary error survives.
  await writeFile(fake.log, '', 'utf8')
  await assert.rejects(
    () =>
      runStagingJourney({
        apiUrl: stagingIssuer,
        environment: { ...journeyEnv, OCBOX_FAKE_FAIL_RUN: '1' },
        temporaryDirectory,
        setup: recordingSetup,
      }),
    (error) => {
      assert.match(error.message, /ocbox exec failed with exit code 7/)
      assert.doesNotMatch(error.message, /logout/)
      return true
    },
  )
  assert.deepEqual(
    await loggedCommands(fake.log),
    ['setup', 'auth', 'init', 'sizes', 'start', 'exec', 'destroy', 'auth'],
    'a failed exec must still destroy and then log out',
  )

  // A failed start destroys and logs out too.
  await writeFile(fake.log, '', 'utf8')
  await assert.rejects(
    () =>
      runStagingJourney({
        apiUrl: stagingIssuer,
        environment: { ...journeyEnv, OCBOX_FAKE_FAIL_START: '1' },
        temporaryDirectory,
        setup: recordingSetup,
      }),
    /ocbox start failed with exit code 1/,
  )
  assert.deepEqual(
    await loggedCommands(fake.log),
    ['setup', 'auth', 'init', 'sizes', 'start', 'destroy', 'auth'],
    'a failed start must still destroy and then log out',
  )

  // A failed init never runs the lifecycle, but the dedicated login is already
  // in the credential store, so the issued family is still revoked.
  await writeFile(fake.log, '', 'utf8')
  await assert.rejects(
    () =>
      runStagingJourney({
        apiUrl: stagingIssuer,
        environment: { ...journeyEnv, OCBOX_FAKE_FAIL_INIT: '1' },
        temporaryDirectory,
        setup: recordingSetup,
      }),
    /ocbox init failed with exit code 1: UPGRADE_REQUIRED: fake init failed/,
  )
  assert.deepEqual(
    await loggedCommands(fake.log),
    ['setup', 'auth', 'init', 'auth'],
    'a failed init must not reach the lifecycle, and must still log out',
  )

  // A logout that cannot clear local material is a failure; when the lifecycle
  // also failed, both errors are kept.
  await writeFile(fake.log, '', 'utf8')
  await assert.rejects(
    () =>
      runStagingJourney({
        apiUrl: stagingIssuer,
        environment: { ...journeyEnv, OCBOX_FAKE_FAIL_LOGOUT: '1' },
        temporaryDirectory,
        setup: recordingSetup,
      }),
    /ocbox auth logout failed with exit code 1: AUTH_CLEANUP_FAILED: fake logout failed/,
  )
  assert.deepEqual(
    await loggedCommands(fake.log),
    ['setup', 'auth', 'init', 'sizes', 'start', 'exec', 'ls', 'destroy', 'auth'],
    'the lifecycle still finishes when logout fails',
  )

  await writeFile(fake.log, '', 'utf8')
  await assert.rejects(
    () =>
      runStagingJourney({
        apiUrl: stagingIssuer,
        environment: { ...journeyEnv, OCBOX_FAKE_FAIL_RUN: '1', OCBOX_FAKE_FAIL_LOGOUT: '1' },
        temporaryDirectory,
        setup: recordingSetup,
      }),
    /^Error: ocbox exec failed with exit code 7: remote command exited with code 7; logout also failed: ocbox auth logout failed with exit code 1: AUTH_CLEANUP_FAILED: fake logout failed$/,
  )

  // A logout the CLI truthfully did not confirm as revoked is not hidden: it
  // is a warning on the passing path and part of the error on the failing one,
  // naming the CLI's own reason.
  await writeFile(fake.log, '', 'utf8')
  const unrevoked = await runStagingJourney({
    apiUrl: stagingIssuer,
    environment: { ...journeyEnv, OCBOX_FAKE_LOGOUT_UNREVOKED: '1' },
    temporaryDirectory,
    setup: recordingSetup,
  })
  assert.equal(unrevoked.logout.revoked, false)
  assert.equal(unrevoked.logout.revocationReason, 'remote_failed')
  assert.equal(unrevoked.warnings.length, 1)
  assert.match(unrevoked.warnings[0], /did not confirm hosted revocation \(Reason remote_failed\)/)

  await writeFile(fake.log, '', 'utf8')
  await assert.rejects(
    () =>
      runStagingJourney({
        apiUrl: stagingIssuer,
        environment: { ...journeyEnv, OCBOX_FAKE_FAIL_RUN: '1', OCBOX_FAKE_LOGOUT_UNREVOKED: '1' },
        temporaryDirectory,
        setup: recordingSetup,
      }),
    /remote command exited with code 7; ocbox auth logout cleared the local credential but did not confirm hosted revocation \(Reason remote_failed\)/,
  )

  // The legacy static credential seed is not a dedicated login, so the same
  // journey never sends it to logout — including on a failure.
  await writeFile(fake.log, '', 'utf8')
  const staticJourney = await runStagingJourney({
    apiUrl: stagingIssuer,
    environment: journeyEnv,
    temporaryDirectory,
    setup: async () => ({ dedicatedLogin: false }),
  })
  assert.equal(staticJourney.logout, null)
  assert.deepEqual(
    await loggedCommands(fake.log),
    ['auth', 'init', 'sizes', 'start', 'exec', 'ls', 'destroy'],
    'a static credential must never be logged out',
  )

  await writeFile(fake.log, '', 'utf8')
  await assert.rejects(
    () =>
      runStagingJourney({
        apiUrl: stagingIssuer,
        environment: { ...journeyEnv, OCBOX_FAKE_FAIL_START: '1' },
        temporaryDirectory,
        setup: async () => ({ dedicatedLogin: false }),
      }),
    /ocbox start failed with exit code 1/,
  )
  assert.deepEqual(
    await loggedCommands(fake.log),
    ['auth', 'init', 'sizes', 'start', 'destroy'],
    'a static credential must never be logged out after a failure either',
  )

  // A setup failure runs no lifecycle command and still removes the root.
  await writeFile(fake.log, '', 'utf8')
  await assert.rejects(
    () =>
      runStagingJourney({
        apiUrl: stagingIssuer,
        environment: journeyEnv,
        temporaryDirectory,
        setup: async () => {
          throw new Error('fake login rejected')
        },
      }),
    /the staging setup failed: fake login rejected/,
  )
  assert.deepEqual(await readLog(fake.log), [], 'a failed setup must run no CLI command')
  assert.deepEqual(await journeyRoots(), [], 'a failed setup must still remove the root')

  // A setup timeout runs no lifecycle command and still removes the root.
  await writeFile(fake.log, '', 'utf8')
  await assert.rejects(
    () =>
      runStagingJourney({
        apiUrl: 'https://api.staging.example.test',
        environment: journeyEnv,
        temporaryDirectory,
        setupTimeoutMilliseconds: 25,
        setup: () => new Promise(() => {}),
      }),
    /the staging setup timed out after 25ms/,
  )
  assert.deepEqual(await readLog(fake.log), [], 'a timed-out setup must run no CLI command')
  assert.deepEqual(await journeyRoots(), [], 'a timed-out setup must still remove the root')
}

function parseArguments(argv) {
  let selfTestMode = false
  let packageRoot = repoRoot
  for (const argument of argv) {
    if (argument === '--self-test') {
      selfTestMode = true
    } else if (argument.startsWith('--package-root=')) {
      packageRoot = resolve(argument.slice('--package-root='.length))
    } else {
      fail(
        `unknown argument ${JSON.stringify(argument)}. ` +
          'Usage: node scripts/staging-smoke.mjs [--self-test] [--package-root=<dir>]',
      )
    }
  }
  return { selfTestMode, packageRoot }
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (invokedDirectly) {
  try {
    const options = parseArguments(process.argv.slice(2))
    if (options.selfTestMode) {
      await selfTest()
    } else {
      await liveSmoke({ packageRoot: options.packageRoot })
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`staging smoke failed: ${message}`)
    process.exitCode = 1
  }
}
