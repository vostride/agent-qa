import type { Action } from '@vostride/agent-qa-schema'

import type { OperationCaptureSupport, PlatformAdapter } from '../adapter/platform.js'
import { dispatch } from './dispatch.js'
import { observe, takeScreenshot, type IssueObservation } from './observe.js'
import { reportRefMiss } from './stale-binding.js'
import type {
  CtrlDispatchContext,
  CtrlDispatchResult,
  CtrlObservation,
  CtrlObserveOptions,
  CtrlStaleBindingResult,
} from './status.js'

export interface CtrlSession {
  dispatch(action: Action, context: CtrlDispatchContext): Promise<CtrlDispatchResult>
  // Answers a ref miss its caller reports, read from an adapter's error text or found by the
  // caller itself; `miss.ref` names the ref that missed. Observes afresh, proposes on the screen
  // handed in, and sends nothing.
  reportRefMiss(
    action: Action,
    miss: { error: string; ref?: string },
    context: CtrlDispatchContext,
  ): Promise<CtrlStaleBindingResult>
  observe(options?: CtrlObserveOptions): Promise<CtrlObservation>
  screenshot(options?: { signal?: AbortSignal }): Promise<Buffer | undefined>
  readDownloadBytes(sha256: string): Uint8Array | undefined
  readonly operationCaptureSupport: OperationCaptureSupport | undefined
}

// The adapter's methods are read off it at each call, never bound here, so a method replaced
// on the adapter after the session was built is the one that runs.
// Every observation the session returns becomes its latest, whichever call returned it.
export function createCtrlSession(adapter: PlatformAdapter): CtrlSession {
  let observations = 0
  let latest: CtrlObservation | undefined
  const issue: IssueObservation = (observation) => {
    latest = { id: `o${++observations}`, ...observation }
    return latest
  }
  const latestScreen = () => latest?.state
  return {
    async dispatch(action, context) {
      const verdict = await dispatch(adapter, action, context, issue, latestScreen)
      return { ...verdict, decidedBy: context.decidedBy, verification: 'none' }
    },
    async reportRefMiss(action, miss, context) {
      const verdict = await reportRefMiss(adapter, action, miss, context, issue)
      return { ...verdict, decidedBy: context.decidedBy, verification: 'none' }
    },
    async observe(options) {
      return await observe(adapter, options ?? {}, issue)
    },
    async screenshot(options) {
      return await takeScreenshot(adapter, options?.signal)
    },
    readDownloadBytes(sha256) {
      return adapter.readDownloadBytes?.(sha256)
    },
    get operationCaptureSupport() {
      return adapter.operationCaptureSupport
    },
  }
}

declare const boundBrand: unique symbol

// An adapter with the one session built over it, so whatever acts through the session and
// whatever reads the adapter's logs and recording name the same browser. Only `bindAdapter`
// makes one.
export interface CtrlBoundAdapter<A extends PlatformAdapter = PlatformAdapter> {
  readonly adapter: A
  readonly session: CtrlSession
  readonly [boundBrand]: true
}

export function bindAdapter<A extends PlatformAdapter>(adapter: A): CtrlBoundAdapter<A> {
  return Object.freeze({ adapter, session: createCtrlSession(adapter) }) as CtrlBoundAdapter<A>
}
