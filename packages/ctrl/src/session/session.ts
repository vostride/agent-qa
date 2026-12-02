import type { Action } from '@vostride/agent-qa-schema'

import type { PlatformAdapter } from '../adapter/platform.js'
import {
  dispatchAction,
  dispatchAssertValue,
  dispatchStorageState,
  dispatchUniqueValue,
  type CtrlDispatchVerdict,
} from './dispatch.js'
import type { CtrlDispatchContext, CtrlDispatchResult } from './status.js'

export interface CtrlSession {
  dispatch(action: Action, context: CtrlDispatchContext): Promise<CtrlDispatchResult>
}

// The adapter's methods are read off it at each call, never bound here, so a method replaced
// on the adapter after the session was built is the one that runs.
export function createCtrlSession(adapter: PlatformAdapter): CtrlSession {
  const route = (action: Action, context: CtrlDispatchContext): Promise<CtrlDispatchVerdict> => {
    switch (action.type) {
      case 'assertValue':
        return dispatchAssertValue(adapter, action, context)
      case 'uniqueValue':
        return dispatchUniqueValue(action, context)
      case 'storageState':
        return dispatchStorageState(adapter, action, context)
      default:
        return dispatchAction(adapter, action, context)
    }
  }
  return {
    async dispatch(action, context) {
      const verdict = await route(action, context)
      return { ...verdict, decidedBy: context.decidedBy, verification: 'none' }
    },
  }
}
