import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Action, WorkingMemoryEntry } from '@vostride/agent-qa-schema'

import { SecretRedactor, SecretStore } from '../../secrets.js'
import { createCtrlSession } from '../session.js'
import type { CtrlWorkingMemorySink } from '../status.js'
import { makeFakeAdapter } from './fake-adapter.js'

const uniqueValue = { type: 'uniqueValue', prefix: 'user_' } as Action

const loop = { decidedBy: 'agent-qa-loop', verification: 'none' } as const

interface CaptureCall {
  entries: readonly WorkingMemoryEntry[]
  ctx?: { test?: number; step?: number }
}

function recordingSink(): CtrlWorkingMemorySink & { calls: CaptureCall[] } {
  const calls: CaptureCall[] = []
  return {
    calls,
    capture(entries, ctx) {
      calls.push({ entries, ...(ctx !== undefined ? { ctx } : {}) })
    },
  }
}

function minted(value: string) {
  return { success: true, metadata: { uniqueValue: { value, prefix: 'user_' } } }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('a uniqueValue is minted in the core', () => {
  it('dispatches the minted result and the adapter executes nothing', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(uniqueValue, {
      decidedBy: 'agent-qa-loop',
      uniqueValueGenerator: () => '7Q2X',
    })

    expect(dispatched).toStrictEqual({ status: 'dispatched', ...loop, result: minted('user_7Q2X') })
    expect(fake.executed).toStrictEqual([])
  })

  it("mints the generator's value after the prefix", async () => {
    const session = createCtrlSession(makeFakeAdapter().adapter)

    const dispatched = await session.dispatch(uniqueValue, {
      decidedBy: 'caller',
      uniqueValueGenerator: () => 'fixed-9',
    })

    expect(dispatched.result).toStrictEqual(minted('user_fixed-9'))
  })

  it('mints with the default generator when none is bound', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(35)
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const session = createCtrlSession(makeFakeAdapter().adapter)

    const dispatched = await session.dispatch(uniqueValue, { decidedBy: 'caller' })

    expect(dispatched.result).toStrictEqual(minted('user_zi'))
  })
})

describe('the working-memory entry of a minted value', () => {
  it("captures the masked value under the prefix, at the sub-action's index", async () => {
    const secretStore = new SecretStore({ MINTED: 'user_7Q2X' })
    const sink = recordingSink()
    const session = createCtrlSession(makeFakeAdapter().adapter)

    const dispatched = await session.dispatch(uniqueValue, {
      decidedBy: 'agent-qa-loop',
      secretRedactor: new SecretRedactor(secretStore),
      uniqueValueGenerator: () => '7Q2X',
      workingMemory: { sink, actionIndex: 3 },
    })

    expect(sink.calls).toStrictEqual([
      {
        entries: [
          {
            key: 'user_',
            value: '[secret:MINTED]',
            kind: 'extracted-value',
            provenance: 'toolResult',
            stepIndex: 3,
          },
        ],
        ctx: { step: 3 },
      },
    ])
    expect(dispatched.status).toBe('dispatched')
  })

  it('mints with the planned prefix and captures it masked when it is a secret', async () => {
    const secretStore = new SecretStore({ PREFIX: 'user_' })
    const sink = recordingSink()
    const session = createCtrlSession(makeFakeAdapter().adapter)

    const dispatched = await session.dispatch(uniqueValue, {
      decidedBy: 'agent-qa-loop',
      secretRedactor: new SecretRedactor(secretStore),
      uniqueValueGenerator: () => '7Q2X',
      workingMemory: { sink, actionIndex: 0 },
    })

    expect(dispatched).toStrictEqual({ status: 'dispatched', ...loop, result: minted('user_7Q2X') })
    expect(sink.calls).toStrictEqual([
      {
        entries: [
          {
            key: '[secret:PREFIX]',
            value: '[secret:PREFIX]7Q2X',
            kind: 'extracted-value',
            provenance: 'toolResult',
            stepIndex: 0,
          },
        ],
        ctx: { step: 0 },
      },
    ])
  })

  it('still dispatches with no working memory bound', async () => {
    const session = createCtrlSession(makeFakeAdapter().adapter)

    const dispatched = await session.dispatch(uniqueValue, {
      decidedBy: 'agent-qa-loop',
      uniqueValueGenerator: () => '7Q2X',
    })

    expect(dispatched).toStrictEqual({ status: 'dispatched', ...loop, result: minted('user_7Q2X') })
  })
})

describe('a collaborator of the mint that throws rejects the dispatch', () => {
  it('rejects when the generator throws', async () => {
    const session = createCtrlSession(makeFakeAdapter().adapter)

    await expect(
      session.dispatch(uniqueValue, {
        decidedBy: 'agent-qa-loop',
        uniqueValueGenerator: () => {
          throw new Error('no entropy')
        },
      }),
    ).rejects.toThrow('no entropy')
  })

  it("rejects when the working memory's capture throws", async () => {
    const session = createCtrlSession(makeFakeAdapter().adapter)
    const sink: CtrlWorkingMemorySink = {
      capture() {
        throw new Error('memory is full')
      },
    }

    await expect(
      session.dispatch(uniqueValue, {
        decidedBy: 'agent-qa-loop',
        uniqueValueGenerator: () => '7Q2X',
        workingMemory: { sink, actionIndex: 0 },
      }),
    ).rejects.toThrow('memory is full')
  })
})
