import { Flags } from '@oclif/core'
import { newRequestId } from '../../auth/errors.js'
import { loadProjectIdIfPresent } from '../../cli/runtime.js'
import { OcboxError } from '../../errors/index.js'
import { metadataFlags, MetadataCommand } from '../../metadata/command.js'

/** Hosted project get; uses protected login credentials. */
export default class ProjectGet extends MetadataCommand {
  static override description = 'Get hosted project metadata'
  static override flags = {
    ...metadataFlags,
    'project-id': Flags.string({
      description: 'Hosted project ID; defaults to --project or opencloudbox.toml',
    }),
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(ProjectGet)
    const projectId = flags['project-id'] ?? flags.project ?? (await loadProjectIdIfPresent(flags))
    if (projectId === undefined) {
      this.writerFor(flags).error(
        new OcboxError({
          code: 'CONFIG_INVALID',
          message:
            'No project selected; pass --project-id or --project, or set projectId in opencloudbox.toml',
          requestId: newRequestId(),
          details: { nextStep: 'Run ocbox init to select a project, then retry project get.' },
        }),
      )
      process.exitCode = 1
      return
    }
    await this.executeMetadata('project.get', flags, { projectId })
  }
}
