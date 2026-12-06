import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, posix, relative, sep, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { newRequestId } from '../auth/errors.js'
import { OcboxError } from '../errors/index.js'
import { powershellQuote, shellQuote } from '../platform/shell-quote.js'
import { redactForOutput } from '../security/redaction.js'

const execFileAsync = promisify(execFile)
const PACKAGE_NAME = 'opencloudbox'
const INSTALL_TIMEOUT_MILLISECONDS = 5 * 60_000
const VERIFY_TIMEOUT_MILLISECONDS = 30_000
const NPM_PREFIX_TIMEOUT_MILLISECONDS = 30_000

export interface InstalledLayout {
  /** The `opencloudbox` package directory that holds `dist/`. */
  readonly packageRoot: string
  /** The global npm prefix that owns `packageRoot`. */
  readonly prefix: string
}

export type NotInstalledReason = 'not-global' | 'project-local'

/**
 * `ocbox update` only replaces the global install the install script or
 * `npm i -g` made. A source checkout, a pnpm store, a missing package and a
 * project's own `node_modules` copy all keep themselves; the command adds the
 * way out, since the message is the error's stable summary.
 */
const REINSTALL_GUIDANCE =
  'ocbox update can only replace a global ocbox install (the install script or npm -g); this ' +
  'copy is not one. Reinstall it with the install script from the ocbox-cli repository (see ' +
  'the Install section of its README).'

/** A project's dependency is not this command's to replace. */
const PROJECT_COPY_GUIDANCE =
  "ocbox update never replaces a project-local copy in node_modules; update that project's " +
  'dependency with npm instead.'

/** Raised when the running copy is not the global npm install the update can replace. */
export class NotInstalledError extends OcboxError {
  readonly reason: NotInstalledReason
  /** The release this update would have installed, for the project's dependency step. */
  readonly latestVersion: string | undefined
  /** The release tarball's download URL, when the source has one. */
  readonly tarballUrl: string | undefined

  constructor(
    reason: NotInstalledReason = 'not-global',
    latestVersion?: string,
    tarballUrl?: string,
  ) {
    super({
      code: 'CONFIG_INVALID',
      message: reason === 'project-local' ? PROJECT_COPY_GUIDANCE : REINSTALL_GUIDANCE,
      requestId: newRequestId(),
    })
    this.name = 'NotInstalledError'
    this.reason = reason
    this.latestVersion = latestVersion
    this.tarballUrl = tarballUrl
  }
}

function installError(message: string): OcboxError {
  return new OcboxError({ code: 'INTERNAL', message, requestId: newRequestId() })
}

/**
 * npm's own failure code, which is the one thing in its output that says what
 * went wrong: `npm error code ENOTCACHED` (also ETARGET, E403, ENOTFOUND,
 * EAI_AGAIN, ...). The code is matched strictly as a token and re-emitted
 * alone. Nothing else from npm's output survives unredacted: a line carrying
 * more than the code (say, a credential in a following clause) is skipped, and
 * the tail below still passes every line through redaction.
 */
const NPM_ERROR_CODE_LINE = /^npm (?:error|ERR!) code ([A-Z0-9_]{2,64})$/

function npmStderrText(error: unknown): string {
  if (error === null || typeof error !== 'object' || !('stderr' in error)) return ''
  const stderr = (error as { stderr?: unknown }).stderr
  return typeof stderr === 'string' ? stderr : ''
}

function npmReportedCode(error: unknown): string {
  for (const line of npmStderrText(error).split(/\r?\n/)) {
    const match = NPM_ERROR_CODE_LINE.exec(line.trim())
    if (match?.[1] !== undefined) return match[1]
  }
  return ''
}

function npmFailureCode(error: unknown): string {
  const code = npmReportedCode(error)
  return code === '' ? '' : `: npm reported ${code}`
}

/**
 * npm's out-of-disk failure: `ENOSPC` is the exact code npm reports for a full
 * filesystem. The temporary prefix is outside the installed copy, so a full
 * disk at install time leaves the installed copy untouched, and the message
 * says so.
 */
function outOfDiskMessage(error: unknown): string | undefined {
  if (npmReportedCode(error) !== 'ENOSPC') return undefined
  return (
    'The disk is full: npm could not install the new version. The installed copy ' +
    'was not changed. Free some disk space, then run `ocbox update` again.'
  )
}

/**
 * True when `text` can stand in the message of an `OcboxError`. Passing the
 * line through the real error constructor is the exact check the assembled
 * message will face, so the two cannot drift.
 */
function isMessageSafe(text: string): boolean {
  try {
    new OcboxError({ code: 'INTERNAL', message: text, requestId: newRequestId() })
    return true
  } catch {
    return false
  }
}

/**
 * A bounded, redacted tail of npm's stderr for a failed local install. A line
 * whose redacted text cannot stand in an error message (host paths, URLs the
 * path rule misreads, or anything credential-shaped) is dropped instead of
 * failing the whole message, which used to reduce the user's answer to the
 * generic sentence.
 */
function npmStderrTail(error: unknown): string {
  if (error === null || typeof error !== 'object' || !('stderr' in error)) return ''
  const stderr = (error as { stderr?: unknown }).stderr
  if (typeof stderr !== 'string') return ''
  const redacted = stderr
    .split(/\r?\n/)
    .map((line) => redactForOutput(line))
    .filter((line): line is string => typeof line === 'string')
    .filter((line) => isMessageSafe(line))
    .join(' ')
  const tail = redacted.replaceAll(/\s+/g, ' ').trim().slice(-400)
  return tail === '' ? '' : `: ${tail}`
}

/** The installed package directory of the currently running CLI. */
export function currentPackageRoot(): string {
  try {
    const localRequire = createRequire(import.meta.url)
    const root = dirname(localRequire.resolve(`${PACKAGE_NAME}/package.json`))
    // The running command must be the copy being replaced: a bin shim or a
    // resolution that escapes the package is not an install this can swap.
    if (!isInsideDirectory(root, fileURLToPath(import.meta.url))) {
      throw new Error('not inside package')
    }
    return root
  } catch {
    throw new NotInstalledError()
  }
}

/**
 * True when `path` is a true descendant of `directory`, by path-segment
 * semantics rather than a string prefix: `relative()` answers `''` for the
 * directory itself (not a descendant) and `..`-prefixed or absolute for a
 * sibling whose name merely starts with the directory's (`/opt/ocbox` vs
 * `/opt/ocbox-old`). The comparison is case-folded on Windows, whose
 * filesystem folds case, and exact elsewhere. Both sides are normalized first,
 * so a trailing separator, `.` segments or mixed separators on Windows cannot
 * make a lookalike match.
 */
export function isInsideDirectory(directory: string, path: string): boolean {
  const normalize = process.platform === 'win32' ? win32.normalize : posix.normalize
  const fold = (value: string): string =>
    process.platform === 'win32' ? value.toLowerCase() : value
  const root = fold(normalize(directory))
  const candidate = fold(normalize(path))
  const rel = relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * Whether two paths name the same place. The running package root comes back
 * from `require.resolve`, which has followed symlinks, so the prefix side is
 * resolved too before comparing (npm's prefix can itself be a symlink, e.g. a
 * Homebrew Cellar path). A prefix that does not exist cannot match.
 */
async function samePath(left: string, right: string): Promise<boolean> {
  const normalize = async (path: string): Promise<string | undefined> => {
    try {
      return await realpath(path)
    } catch {
      return undefined
    }
  }
  const [a, b] = await Promise.all([normalize(left), normalize(right)])
  if (a === undefined || b === undefined) return left === right
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * The global prefix the install script uses: `~/.ocbox` on macOS and Linux
 * (`$HOME` there, exactly as install.sh expands it), `%LOCALAPPDATA%\ocbox` on
 * Windows (install.ps1's `Join-Path $env:LOCALAPPDATA 'ocbox'`).
 */
export function installScriptPrefix(
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (process.platform === 'win32') {
    // Environment is an index signature; bracket access is required by TypeScript.
    // biome-ignore lint/complexity/useLiteralKeys: see explanation above
    const localAppData = environment['LOCALAPPDATA']?.trim()
    return localAppData === undefined || localAppData === ''
      ? undefined
      : join(localAppData, 'ocbox')
  }
  // biome-ignore lint/complexity/useLiteralKeys: see explanation above
  const home = environment['HOME']?.trim()
  if (home !== undefined && home !== '') return join(home, '.ocbox')
  return join(homedir(), '.ocbox')
}

/** Options for {@link globalPackagePrefixes}. */
export interface GlobalPrefixOptions {
  /**
   * Also ask `npm prefix -g`. It starts an npm process, so a caller that only
   * needs the install script's prefix (`ocbox update --check`, which never
   * swaps anything) passes `false` and spawns nothing.
   */
  readonly includeNpmPrefix?: boolean | undefined
}

/**
 * Every prefix that counts as a global install: the install script's own
 * prefix and, unless the caller opts out, whatever `npm prefix -g` reports
 * (which is what `npm i -g` used; it honours `npm_config_prefix`). A missing
 * npm is not fatal: the install script's prefix alone still identifies its
 * install.
 */
export async function globalPackagePrefixes(
  environment: NodeJS.ProcessEnv = process.env,
  options: GlobalPrefixOptions = {},
): Promise<string[]> {
  const prefixes: string[] = []
  const scriptPrefix = installScriptPrefix(environment)
  if (scriptPrefix !== undefined) prefixes.push(scriptPrefix)
  if (options.includeNpmPrefix === false) return prefixes
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  try {
    const { stdout } = await execFileAsync(npm, ['prefix', '-g'], {
      env: environment,
      shell: process.platform === 'win32',
      timeout: NPM_PREFIX_TIMEOUT_MILLISECONDS,
      windowsHide: true,
    })
    const reported = stdout.trim()
    if (reported !== '') prefixes.push(reported)
  } catch {
    /* npm is unavailable; the install-script prefix is the only candidate. */
  }
  return prefixes
}

/**
 * Only a global npm layout can be replaced in place. The package directory must
 * be exactly one global prefix's `opencloudbox` directory (`<prefix>/lib/
 * node_modules/opencloudbox` on macOS and Linux, `<prefix>/node_modules/
 * opencloudbox` on Windows); a project's own dependency is refused so an
 * update never rewrites some project's `node_modules`.
 */
export async function installedLayout(
  packageRoot: string,
  globalPrefixes: readonly string[] = [],
): Promise<InstalledLayout> {
  const nodeModules = dirname(packageRoot)
  // A pnpm global install resolves through its symlink into the virtual store
  // (`…/global/5/.pnpm/opencloudbox@0.1.0/node_modules/opencloudbox`). Renaming
  // that package would silently change every project pinned to that version.
  const inPnpmStore = packageRoot.split(/[\\/]+/).includes('.pnpm')
  if (
    inPnpmStore ||
    basename(nodeModules) !== 'node_modules' ||
    basename(packageRoot) !== PACKAGE_NAME
  ) {
    throw new NotInstalledError('not-global')
  }
  for (const prefix of globalPrefixes) {
    const candidates = [
      join(prefix, 'lib', 'node_modules', PACKAGE_NAME),
      join(prefix, 'node_modules', PACKAGE_NAME),
    ]
    for (const candidate of candidates) {
      if (await samePath(candidate, packageRoot)) return { packageRoot, prefix }
    }
  }
  throw new NotInstalledError('project-local')
}

export async function readPackageVersion(packageRoot: string): Promise<string> {
  const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')) as {
    version?: unknown
  }
  if (typeof manifest.version !== 'string' || manifest.version === '') {
    throw installError('The downloaded ocbox package has no version.')
  }
  return manifest.version
}

async function findInstalledPackage(stagingPrefix: string): Promise<string> {
  const candidates = [
    join(stagingPrefix, 'lib', 'node_modules', PACKAGE_NAME),
    join(stagingPrefix, 'node_modules', PACKAGE_NAME),
  ]
  for (const candidate of candidates) {
    try {
      if ((await stat(join(candidate, 'package.json'))).isFile()) return candidate
    } catch {
      /* Try the next layout. */
    }
  }
  throw installError('npm install did not create the ocbox package.')
}

/**
 * Characters that would let a resolved npm shim path break out of `cmd.exe`.
 * The temporary prefix is `mkdtemp`'s random suffix under the install prefix,
 * so a normal install never contains one; a hand-made prefix could.
 */
const UNSAFE_WINDOWS_NPM_PATH = /["&|<>^%\r\n\0]/

/**
 * One argument of the `cmd.exe` line. Every npm argument here is chosen from a
 * fixed vocabulary plus two paths; an argument holding whitespace or a quote
 * is quoted, and every argument must first pass the metacharacter filter, so
 * nothing a caller supplies can become a command. The callers filter unsafe
 * paths out before this runs; the throw is the last line, not the first.
 */
function windowsNpmArgument(argument: string): string {
  if (UNSAFE_WINDOWS_NPM_PATH.test(argument)) {
    throw new Error('an npm argument contains shell metacharacters')
  }
  if (/[\s"]/.test(argument)) return `"${argument}"`
  return argument
}

/**
 * The npm command as `{ file, args }` for `execFile`. POSIX runs npm directly.
 *
 * On Windows npm is `npm.cmd`, a batch shim that `execFile` cannot launch
 * without a shell (no PATHEXT lookup, and Node refuses a `.cmd` outright). The
 * old call passed the whole argument list through `shell: true`, which handed
 * the temporary prefix and tarball paths to `cmd.exe` unquoted: a path with a
 * space (a user name, `C:\Users\Ada Lovelace`, `C:\Program Files`) split
 * into several arguments. Instead this starts `cmd.exe` itself with
 * `windowsVerbatimArguments`, the way `cmd.exe /s /c` expects a single quoted
 * command line, and quotes each argument that needs it. The one other
 * `shell: true` in this module is the `npm prefix -g` probe
 * (`globalPackagePrefixes`), which is safe because it passes a fixed argument
 * list and no path; this function is the only npm call that receives paths
 * from outside, and it never uses a shell.
 *
 * The command token stays bare, never quoted: `cmd.exe` sets a batch file's
 * `%~dp0` to the current directory when the batch is invoked with a quoted
 * bare name, so `"npm.cmd"` resolved `npm-cli.js` against the caller's working
 * directory and npm failed with MODULE_NOT_FOUND. A bare name still resolves
 * through PATH; only arguments are quoted, and `cmd.exe`'s own metacharacters
 * are refused before this line is built.
 */
export function npmInstallCommand(
  tarball: string,
  installPrefix: string,
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[]; windowsVerbatimArguments?: boolean } {
  const npmArguments = ['install', '-g', '--prefix', installPrefix, tarball]
  if (platform !== 'win32') return { file: 'npm', args: npmArguments }
  // `/s` strips only the outermost quote pair, so the whole line — not the
  // command token — is wrapped in one pair the way `cmd /s` expects, and Node
  // must not re-quote it (`windowsVerbatimArguments`).
  const commandLine = `"${['npm.cmd', ...npmArguments.map(windowsNpmArgument)].join(' ')}"`
  return { file: 'cmd.exe', args: ['/d', '/s', '/c', commandLine], windowsVerbatimArguments: true }
}

async function npmInstall(
  tarball: string,
  installPrefix: string,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  if (process.platform === 'win32' && UNSAFE_WINDOWS_NPM_PATH.test(installPrefix + tarball)) {
    throw installError('npm install failed: an install path contains shell metacharacters.')
  }
  const command = npmInstallCommand(tarball, installPrefix)
  try {
    await execFileAsync(command.file, command.args, {
      env: {
        ...environment,
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_update_notifier: 'false',
      },
      ...(command.windowsVerbatimArguments === undefined
        ? {}
        : { windowsVerbatimArguments: command.windowsVerbatimArguments }),
      timeout: INSTALL_TIMEOUT_MILLISECONDS,
      windowsHide: true,
    })
  } catch (error) {
    // A full disk has a plain-language answer, and only the temporary prefix
    // was touched, so the installed copy is provably unchanged.
    const full = outOfDiskMessage(error)
    if (full !== undefined) throw installError(full)
    throw installError(`npm install failed${npmFailureCode(error)}${npmStderrTail(error)}.`)
  }
}

async function verifyInstalledPackage(packageRoot: string, expectedVersion: string): Promise<void> {
  const version = await readPackageVersion(packageRoot)
  if (version !== expectedVersion) {
    throw installError('The downloaded ocbox package does not match the requested version.')
  }
  const entry = join(packageRoot, 'dist', 'index.js')
  try {
    if (!(await stat(entry)).isFile()) throw new Error('missing entry')
    await execFileAsync(process.execPath, [entry, '--version'], {
      timeout: VERIFY_TIMEOUT_MILLISECONDS,
      windowsHide: true,
    })
  } catch {
    throw installError('The downloaded ocbox command could not run.')
  }
}

/** Test seams for the swap inside a full install; production passes none. */
export interface InstallSeams {
  readonly renamePackage?: ((from: string, to: string) => Promise<void>) | undefined
  readonly deliverSignal?: SignalDelivery | undefined
}

/**
 * Installs the tarball into a staging prefix beside the real one, verifies the
 * new command, then swaps the package directory. The swap is rename-based on
 * every platform: a running binary can be renamed on Windows, and POSIX rename
 * keeps the replacement atomic within the same filesystem. A signal deferred
 * during the swap is queued, not delivered: this function's `finally` removes
 * the temporary prefix first, and `deliverDeferredSignal` hands the signal
 * back afterwards.
 */
export async function installReleaseTarball(
  tarball: string,
  layout: InstalledLayout,
  expectedVersion: string,
  environment: NodeJS.ProcessEnv = process.env,
  seams: InstallSeams = {},
): Promise<void> {
  let stagingPrefix: string
  try {
    stagingPrefix = await mkdtemp(join(layout.prefix, '.ocbox-update-'))
  } catch {
    throw installError('ocbox update could not write to the install prefix.')
  }
  try {
    await npmInstall(tarball, stagingPrefix, environment)
    const stagedPackage = await findInstalledPackage(stagingPrefix)
    await verifyInstalledPackage(stagedPackage, expectedVersion)
    await replaceInstalledPackage(
      layout.packageRoot,
      stagedPackage,
      seams.renamePackage ?? rename,
      seams.deliverSignal ?? deliverSignalToProcess,
    )
  } catch (error) {
    // The double-failure error is passed through whole: it carries the backup
    // path and the restore command the user cannot recover without.
    if (error instanceof OcboxError || error instanceof ReplaceFailedError) throw error
    throw installError('ocbox update could not replace the installed copy.')
  } finally {
    await rm(stagingPrefix, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * Removes backups a previous update could not delete on Windows. Only a
 * completed install has a package directory to compare against: when the
 * target itself is missing, every backup beside it is the last copy of an
 * install a failed update left behind, so nothing is deleted. Exported for
 * the missing-target test.
 */
export async function sweepStaleBackups(target: string): Promise<void> {
  try {
    if (!(await stat(target)).isDirectory()) return
  } catch {
    return
  }
  const directory = dirname(target)
  let names: string[]
  try {
    names = await readdir(directory)
  } catch {
    return
  }
  const prefix = `${PACKAGE_NAME}.ocbox-old-`
  await Promise.all(
    names
      .filter((name) => name.startsWith(prefix))
      .map((name) =>
        rm(join(directory, name), { recursive: true, force: true }).catch(() => undefined),
      ),
  )
}

/**
 * The last-resort failure when both the swap-in and the rollback rename failed:
 * the package directory is gone and only the backup holds the old install.
 * This is a plain `Error`, not an `OcboxError`, because the recovery needs the
 * real paths and `OcboxError` rejects host paths in messages and details. The
 * command layer maps it to a path-free `OcboxError` and prints `restoreCommand`
 * beside it on the human channel.
 */
export class ReplaceFailedError extends Error {
  /** The backup directory that still holds the previous install. */
  readonly backupPath: string
  /** Where the package directory has to be restored. */
  readonly targetPath: string

  constructor(backupPath: string, targetPath: string) {
    super(
      `ocbox is no longer installed at ${targetPath}: replacing it failed and the previous ` +
        `copy could not be moved back. It is still at ${backupPath}; restore it with ` +
        `\`${restoreCommand(backupPath, targetPath)}\`, then run \`ocbox update\` again.`,
    )
    this.name = 'ReplaceFailedError'
    this.backupPath = backupPath
    this.targetPath = targetPath
  }
}

/**
 * The exact rename that restores the backup, quoted so a copy-paste runs it
 * literally. A path can hold `"`, a backtick, `$(`, `$VAR` or a space — an
 * unquoted (or double-quoted, in POSIX sh) command would break apart or run a
 * substitution. POSIX gets single quotes with `'\''` escaping; PowerShell gets
 * `-LiteralPath` with single-quoted literals (`'` doubled), and `-LiteralPath`
 * keeps `[`/`]` from being read as wildcards.
 */
export function restoreCommand(
  backupPath: string,
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === 'win32'
    ? `Move-Item -LiteralPath ${powershellQuote(backupPath)} ${powershellQuote(targetPath)}`
    : `mv ${shellQuote(backupPath)} ${shellQuote(targetPath)}`
}

/**
 * The package directory exists and was renamed aside a moment ago, so deleting
 * the backup now cannot lose the only copy. The previous update discarded a
 * backup that could be the last copy when the target was missing (a crashed
 * run leaves exactly that state); this check keeps the delete honest.
 */
async function removeBackupIfTargetExists(backup: string, target: string): Promise<void> {
  try {
    if (!(await stat(target)).isDirectory()) return
  } catch {
    return
  }
  await rm(backup, { recursive: true, force: true }).catch(() => undefined)
}

/** Hands a deferred signal back to the process, as if it had arrived now. */
export type SignalDelivery = (signal: NodeJS.Signals) => void

const deliverSignalToProcess: SignalDelivery = (signal) => {
  // Re-raising is what lets the default disposition (exit) or a previously
  // registered handler see the signal after the swap is complete.
  process.kill(process.pid, signal)
}

/**
 * The first signal that arrived during a swap, held here rather than delivered
 * from the swap's `finally`: dying there would lose the result line and leave
 * the temporary prefix behind. The caller flushes it with
 * `deliverDeferredSignal` once its output is written and its cleanup done.
 */
let pendingSignalDelivery: (() => void) | undefined

/**
 * Re-delivers the first SIGINT/SIGTERM that arrived during a swap. Call this
 * after the result has been printed and the temporary prefix removed, as
 * `ocbox update` does; the process then stops the way the signal asked. Safe
 * to call when nothing is pending, and best effort: the swap itself already
 * finished.
 */
export function deliverDeferredSignal(): void {
  const deliver = pendingSignalDelivery
  pendingSignalDelivery = undefined
  if (deliver === undefined) return
  try {
    deliver()
  } catch {
    /* Re-delivery is best effort; the swap itself already finished. */
  }
}

/**
 * Keeps SIGINT/SIGTERM from interrupting a swap half-done: the handlers are
 * installed for the duration of the two renames, and a signal that arrives
 * while they are queued lets them finish. It is not re-delivered here: the
 * swap runs inside `installReleaseTarball`, whose temporary-prefix cleanup and
 * the command's result line both still have to happen, and re-raising would
 * end the process before either. The signal is queued instead
 * (`deliverDeferredSignal` hands it back once the caller is done). A process
 * that exits mid-swap is what leaves a lone backup beside a missing target.
 */
async function withSignalsDeferred<T>(
  run: () => Promise<T>,
  deliver: SignalDelivery,
  restorePending: () => boolean,
): Promise<T> {
  const received: NodeJS.Signals[] = []
  const defer = (signal: NodeJS.Signals): void => {
    if (received.length === 0) received.push(signal)
  }
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM']
  for (const signal of signals) process.on(signal, defer)
  try {
    return await run()
  } finally {
    for (const signal of signals) process.off(signal, defer)
    const signal = received[0]
    // Both renames failed, so the only copy is the backup: exiting now would
    // take the restore line to the grave with it. The error travels to the
    // command, which prints the line before the process ends.
    if (signal !== undefined && !restorePending()) {
      const delivered = signal
      pendingSignalDelivery = () => deliver(delivered)
    }
  }
}

/**
 * The three-rename swap. Exported with an injectable rename so a failure can be
 * tested. A SIGINT/SIGTERM arriving during the swap is deferred until both
 * renames finish, so the target is never left missing by an interrupted
 * process: either the new copy is in place or the old one is back.
 */
export async function replaceInstalledPackage(
  target: string,
  replacement: string,
  renamePackage: (from: string, to: string) => Promise<void> = rename,
  deliverSignal: SignalDelivery = deliverSignalToProcess,
): Promise<void> {
  const backup = `${target}.ocbox-old-${process.pid}`
  let restorePending = false
  return withSignalsDeferred(
    async () => {
      await removeBackupIfTargetExists(backup, target)
      await renamePackage(target, backup)
      try {
        await renamePackage(replacement, target)
      } catch (error) {
        try {
          await renamePackage(backup, target)
        } catch {
          // Both renames failed: the package directory does not exist and the
          // backup is the only copy. Leave it in place for the restore.
          restorePending = true
          throw new ReplaceFailedError(backup, target)
        }
        throw error
      }
      // Windows can keep the old running image locked until this process exits;
      // leaving the backup behind is harmless and never blocks the new version.
      await removeBackupIfTargetExists(backup, target)
      await sweepStaleBackups(target)
    },
    deliverSignal,
    () => restorePending,
  )
}

/**
 * The last copy an interrupted run can leave: a backup beside a target that
 * does not exist. Named so the command can print the restore line before it
 * does anything else. Returns every such backup in `target`'s directory.
 */
export async function loneBackups(target: string): Promise<string[]> {
  try {
    if ((await stat(target)).isDirectory()) return []
  } catch {
    /* The target is missing, which is the case this finds. */
  }
  let names: string[]
  try {
    names = await readdir(dirname(target))
  } catch {
    return []
  }
  const prefix = `${PACKAGE_NAME}.ocbox-old-`
  return names.filter((name) => name.startsWith(prefix)).map((name) => join(dirname(target), name))
}
