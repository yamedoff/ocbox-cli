import { Flags } from '@oclif/core'
import { join } from 'node:path'
import { newRequestId } from '../auth/errors.js'
import { OcboxCommand, runtimeFlags } from '../cli/base-command.js'
import type { RuntimeFlags } from '../cli/runtime.js'
import { OcboxError } from '../errors/index.js'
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
async function reportLoneBackup(flags: RuntimeFlags): Promise<void> {
  if (flags.json === true || flags.jsonl === true) return
  for (const target of installTargets(process.env)) {
    let backups: string[]
    try {
      backups = await loneBackups(target)
    } catch {
      continue
    }
    for (const backup of backups) {
      process.stderr.write(
        `An interrupted update left the previous copy at ${backup} and no ocbox is ` +
          `installed beside it. Restore it with: ${restoreCommand(backup, target)}\n`,
      )
    }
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
  static override description = 'Install the latest ocbox release'
  static override flags = {
    ...runtimeFlags,
    check: Flags.boolean({ description: 'Report the latest release without installing it' }),
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(Update)
    const check = flags.check === true
    // The double-failure restore command carries real host paths, which every
    // error message and detail rejects. It is printed here instead, on the
    // human channel, right after the typed error's message.
    let restore: string | undefined
    // An earlier run killed mid-swap can leave a backup with no package
    // directory beside it; only that backup holds the old install. Name it and
    // the restore command before anything else touches the install.
    await reportLoneBackup(flags)
    await this.emitResult(
      flags,
      check ? 'update.checked' : 'update.installed',
      (result: UpdateResult) => updateMessage(result, check),
      async () => {
        try {
          return await runUpdate({ check })
        } catch (error) {
          if (error instanceof ReplaceFailedError) {
            restore = restoreCommand(error.backupPath, error.targetPath)
          }
          throw updateFailure(error)
        }
      },
    )
    if (restore !== undefined && flags.json !== true && flags.jsonl !== true) {
      process.stderr.write(`Next: restore the previous copy with: ${restore}\n`)
    }
  }
}
