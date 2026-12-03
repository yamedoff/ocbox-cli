import { Flags } from '@oclif/core'
import { newRequestId } from '../../auth/errors.js'
import { OcboxCommand, runtimeFlags } from '../../cli/base-command.js'
import { OcboxError } from '../../errors/index.js'
import { idempotencyKey } from '../../hosted/idempotency.js'
import { resolveHostedSessionRef } from '../../hosted/session-ref.js'
import { pushSourceFiles, sourcePushLine } from '../../hosted/source-push.js'
import { createMetadataClient } from '../../metadata/client.js'
import { mutationFlags } from '../../metadata/command.js'
import {
  confirmSyncDeletion,
  isInteractiveForFlags,
  resolveSyncContext,
  syncCliRules,
} from '../../sync/command.js'
import { collectPushFiles } from '../../sync/push-files.js'
import { renderSyncApplied, runSyncApply } from '../../sync/service.js'

/**
 * One-way local-to-remote apply; deletions require `--delete` and confirmation.
 *
 * With `--files`, this is instead the one-call `source_push_files` wrapper:
 * the same inputs and answer as the MCP tool, no manifest or archive built on
 * the client. Without it, the workspace-wide CAS push runs unchanged.
 */
export default class SyncPush extends OcboxCommand {
  static override description =
    'Apply local-only changes to the Session workspace; on hosted boxes, uploads local files to the box workspace. With --files, push the listed files in one call without scanning the workspace'
  static override flags = {
    ...runtimeFlags,
    session: Flags.string({ description: 'Session ID; defaults to the selected Session' }),
    'local-dir': Flags.string({
      description: 'Local source root; defaults to the current directory',
    }),
    'remote-dir': Flags.string({
      description:
        'Fake provider only; hosted commands run in the workspace folder of the box (run pwd in the box to see it)',
    }),
    exclude: Flags.string({
      multiple: true,
      description: 'Repeatable exclude pattern; also skips a conflicting path so the push proceeds',
    }),
    include: Flags.string({ multiple: true, description: 'Repeatable re-include pattern' }),
    delete: Flags.boolean({ description: 'Approve deleting target entries' }),
    yes: Flags.boolean({
      char: 'y',
      description: 'Acknowledge destructive deletions noninteractively',
    }),
    files: Flags.string({
      multiple: true,
      description:
        'Hosted one-call push: a local file path (repeatable, at most 200 files and 2 MiB decoded). Each path is sent as is; the server applies the listed tree, so files an earlier push wrote and this list leaves out are removed',
    }),
    ...mutationFlags,
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(SyncPush)
    const interrupt = this.abortOnInterrupt()
    if ((flags.files?.length ?? 0) > 0) return this.pushFiles(flags, interrupt)
    await this.emitResult(flags, 'sync.pushed', renderSyncApplied, async () => {
      const context = await resolveSyncContext(flags, interrupt.signal)
      const writer = this.writerFor(flags)
      return runSyncApply(context, 'push', {
        onProgress: (event) => {
          if (flags.jsonl) writer.event('sync.progress', event)
          else if (!flags.json)
            writer.progress(
              `Source sync: ${event.phase}${event.uploadedBlobs === undefined ? '' : ` (${event.uploadedBlobs} blobs, ${event.uploadedBytes} bytes)`}`,
            )
        },
        cliRules: syncCliRules(flags),
        delete: flags.delete === true,
        yes: flags.yes === true,
        interactive: isInteractiveForFlags(flags),
        confirm: confirmSyncDeletion,
      })
    }).finally(interrupt.dispose)
  }

  /** The `source_push_files` lane; the flags it does not take are refused, not ignored. */
  private async pushFiles(
    flags: Record<string, unknown> & {
      files?: string[] | undefined
      session?: string | undefined
      'local-dir'?: string | undefined
      delete?: boolean | undefined
      yes?: boolean | undefined
      exclude?: string[] | undefined
      include?: string[] | undefined
      json?: boolean | undefined
      jsonl?: boolean | undefined
      'idempotency-key'?: string | undefined
    },
    interrupt: { readonly signal: AbortSignal; readonly dispose: () => void },
  ): Promise<void> {
    try {
      const unsupported = [
        flags.delete === true ? '--delete' : undefined,
        flags.yes === true ? '--yes' : undefined,
        (flags.exclude?.length ?? 0) > 0 ? '--exclude' : undefined,
        (flags.include?.length ?? 0) > 0 ? '--include' : undefined,
      ].filter((name): name is string => name !== undefined)
      await this.emitResult(flags, 'sync.files_pushed', sourcePushLine, async () => {
        if (unsupported.length > 0) {
          throw new OcboxError({
            code: 'CONFIG_INVALID',
            message: `--files applies exactly the listed files, so ${unsupported.join(', ')} cannot be used with it`,
            requestId: newRequestId(),
          })
        }
        const files = await collectPushFiles(flags['local-dir'] ?? process.cwd(), flags.files ?? [])
        const sessionId = await resolveHostedSessionRef(flags, flags.session, interrupt.signal)
        const { result } = await pushSourceFiles(
          createMetadataClient(flags),
          {
            sessionId,
            files: files.files,
            idempotencyKey: idempotencyKey(flags['idempotency-key']),
          },
          interrupt.signal,
        )
        return result
      })
    } finally {
      interrupt.dispose()
    }
  }
}
