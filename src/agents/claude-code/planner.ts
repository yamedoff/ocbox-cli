import { planRemove as planRemoveEntries, sha256Json } from './merge.js'
import {
  assertTargetBoundary,
  loadDocument,
  rollbackTarget,
  stableStringify,
  wrapTargetWriteError,
} from './planner-io.js'
import type { PlannerOptions, RemoveResult } from './planner-contract.js'
import { hashDocument, manifestPathForTarget, parseManifestContent } from './store.js'
import { parseSettingsJson } from './settings-model.js'
import { targetPathForScope } from './settings-sources.js'

export async function planRemove(options: PlannerOptions): Promise<RemoveResult> {
  const targetPath = targetPathForScope(options.layout, options.scope)
  await assertTargetBoundary(options.files, targetPath)
  const current = await loadDocument(options.files, targetPath)
  if (current.issues.length > 0) {
    // A target that fails schema validation can still contain a container the
    // adapter once owned and a user later replaced with a different type.
    // Surface those container-invalid conflicts and retain the ownership
    // manifest so the operator keeps repair context instead of getting a
    // misleadingly clean `not-installed`. `planRemoveEntries` is pure and only
    // reads the parsed document, so running it on a schema-invalid document is
    // safe.
    const conflicts = planRemoveEntries(current.document, [], {
      pruneEmptiedOwned: false,
    }).conflicts.map((conflict) => conflict.pointer)
    return {
      status: 'not-installed',
      targetPath,
      repairPlan: [
        `target ${targetPath} is invalid: ${current.issues.join('; ')}`,
        'restore the newest .ocbox-backup-*.json by hand, then re-run doctor; owned entries were not touched',
        ...(conflicts.length > 0
          ? [
              `container-invalid at ${conflicts.join(', ')}: user replaced an owned container with a different type; left untouched for manual review`,
              `ownership manifest retained at ${manifestPathForTarget(targetPath)} for repair context`,
            ]
          : []),
      ],
      conflicts,
    }
  }
  const manifestPath = manifestPathForTarget(targetPath)
  const manifestRaw = await options.files.readText(manifestPath)
  const manifest = parseManifestContent(manifestRaw)
  // With a manifest, prune exactly the containers it recorded as created. With
  // the manifest lost, fall back to pruning containers that exact-owned removal
  // emptied; nothing else is touched, so co-located user content survives.
  const removed = planRemoveEntries(current.document, manifest?.createdPointers ?? [], {
    pruneEmptiedOwned: manifest === null,
  })
  const conflicts = removed.conflicts.map((conflict) => conflict.pointer)
  if (removed.removedHooks === 0 && removed.removedPermissions === 0 && !removed.changed) {
    if (conflicts.length > 0) {
      // A user replaced an owned container with a different type, so nothing
      // exact-owned could be removed. Retain the manifest and surface the
      // conflict instead of reporting a clean `not-installed`.
      return {
        status: 'not-installed',
        targetPath,
        repairPlan: [
          `container-invalid at ${conflicts.join(', ')}: user replaced an owned container with a different type; left untouched for manual review`,
          `ownership manifest retained at ${manifestPath} for repair context`,
        ],
        conflicts,
      }
    }
    if (manifestRaw !== null && options.files.removePath !== undefined) {
      await options.files.removePath(manifestPath)
    }
    return { status: 'not-installed', targetPath, repairPlan: [], conflicts: [] }
  }
  // Byte-for-byte restoration: only for a pre-existing file that the manifest
  // proves was owned by this adapter, that has no conflicting user edits, and
  // whose current content prunes back to the recorded base snapshot. The
  // recorded backup must itself hash to that same base snapshot, so a missing,
  // replaced, or stale backup is never trusted. Any drift falls through to the
  // non-destructive textual prune below, preserving the user's edits.
  let restoredRaw: string | null = null
  if (
    manifest !== null &&
    manifest.createdFile === false &&
    conflicts.length === 0 &&
    manifest.backupPath !== null &&
    manifest.appliedHash === hashDocument(current.document) &&
    sha256Json(removed.document) === manifest.baseHash
  ) {
    const candidate = await options.files.readText(manifest.backupPath)
    if (candidate !== null) {
      const parsedBackup = parseSettingsJson(manifest.backupPath, candidate)
      if (
        parsedBackup.issues.length === 0 &&
        sha256Json(parsedBackup.document) === manifest.baseHash
      ) {
        restoredRaw = candidate
      }
    }
  }
  const repairPlan: string[] = []
  if (manifestRaw !== null) {
    if (manifest === null) {
      repairPlan.push(
        `manifest at ${manifestPath} is corrupt; owned matches removed, manual review recommended`,
      )
    } else if (manifest.appliedHash !== hashDocument(current.document)) {
      repairPlan.push(
        'three-way repair: base=manifest baseHash, current=target file, desired=current minus owned entries',
        'user edits around owned entries are preserved; only exact owned hook and permission matches were removed',
        `conflicting target kept at ${targetPath}; newest .ocbox-backup-*.json remains available for manual diff`,
      )
    }
  }
  if (conflicts.length > 0) {
    repairPlan.push(
      `container-invalid at ${conflicts.join(', ')}: user replaced an owned container with a different type; left untouched for manual review`,
    )
  }
  // A fresh install created the whole settings file; when removing leaves it
  // empty, delete the adapter-created file instead of leaving `{}`. A target
  // that existed before setup (createdFile false) is restored from the owned
  // backup byte-for-byte when that is safe; otherwise it is rewritten from the
  // pruned document so the original bytes still survive semantically. When the
  // manifest is lost, an empty result can only have been produced by owned
  // removals, so the owned-only file is deleted too (the reconstruction limit
  // below cannot distinguish this from a pre-existing empty file).
  const becameEmpty = Object.keys(removed.document).length === 0
  const removedOwnedEntries = removed.removedHooks > 0 || removed.removedPermissions > 0
  const deleteCreatedFile =
    conflicts.length === 0 &&
    becameEmpty &&
    (manifest?.createdFile === true || (manifest === null && removedOwnedEntries))
  try {
    if (deleteCreatedFile && options.files.removePath !== undefined) {
      await options.files.removePath(targetPath)
    } else if (restoredRaw !== null) {
      await options.files.writeText(targetPath, restoredRaw)
    } else {
      await options.files.writeText(targetPath, stableStringify(removed.document))
    }
    if (conflicts.length === 0 && manifestRaw !== null && options.files.removePath !== undefined) {
      await options.files.removePath(manifestPath)
    }
  } catch (error) {
    await rollbackTarget(
      options.files,
      targetPath,
      current.raw,
      wrapTargetWriteError(targetPath, error),
    )
  }
  return { status: 'removed', targetPath, repairPlan, conflicts }
}
