import { fileURLToPath } from 'node:url'
import { prepareGeneratedArtifacts } from './prepare-generated-artifacts.js'

/** Vitest's global setup deliberately has no teardown or artifact-moving side effects. */
export default async function prepareGeneratedArtifactsForRun(): Promise<void> {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  await prepareGeneratedArtifacts(root)
}
