import { CodexAdapterError, codexApplyConflict } from './errors.js'
import type { CodexFileSystem } from './fs.js'
import { contentSha256 } from './plan-contract.js'
import type { PlannedFileChange, RemoveFileAction } from './plan-contract.js'

export async function applyCodexChangePlan(
  plan: { readonly files: readonly PlannedFileChange[] },
  fileSystem: CodexFileSystem,
): Promise<void> {
  if (plan.files.length === 0) return
  const applied: PlannedFileChange[] = []
  try {
    for (const change of plan.files) {
      const current = await fileSystem.readFile(change.file)
      if (contentSha256(current) !== contentSha256(change.before)) {
        throw codexApplyConflict(change.file)
      }
      if (change.existedBefore && change.backupPath !== null && change.before !== null) {
        await fileSystem.writeFileAtomic(change.backupPath, change.before)
      }
      if (change.after === null) {
        await fileSystem.deleteFile(change.file)
      } else {
        await fileSystem.writeFileAtomic(change.file, change.after, contentSha256(change.before))
      }
      applied.push(change)
    }
  } catch (error) {
    const failures: unknown[] = []
    for (const change of [...applied].reverse()) {
      try {
        if (change.existedBefore && change.before !== null) {
          await fileSystem.writeFileAtomic(change.file, change.before)
        } else {
          await fileSystem.deleteFile(change.file)
        }
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length > 0) {
      throw new CodexAdapterError({
        code: 'CODEX_ROLLBACK_FAILED',
        message: 'The Codex adapter write failed and rollback could not fully restore prior files',
        remediation:
          'Restore the affected files from the timestamped .ocbox-backup copies before retrying.',
      })
    }
    if (error instanceof CodexAdapterError && error.code === 'CODEX_APPLY_CONFLICT') throw error
    throw new CodexAdapterError({
      code: 'CODEX_APPLY_FAILED',
      message: 'The Codex adapter write failed; all owned changes were rolled back exactly',
      remediation: 'Re-run setup after resolving the filesystem error.',
    })
  }
}

export async function applyCodexRemovePlan(
  plan: { readonly actions: readonly RemoveFileAction[]; readonly manifestPath: string | null },
  fileSystem: CodexFileSystem,
): Promise<void> {
  const operations: PlannedFileChange[] = []
  for (const action of plan.actions) {
    if (action.action === 'noop') continue
    const current = await fileSystem.readFile(action.file)
    if (action.preservedCopy !== null && action.preservedCopy.length > 0 && current !== null) {
      operations.push({
        file: action.preservedCopy,
        kind: 'config',
        before: null,
        after: current,
        representation: 'preserved',
        backupPath: null,
        existedBefore: false,
      })
    }
    operations.push({
      file: action.file,
      kind: 'config',
      before: current,
      after: action.after,
      representation: 'config',
      backupPath: null,
      existedBefore: current !== null,
    })
  }
  if (plan.manifestPath !== null) {
    const before = await fileSystem.readFile(plan.manifestPath)
    operations.push({
      file: plan.manifestPath,
      kind: 'manifest',
      before,
      after: null,
      representation: 'manifest-json',
      backupPath: null,
      existedBefore: before !== null,
    })
  }
  await applyCodexChangePlan({ files: operations }, fileSystem)
}
