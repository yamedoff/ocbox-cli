import { Flags } from '@oclif/core'
import { join } from 'node:path'
import { newRequestId } from '../auth/errors.js'
import { OcboxCommand, runtimeFlags } from '../cli/base-command.js'
import { createOutputWriter } from '../cli/runtime.js'
import type { RuntimeFlags } from '../cli/runtime.js'
import { OcboxError } from '../errors/index.js'
import { flushStdoutBestEffort } from '../output/flush.js'
import {
  currentPackageRoot,
  deliverDeferredSignal,
  globalPackagePrefixes,
  loneBackups,
  NotInstalledError,
  ReplaceFailedError,
  restoreCommand,
} from '../release/install.js'
import { ReleaseNotPublishedError } from '../release/release.js'
import { INSTALL_SCRIPT_URL } from '../release/source.js'
import { runUpdate, type UpdateResult } from '../release/update.js'
import { noteInstalledVersion } from '../version/gate.js'

const NO_RELEASE_GUIDANCE =
  'No ocbox release is published yet; install from npm instead: npm i -g opencloudbox'

/**
 * The way out of a copy that cannot be replaced in place. It names the exact
 * command the README's Install section gives, so the step and the README
 * cannot drift; a test reads the README's Install section and holds this
 * string to it.
 */
const INSTALL_NEXT_STEP =
  'Run the install script from the ocbox-cli README Install section: ' +
  `curl -fsSL ${INSTALL_SCRIPT_URL} | sh ` +
  '- then run `ocbox update` to confirm.'

/**
 * A project kept its own copy on purpose. The package is not on the npm
 * registry, so the project's dependency update has to name the release
 * tarball: the exact one this run would have installed when the source is
 * GitHub, otherwise the Install section's tarball command.
 */
function projectUpdateNextStep(latestVersion: string | undefined, tarballUrl?: string): string {
  if (tarballUrl !== undefined) {
    return `Update the project's dependency instead: npm install ${tarballUrl}`
  }
  return (
    "Update the project's dependency instead: point it at the release tarball " +
    `(see the Install section of the ocbox-cli README${
      latestVersion === undefined ? '' : `; the latest release is ${latestVersion}`
    }).`
  )
}

/** A dead-end refusal is only useful with the command that gets the user out. */
export function updateFailure(error: unknown): unknown {
  if (error instanceof NotInstalledError) {
    return new OcboxError({
      code: error.code,
      message: error.message,
      details: {
        nextStep:
          error.reason === 'project-local'
            ? projectUpdateNextStep(error.latestVersion, error.tarballUrl)
            : INSTALL_NEXT_STEP,
      },
      requestId: error.requestId,
    })
  }
  if (error instanceof ReplaceFailedError) {
    return replacedInstallError(error)
  }
  if (!(error instanceof ReleaseNotPublishedError)) return error
  return new OcboxError({
    code: error.code,
    message: NO_RELEASE_GUIDANCE,
    requestId: error.requestId,
  })
}

/**
 * The package directories a replaceable install can occupy: the running copy
 * (when it resolves) and the global prefixes a swap would accept — the
 * install script's own prefix and, when `includeNpmPrefix` is set, whatever
 * `npm prefix -g` reports (it spawns npm, so callers that do not need it skip
 * the process). The running copy is included because a killed swap leaves the
 * target missing, so it may not resolve at all; the prefixes cover an
 * npm-global install the running copy cannot be resolved from.
 */
async function installTargets(
  environment: NodeJS.ProcessEnv,
  options: { readonly includeNpmPrefix: boolean } = { includeNpmPrefix: true },
): Promise<string[]> {
  const targets: string[] = []
  try {
    targets.push(currentPackageRoot())
  } catch {
    /* The package is gone (an interrupted swap) or not a package install. */
  }
  for (const prefix of await globalPackagePrefixes(environment, {
    includeNpmPrefix: options.includeNpmPrefix,
  })) {
    targets.push(join(prefix, 'lib', 'node_modules', 'opencloudbox'))
    targets.push(join(prefix, 'node_modules', 'opencloudbox'))
  }
  return [...new Set(targets)]
}

/** The real paths a restore instruction carries into the structured output. */
export interface RestoreInfo {
  /** Where the only copy of the previous install is. */
  readonly backupPath: string
  /** Where restoring it puts the package directory back. */
  readonly targetPath: string
  /** The exact rename that restores it, as the human output prints it. */
  readonly restoreCommand: string
  /** `interrupted` when an earlier run left it; `failed` when this run did. */
  readonly reason: 'interrupted' | 'failed'
}

/**
 * The restore instructions for a backup an interrupted run left beside a
 * missing package directory. The human channel prints them as lines here, the
 * same facts `--json` carries in its one envelope's `restore` field and
 * `--jsonl` as its own `update.backup` event line.
 */
async function reportLoneBackup(
  flags: RuntimeFlags,
  options: { readonly includeNpmPrefix: boolean } = { includeNpmPrefix: true },
): Promise<RestoreInfo[]> {
  const found: RestoreInfo[] = []
  for (const target of await installTargets(process.env, options)) {
    let backups: string[]
    try {
      backups = await loneBackups(target)
    } catch {
      continue
    }
    for (const backup of backups) {
      const command = restoreCommand(backup, target)
      found.push({
        backupPath: backup,
        targetPath: target,
        restoreCommand: command,
        reason: 'interrupted',
      })
      if (flags.json !== true && flags.jsonl !== true) {
        process.stderr.write(
          `An interrupted update left the previous copy at ${backup} and no ocbox is ` +
            `installed beside it. Restore it with: ${command}\n`,
        )
      }
    }
  }
  return found
}

/**
 * One `update.backup` event line for `--jsonl`, the mode whose contract is one
 * compact envelope per line. `--json` never writes this: it carries the same
 * four fields inside its single result or error envelope instead. The event
 * goes through the writer (not a hand-built `JSON.stringify`) so its key order
 * is the sorted one every other envelope gets; the fields themselves are
 * verbatim like the `--json` restore field — the redactor would turn the host
 * path into `[LOCAL_PATH]`.
 */
function writeBackupEvent(flags: RuntimeFlags, restore: RestoreInfo): void {
  createOutputWriter(flags, { stdout: process.stdout, stderr: process.stderr }).event(
    'update.backup',
    {},
    { verbatimData: backupData(restore) },
  )
}

/** The restore facts one envelope field carries, `--json` and `--jsonl` alike. */
function backupData(restore: RestoreInfo): Record<string, unknown> {
  return {
    backupPath: restore.backupPath,
    targetPath: restore.targetPath,
    restoreCommand: restore.restoreCommand,
    reason: restore.reason,
  }
}

/**
 * A swap that failed past the point of return. The typed error stays path-free
 * (the error schema rejects host paths), so the two directory names are carried
 * in `details`, and `run` prints the exact restore command beside it.
 */
function replacedInstallError(error: ReplaceFailedError): OcboxError {
  const backupName = error.backupPath.split(/[\\/]+/).at(-1) ?? error.backupPath
  const targetName = error.targetPath.split(/[\\/]+/).at(-1) ?? error.targetPath
  return new OcboxError({
    code: 'INTERNAL',
    message:
      'ocbox update failed while replacing the installed copy and could not roll back: ' +
      `no ocbox is installed at the package location now. The previous copy is still on ` +
      `disk beside it, under the backup name ${backupName}.`,
    details: { backupName, targetName },
    requestId: newRequestId(),
  })
}

function updateMessage(result: UpdateResult, check: boolean): string {
  if (check) {
    if (result.updateAvailable) {
      return `ocbox ${result.currentVersion} -> ${result.latestVersion}; run: ocbox update`
    }
    if (result.latestVersion === result.currentVersion) {
      return `ocbox ${result.currentVersion} is up to date`
    }
    return `ocbox ${result.currentVersion} is newer than the latest release ${result.latestVersion}`
  }
  if (!result.updated) return `ocbox ${result.currentVersion} is already up to date`
  return `Updated ocbox ${result.currentVersion} -> ${result.latestVersion}`
}

export default class Update extends OcboxCommand {
  static override description =
    'Install the latest ocbox release, after checking the release tarball against SHA256SUMS. ' +
    'The checksum covers the tarball only: npm resolves the package dependencies from the npm ' +
    'registry, and those are not checked against SHA256SUMS. Replaces only a global install ' +
    '(the install script or npm -g); a project-local node_modules copy is refused.'
  static override flags = {
    ...runtimeFlags,
    check: Flags.boolean({ description: 'Report the latest release without installing it' }),
  }
  static override examples = [
    'ocbox update --check   # report the latest release without installing it',
    'ocbox update           # download, verify, and install the latest release',
  ]

  async run(): Promise<void> {
    const { flags } = await this.parse(Update)
    const check = flags.check === true
    const json = flags.json === true
    const jsonl = flags.jsonl === true
    // A swap that failed past the point of return carries real host paths in
    // its restore command; the typed error's message and details reject those.
    // The command prints the line on the human channel and reports the same
    // facts in the structured output (`--json` in its one envelope's `restore`
    // field, `--jsonl` as a separate `update.backup` event line).
    let failedRestore: RestoreInfo | undefined
    // An earlier run killed mid-swap can leave a backup with no package
    // directory beside it; only that backup holds the old install. Name it and
    // the restore command before anything else touches the install. `--check`
    // never swaps anything, so it skips the `npm prefix -g` spawn the wider
    // scan needs and looks beside the running copy and the install script's
    // prefix only.
    const interrupted = await reportLoneBackup(flags, { includeNpmPrefix: !check })
    if (jsonl) {
      for (const found of interrupted) writeBackupEvent(flags, found)
    }
    /** The restore instructions this run's structured output carries. */
    const restores = (): RestoreInfo[] =>
      failedRestore === undefined ? interrupted : [...interrupted, failedRestore]
    let result: UpdateResult | undefined
    await this.emitResult(
      flags,
      check ? 'update.checked' : 'update.installed',
      (updateResult: UpdateResult) => updateMessage(updateResult, check),
      async () => {
        try {
          result = await runUpdate({ check })
          return result
        } catch (error) {
          if (error instanceof ReplaceFailedError) {
            failedRestore = {
              backupPath: error.backupPath,
              targetPath: error.targetPath,
              restoreCommand: restoreCommand(error.backupPath, error.targetPath),
              reason: 'failed',
            }
            if (jsonl) writeBackupEvent(flags, failedRestore)
          }
          throw updateFailure(error)
        }
      },
      // `--json` is one document: the restore facts ride inside the one
      // envelope a run writes — the result on success, the typed error on a
      // swap that failed past the point of return — never a second one.
      () => {
        const found = restores()
        return json && found.length > 0 ? { data: { restore: found } } : {}
      },
    )
    if (failedRestore !== undefined && !json && !jsonl) {
      process.stderr.write(
        `Next: restore the previous copy with: ${failedRestore.restoreCommand}\n`,
      )
    }
    // The package directory now holds a new copy: `installReleaseTarball`
    // verified that version before the swap and this process is still the old
    // one. The startup gate started beside the command, so its notice names
    // the version that was running then; record the installed one so the
    // notice (and `installedVersion()`) name the copy on disk now.
    if (result?.updated === true) {
      noteInstalledVersion(result.latestVersion)
    }
    // A SIGINT/SIGTERM that arrived while the package was being swapped is
    // still pending. Everything this run owed the user — the result line and
    // the temporary-prefix cleanup — has now been written. On a pipe the line
    // can still be queued in this process, so flush stdout before the signal
    // ends it: otherwise the one line this command exists to print is lost.
    await flushStdoutBestEffort()
    deliverDeferredSignal()
  }
}
