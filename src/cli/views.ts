import type { SessionView } from '../lifecycle/index.js'

export type SessionOutputView = Omit<SessionView, 'operation'> & {
  readonly operation: SessionView['operation'] | string
  readonly localOperationId?: string
}

/** Compact human summary; structured output retains the complete view. */
export function sessionViewLine(view: SessionOutputView): string {
  const marker = view.selected ? '* ' : '  '
  const providerState = view.sandbox?.lifecycle.normalizedState ?? 'unbound'
  const rawState = view.sandbox?.lifecycle.rawState ?? 'unbound'
  const operation =
    view.operation === null || typeof view.operation === 'string'
      ? ''
      : ` operation=${view.operation.action}`
  const projectId = view.hostedProjectId ?? view.session.projectId
  return `${marker}session=${view.session.id} state=${view.session.state} project=${projectId} provider=${providerState} raw=${rawState}${operation}`
}
