import { Flags } from '@oclif/core'
import { join } from 'node:path'
import { newRequestId } from '../auth/errors.js'
import { OcboxCommand, runtimeFlags } from '../cli/base-command.js'
import type { RuntimeFlags } from '../cli/runtime.js'
import { OcboxError } from '../errors/index.js'
import { OUTPUT_SCHEMA_VERSION } from '../output/writer.js'
import {
  currentPackageRoot,
  installScriptPrefix,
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
 * (when it resolves) and the install script's own prefix. The running copy is
 * included because a killed swap leaves the target missing, so it may not
 * resolve at all; the prefix is what the update would have replaced.
 */
function installTargets(environment: NodeJS.ProcessEnv): string[] {
  const targets: string[] = []
  try {
    targets.push(currentPackageRoot())
  } catch {
    /* The package is gone (an interrupted swap) or not a package install. */
  }
  const prefix = installScriptPrefix(environment)
  if (prefix !== undefined) {
    targets.push(join(prefix, 'lib', 'node_modules', 'opencloudbox'))
    targets.push(join(prefix, 'node_modules', 'opencloudbox'))
  }
  return [...new Set(targets)]
}

/**
 * The restore instructions for a backup an interrupted run left beside a
 * missing package directory. Real paths are rejected by every error field, so
 * this goes to the human channel only; `--json`/`--jsonl` keep a clean
 * envelope and the printed line is the way back.
 */
async function reportLoneBackup(flags: RuntimeFlags): Promise<LoneBackup[]> {
  const found: LoneBackup[] = []
  for (const target of installTargets(process.env)) {
    let backups: string[]
    try {
      backups = await loneBackups(target)
    } catch {
      continue
    }
    for (const backup of backups) {
      found.push({
        backupPath: backup,
        targetPath: target,
        restore: restoreCommand(backup, target),
      })
      if (flags.json !== true && flags.jsonl !== true) {
        process.stderr.write(
          `An interrupted update left the previous copy at ${backup} and no ocbox is ` +
            `installed beside it. Restore it with: ${restoreCommand(backup, target)}\n`,
        )
      }
    }
  }
  return found
}

/** A backup an interrupted run left beside a missing package directory. */
interface LoneBackup {
  /** Where the only copy of the previous install is. */
  readonly backupPath: string
  /** Where restoring it puts the package directory back. */
  readonly targetPath: string
  /** The exact rename that restores it, as the human output prints it. */
  readonly restore: string
}

/** One restore instruction, with the real paths `--json` carries. */
export interface RestoreInfo {
  readonly backupPath: string
  readonly targetPath: string
  readonly command: string
  /** `interrupted` when an earlier run left it; `failed` when this run did. */
  readonly reason: 'interrupted' | 'failed'
}

/**
 * The restore information `--json` carries. The human channel prints the same
 * facts as lines: the backup path and the exact rename that restores it. The
 * result envelope cannot carry them for a successful run's own backup (the
 * output redactor turns a host path into `[LOCAL_PATH]`), so the pre-existing
 * backup an interrupted run left is reported in a leading `update.backup`
 * event, whose real paths are written here unwrapped, and a swap that failed
 * past the point of return is reported as a second error envelope. Both name
 * the same fields the human line prints.
 */
function restoreEnvelope(restore: RestoreInfo): Record<string, unknown> {
  return {
    schemaVersion: OUTPUT_SCHEMA_VERSION,
    kind: 'event',
    name: 'update.backup',
    timestamp: new Date().toISOString(),
    data: {
      backupPath: restore.backupPath,
      targetPath: restore.targetPath,
      restoreCommand: restore.command,
      reason: restore.reason,
    },
  }
}

/** Writes one structured envelope verbatim: these fields deliberately hold host paths. */
function writeStructured(envelope: Record<string, unknown>, compact: boolean): void {
  process.stdout.write(`${JSON.stringify(envelope, null, compact ? undefined : 2)}\n`)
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
    // The double-failure restore command carries real host paths, which every
    // error message and detail rejects. It is printed here instead, on the
    // human channel, right after the typed error's message, and written as a
    // structured envelope for `--json`/`--jsonl`.
    let restore: string | undefined
    const structured = flags.json === true || flags.jsonl === true
    const compact = flags.jsonl === true
    // An earlier run killed mid-swap can leave a backup with no package
    // directory beside it; only that backup holds the old install. Name it and
    // the restore command before anything else touches the install.
    for (const found of await reportLoneBackup(flags)) {
      if (structured) {
        writeStructured(
          restoreEnvelope({ ...found, command: found.restore, reason: 'interrupted' }),
          compact,
        )
      }
    }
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
            restore = restoreCommand(error.backupPath, error.targetPath)
            if (structured) {
              writeStructured(
                restoreEnvelope({
                  backupPath: error.backupPath,
                  targetPath: error.targetPath,
                  command: restore,
                  reason: 'failed',
                }),
                compact,
              )
            }
          }
          throw updateFailure(error)
        }
      },
    )
    if (restore !== undefined && !structured) {
      process.stderr.write(`Next: restore the previous copy with: ${restore}\n`)
    }
    // The package directory now holds a new copy: `installReleaseTarball`
    // verified that version before the swap and this process is still the old
    // one. The startup gate started beside the command, so its notice names
    // the version that was running then; record the installed one so the
    // notice (and `installedVersion()`) name the copy on disk now.
    if (result?.updated === true) {
      noteInstalledVersion(result.latestVersion)
    }
  }
}
