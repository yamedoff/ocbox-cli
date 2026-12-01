import { resolve } from 'node:path'
import {
  createLifecycleService,
  loadProjectConfig,
  resolveAccountStateDirectory,
  resolveStateDirectory,
  type RuntimeFlags,
} from '../cli/runtime.js'
import { LifecycleStore, projectIdForPath } from '../lifecycle/index.js'
import { createOcboxProvider } from '../providers/ocbox/factory.js'

/** A hosted Session ID is already the ID every hosted Session route takes. */
export const HOSTED_SESSION_ID_PATTERN = /^ses_[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/

/**
 * Resolves any accepted Session selector to the hosted `ses_` ID that the
 * hosted routes take: the selected Session when `box` is undefined, a local
 * UUID/ULID (a Session or Sandbox ID), a hosted `ses_` ID, or a hosted `bnd_`
 * box ID.
 *
 * A `ses_` ID returns untouched, so a read-only command never writes local
 * state for it. An ID the local store tracks (or a `bnd_` box, which the
 * lifecycle resolver owns) resolves locally, and an unknown hosted box is
 * adopted into local state by that same resolver. An unknown local-shape ID is
 * sent to the API as-is, so the user sees the API's own not-found reason
 * instead of a local guess (a Session from MCP may be a UUID too).
 */
export async function resolveHostedSessionRef(
  flags: RuntimeFlags,
  box: string | undefined,
  signal?: AbortSignal,
): Promise<string> {
  const reference = box?.trim()
  if (reference !== undefined && HOSTED_SESSION_ID_PATTERN.test(reference)) return reference
  const config = await loadProjectConfig(flags)
  const stateDirectory = resolveStateDirectory(flags)
  const lifecycleStateDirectory = await resolveAccountStateDirectory(
    flags,
    stateDirectory,
    config.provider.name === 'ocbox',
    signal,
  )
  const store = new LifecycleStore(
    lifecycleStateDirectory,
    projectIdForPath(resolve(process.cwd())),
  )
  if (reference !== undefined) {
    const state = await store.load()
    const local = Object.hasOwn(state.sessions, reference)
    const boxReference = /^bnd_/.test(reference)
    if (!local && !boxReference) return reference
  }
  const service = await createLifecycleService(flags, signal, lifecycleStateDirectory)
  const view = await service.status(reference)
  if (config.provider.name !== 'ocbox') return view.session.id
  // Environment is an index signature; bracket access is required by TypeScript.
  // biome-ignore lint/complexity/useLiteralKeys: see explanation above
  const hostedProjectId = flags.project ?? process.env['OCBOX_PROJECT_ID'] ?? config.projectId
  if (hostedProjectId === undefined) return view.session.id
  const provider = createOcboxProvider({
    stateDirectory,
    ...(flags['api-url'] === undefined ? {} : { apiUrl: flags['api-url'] }),
    projectId: hostedProjectId,
  })
  provider.bindLifecycleStore(store)
  return (await provider.hostedSessionIdForLocalSession(view.session.id)) ?? view.session.id
}
