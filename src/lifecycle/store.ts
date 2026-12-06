import { join } from 'node:path'
import type { ProjectId } from '../contracts.js'
import { AtomicJsonStore, type AtomicJsonStoreOptions } from './atomic-json-store.js'
import {
  emptyLifecycleProjectState,
  type LifecycleProjectState,
  LifecycleProjectStateSchema,
} from './schema.js'

/**
 * Project-scoped persisted Session/Sandbox/Operation repository. The lock
 * tuning options exist for callers that drive many concurrent writers and
 * need a longer wait than the interactive default; production paths take the
 * defaults.
 */
export class LifecycleStore {
  readonly #projectId: ProjectId
  readonly #store: AtomicJsonStore<LifecycleProjectState>

  constructor(stateDirectory: string, projectId: ProjectId, options: AtomicJsonStoreOptions = {}) {
    this.#projectId = projectId
    this.#store = new AtomicJsonStore(
      join(stateDirectory, 'lifecycle', `${projectId}.json`),
      LifecycleProjectStateSchema,
      options,
    )
  }

  async load(): Promise<LifecycleProjectState> {
    return (await this.#store.load()) ?? emptyLifecycleProjectState(this.#projectId)
  }

  async update(
    mutate: (current: LifecycleProjectState) => LifecycleProjectState,
    signal?: AbortSignal,
  ) {
    return this.#store.update(() => emptyLifecycleProjectState(this.#projectId), mutate, signal)
  }

  /**
   * An update whose guard runs under the same lock as the write, after the
   * file is read and immediately before the mutation. The guard may await
   * (for example to re-read the live login), but its decision and the
   * mutation share one synchronous section: a caller that must prove an
   * account boundary at commit time passes that check here, not before
   * calling `update`, where the lock wait would reopen the window.
   */
  async updateGuarded<Guard>(
    guard: () => Promise<
      { readonly proceed: true; readonly value: Guard } | { readonly proceed: false }
    >,
    mutate: (current: LifecycleProjectState, guard: Guard) => LifecycleProjectState,
    signal?: AbortSignal,
  ) {
    return this.#store.updateGuarded(
      () => emptyLifecycleProjectState(this.#projectId),
      guard,
      mutate,
      signal,
    )
  }
}
