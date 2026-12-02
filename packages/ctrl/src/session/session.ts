import type { Action } from '@vostride/agent-qa-schema'

import type { PlatformAdapter } from '../adapter/platform.js'
import { dispatchAction, dispatchAssertValue } from './dispatch.js'
import type { CtrlDispatchContext, CtrlDispatchResult } from './status.js'

export interface CtrlSession {
  dispatch(action: Action, context: CtrlDispatchContext): Promise<CtrlDispatchResult>
}

// The adapter's methods are read off it at each call, never bound here, so a method replaced
// on the adapter after the session was built is the one that runs.
export function createCtrlSession(adapter: PlatformAdapter): CtrlSession {
  return {
    async dispatch(action, context) {
      const verdict = action.type === 'assertValue'
        ? await dispatchAssertValue(adapter, action, context)
        : await dispatchAction(adapter, action, context)
      return { ...verdict, decidedBy: context.decidedBy, verification: 'none' }
    },
  }
}
