import { describe, expect, it } from 'vitest'

import type { Action } from '@vostride/agent-qa-schema'

import type { ExecuteOptions } from '../../adapter/platform.js'
import { createCtrlSession } from '../session.js'
import { makeFakeAdapter } from './fake-adapter.js'

const click = { type: 'click', ref: 'e1' } as Action

describe('a session dispatches an action', () => {
  it('sends a click to the adapter and returns it dispatched, as the caller decided', async () => {
    const fake = makeFakeAdapter({ executeResult: { success: true, metadata: { clicked: 'e1' } } })
    const session = createCtrlSession(fake.adapter)
    const signal = new AbortController().signal

    const dispatched = await session.dispatch(click, { decidedBy: 'caller', signal })

    expect(dispatched).toStrictEqual({
      status: 'dispatched',
      decidedBy: 'caller',
      verification: 'none',
      result: { success: true, metadata: { clicked: 'e1' } },
    })
    expect(fake.executed).toStrictEqual([{ action: click, options: { abortSignal: signal } }])
  })

  it('runs an execute replaced on the adapter after the session was built', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const received: Array<{ action: Action; options: ExecuteOptions | undefined }> = []
    fake.adapter.execute = async (action, options) => {
      received.push({ action, options })
      return { success: true }
    }

    await session.dispatch(click, { decidedBy: 'agent-qa-loop' })

    expect(received).toStrictEqual([{ action: click, options: {} }])
    expect(fake.executed).toStrictEqual([])
  })
})
