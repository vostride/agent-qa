import type { Action } from '@vostride/agent-qa-schema'

import type { OperationCaptureSupport, PlatformAdapter } from '../adapter/platform.js'
import { dispatch } from './dispatch.js'
import { observe, takeScreenshot } from './observe.js'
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
  // For a ref found missing above the adapter: observes afresh and sends nothing.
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
export function createCtrlSession(adapter: PlatformAdapter): CtrlSession {
  let observations = 0
  const nextId = (): string => `o${++observations}`
  return {
    async dispatch(action, context) {
      const verdict = await dispatch(adapter, action, context, nextId)
      return { ...verdict, decidedBy: context.decidedBy, verification: 'none' }
    },
    async reportRefMiss(action, miss, context) {
      const verdict = await reportRefMiss(adapter, action, miss, context, nextId)
      return { ...verdict, decidedBy: context.decidedBy, verification: 'none' }
    },
    async observe(options) {
      return await observe(adapter, options ?? {}, nextId)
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
