import { Flags } from '@oclif/core'
import { newRequestId } from '../auth/errors.js'
import { OcboxCommand, runtimeFlags } from '../cli/base-command.js'
import { OcboxError } from '../errors/index.js'
import { NotInstalledError, ReplaceFailedError, restoreCommand } from '../release/install.js'
import { ReleaseNotPublishedError } from '../release/release.js'
import { runUpdate, type UpdateResult } from '../release/update.js'

const NO_RELEASE_GUIDANCE =
  'No ocbox release is published yet; install from npm instead: npm i -g opencloudbox'

/** A dead-end refusal is only useful with the command that gets the user out. */
export function updateFailure(error: unknown): unknown {
  if (error instanceof NotInstalledError) {
    return new OcboxError({
      code: error.code,
      message: error.message,
      details: {
        nextStep:
          'Install the CLI with the ocbox-cli install script: the Install section of the ' +
          'ocbox-cli README (github.com/yamedoff/ocbox-cli) has the source build and install ' +
          'commands. Then run `ocbox update` to confirm.',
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
