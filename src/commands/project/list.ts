import { Flags } from '@oclif/core'
import { loadProjectIdIfPresent } from '../../cli/runtime.js'
import { MetadataCommand, metadataFlags, paginationFlags } from '../../metadata/command.js'

/** Hosted project list; uses protected login credentials. */
export default class ProjectList extends MetadataCommand {
  static override description = 'List hosted project metadata'
  static override flags = {
    ...metadataFlags,
    ...paginationFlags,
    order: Flags.string({
      options: ['newest', 'oldest'],
      description:
        'Listing direction; newest first by default, oldest returns the creation order. A cursor is bound to the order it was minted for',
    }),
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(ProjectList)
    const order =
      flags.order === 'oldest' ? 'oldest' : flags.order === 'newest' ? 'newest' : undefined
    await this.executeMetadata(
      'project.list',
      flags,
      {
        cursor: flags.cursor,
        limit: flags.limit,
        ...(order === undefined ? {} : { order }),
      },
      {
        currentProjectId: await loadProjectIdIfPresent(flags),
        cursorCommand:
          order === undefined || order === 'newest'
            ? 'ocbox project list'
            : `ocbox project list --order ${order}`,
      },
    )
  }
}
