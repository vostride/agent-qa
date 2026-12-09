import { expectTypeOf, test } from 'vitest'

import type { PlatformAdapter } from '../../adapter/platform.js'
import { bindAdapter } from '../session.js'
import type { CtrlBoundAdapter, CtrlSession } from '../session.js'

test('a pair written by hand from an adapter and a session is not a bound adapter', () => {
  expectTypeOf<{ adapter: PlatformAdapter; session: CtrlSession }>().not.toExtend<
    CtrlBoundAdapter
  >()
  const handMade = (adapter: PlatformAdapter, otherSession: CtrlSession) => {
    // @ts-expect-error only bindAdapter makes a bound adapter
    const bound: CtrlBoundAdapter = { adapter, session: otherSession }
    return bound
  }
  void handMade
})

test('a bound adapter keeps the type of the adapter it was given', () => {
  type WebLike = PlatformAdapter & { readonly kind: 'web-like' }
  const bind = (adapter: WebLike) => bindAdapter(adapter)
  expectTypeOf<ReturnType<typeof bind>['adapter']>().toEqualTypeOf<WebLike>()
  expectTypeOf<ReturnType<typeof bind>>().toExtend<CtrlBoundAdapter>()
})
