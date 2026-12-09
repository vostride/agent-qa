import { describe, expect, it } from 'vitest'

import type { Action } from '@vostride/agent-qa-schema'

import { bindAdapter } from '../session.js'
import { makeFakeAdapter } from './fake-adapter.js'

const click = { type: 'click', ref: 'e1' } as Action

describe('an adapter bound with its session', () => {
  it('holds the very adapter it was given', () => {
    const fake = makeFakeAdapter()

    const bound = bindAdapter(fake.adapter)

    expect(bound.adapter).toBe(fake.adapter)
  })

  it('has a session that dispatches to that adapter and observes through it', async () => {
    const fake = makeFakeAdapter()
    const bound = bindAdapter(fake.adapter)

    await bound.session.observe()
    await bound.session.dispatch(click, { decidedBy: 'caller' })

    expect(fake.calls).toStrictEqual(['observe', 'execute'])
    expect(fake.executed.map((call) => call.action)).toStrictEqual([click])
  })

  it('gives two adapters two sessions, each counting its own observations', async () => {
    const first = bindAdapter(makeFakeAdapter().adapter)
    const second = bindAdapter(makeFakeAdapter().adapter)

    const a1 = await first.session.observe()
    const a2 = await first.session.observe()
    const b1 = await second.session.observe()

    expect(first.session).not.toBe(second.session)
    expect([a1.id, a2.id, b1.id]).toStrictEqual(['o1', 'o2', 'o1'])
  })

  it('cannot be changed after it is built', () => {
    const bound = bindAdapter(makeFakeAdapter().adapter)
    const other = bindAdapter(makeFakeAdapter().adapter)

    expect(Object.isFrozen(bound)).toBe(true)
    expect(() => {
      Object.assign(bound, { session: other.session })
    }).toThrow(TypeError)
    expect(bound.session).not.toBe(other.session)
  })
})
