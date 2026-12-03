import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { newRequestId } from '../auth/errors.js'
import { OcboxError } from '../errors/index.js'
import { redactForOutput } from '../security/redaction.js'

const execFileAsync = promisify(execFile)
const PACKAGE_NAME = 'opencloudbox'
const INSTALL_TIMEOUT_MILLISECONDS = 5 * 60_000
const VERIFY_TIMEOUT_MILLISECONDS = 30_000

export interface InstalledLayout {
  /** The `opencloudbox` package directory that holds `dist/`. */
  readonly packageRoot: string
  /** npm's global prefix that owns `packageRoot`. */
  readonly prefix: string
}

/**
 * `ocbox update` only replaces an install the install script made (a global npm
 * prefix). A source checkout, a pnpm store and a missing package all get the
 * same way out: reinstall with the install script. The command adds the exact
 * next step, since this message is the error's stable summary.
 */
const REINSTALL_GUIDANCE =
  'ocbox update can only replace an installed ocbox; reinstall it with the install ' +
  'script from the ocbox-cli repository (see the Install section of its README).'

/** Raised when the running copy is not the global npm install the update can replace. */
export class NotInstalledError extends OcboxError {
  constructor() {
    super({ code: 'CONFIG_INVALID', message: REINSTALL_GUIDANCE, requestId: newRequestId() })
    this.name = 'NotInstalledError'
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

function npmFailureCode(error: unknown): string {
  if (error === null || typeof error !== 'object' || !('stderr' in error)) return ''
  const stderr = (error as { stderr?: unknown }).stderr
  if (typeof stderr !== 'string') return ''
  for (const line of stderr.split(/\r?\n/)) {
    const match = NPM_ERROR_CODE_LINE.exec(line.trim())
    if (match?.[1] !== undefined) return `: npm reported ${match[1]}`
  }
  return ''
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
    return dirname(localRequire.resolve(`${PACKAGE_NAME}/package.json`))
  } catch {
    throw new NotInstalledError()
  }
}

/**
 * Only a global npm layout can be replaced in place. A checkout or a pnpm store
 * path is rejected rather than overwriting the wrong tree.
 */
export function installedLayout(packageRoot: string): InstalledLayout {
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
    throw new NotInstalledError()
  }
  const prefix =
    basename(dirname(nodeModules)) === 'lib' ? dirname(dirname(nodeModules)) : dirname(nodeModules)
  return { packageRoot, prefix }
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

async function npmInstall(
  tarball: string,
  stagingPrefix: string,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  try {
    await execFileAsync(npm, ['install', '-g', '--prefix', stagingPrefix, tarball], {
      env: {
        ...environment,
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_update_notifier: 'false',
      },
      shell: process.platform === 'win32',
      timeout: INSTALL_TIMEOUT_MILLISECONDS,
      windowsHide: true,
    })
  } catch (error) {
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

/**
 * Installs the tarball into a staging prefix beside the real one, verifies the
 * new command, then swaps the package directory. The swap is rename-based on
 * every platform: a running binary can be renamed on Windows, and POSIX rename
 * keeps the replacement atomic within the same filesystem.
 */
export async function installReleaseTarball(
  tarball: string,
  layout: InstalledLayout,
  expectedVersion: string,
  environment: NodeJS.ProcessEnv = process.env,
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
    await replaceInstalledPackage(layout.packageRoot, stagedPackage)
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

/** The exact rename that restores the backup. */
export function restoreCommand(backupPath: string, targetPath: string): string {
  return process.platform === 'win32'
    ? `Move-Item -LiteralPath "${backupPath}" "${targetPath}"`
    : `mv "${backupPath}" "${targetPath}"`
}

/** The three-rename swap. Exported with an injectable rename so a failure can be tested. */
export async function replaceInstalledPackage(
  target: string,
  replacement: string,
  renamePackage: (from: string, to: string) => Promise<void> = rename,
): Promise<void> {
  const backup = `${target}.ocbox-old-${process.pid}`
  await rm(backup, { recursive: true, force: true }).catch(() => undefined)
  await renamePackage(target, backup)
  try {
    await renamePackage(replacement, target)
  } catch (error) {
    try {
      await renamePackage(backup, target)
    } catch {
      // Both renames failed: the package directory does not exist and the
      // backup is the only copy. Leave it in place for the restore.
      throw new ReplaceFailedError(backup, target)
    }
    throw error
  }
  // Windows can keep the old running image locked until this process exits;
  // leaving the backup behind is harmless and never blocks the new version.
  await rm(backup, { recursive: true, force: true }).catch(() => undefined)
  await sweepStaleBackups(target)
}
