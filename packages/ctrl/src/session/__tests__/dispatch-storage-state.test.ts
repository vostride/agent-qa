import { describe, expect, it } from 'vitest'

import type { Action } from '@vostride/agent-qa-schema'

import type { StorageStatePort } from '../../storage-state/port.js'
import { createCtrlSession } from '../session.js'
import { makeFakeAdapter } from './fake-adapter.js'

const MARKER = 'blob-marker-5e2a'
const BLOB = { cookies: [{ name: 'session', value: MARKER }] }
const UNAVAILABLE =
  'storageState persistence unavailable: no storage-state store is bound to this run.'
const notFound = (name: string) =>
  `storageState "${name}" not found under the run's .agent-qa/storage-states directory.`

const save = { type: 'storageState', op: 'save', name: 'authed' } as Action
const restore = (name: string) => ({ type: 'storageState', op: 'restore', name }) as Action

const loop = { decidedBy: 'agent-qa-loop', verification: 'none' } as const

function recordingStore(known: string): StorageStatePort & { saves: [string, unknown][] } {
  const saves: [string, unknown][] = []
  return {
    saves,
    async save(name, state) {
      saves.push([name, state])
      return { name, fingerprint: `fp-${name}` }
    },
    async load(name) {
      return name === known ? BLOB : undefined
    },
  }
}

describe('a storage-state save', () => {
  it('reads the adapter once, then is refused as unavailable with no store bound', async () => {
    const fake = makeFakeAdapter({ executeResult: { success: true, data: BLOB } })
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(save, { decidedBy: 'agent-qa-loop' })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'storage-state-unavailable',
      ...loop,
      result: { success: false, error: UNAVAILABLE },
      error: UNAVAILABLE,
    })
    expect(fake.executed.map((call) => call.action)).toStrictEqual([save])
  })

  it('hands the read to the store and returns only the name and the fingerprint', async () => {
    const fake = makeFakeAdapter({ executeResult: { success: true, data: BLOB } })
    const store = recordingStore('authed')
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(save, {
      decidedBy: 'agent-qa-loop',
      storageState: store,
    })

    expect(dispatched).toStrictEqual({
      status: 'dispatched',
      ...loop,
      result: {
        success: true,
        metadata: { storageState: { name: 'authed', fingerprint: 'fp-authed' } },
      },
    })
    expect(store.saves).toStrictEqual([['authed', BLOB]])
    expect(JSON.stringify(dispatched)).not.toContain(MARKER)
  })

  it('returns a failed read as the adapter returned it and never calls the store', async () => {
    const fake = makeFakeAdapter({
      executeResult: { success: false, error: 'the context is closed' },
    })
    const store = recordingStore('authed')
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(save, {
      decidedBy: 'agent-qa-loop',
      storageState: store,
    })

    expect(dispatched).toStrictEqual({
      status: 'failed',
      ...loop,
      result: { success: false, error: 'the context is closed' },
      error: 'the context is closed',
    })
    expect(store.saves).toStrictEqual([])
  })
})

describe('a storage-state restore', () => {
  it('sends nothing and is refused as unavailable with no store bound', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(restore('authed'), { decidedBy: 'agent-qa-loop' })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'storage-state-unavailable',
      ...loop,
      result: { success: false, error: UNAVAILABLE },
      error: UNAVAILABLE,
    })
    expect(fake.executed).toStrictEqual([])
  })

  it('sends nothing and is refused as not found for a name the store lacks', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(restore('guest'), {
      decidedBy: 'agent-qa-loop',
      storageState: recordingStore('authed'),
    })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'storage-state-not-found',
      ...loop,
      result: { success: false, error: notFound('guest') },
      error: notFound('guest'),
    })
    expect(fake.executed).toStrictEqual([])
  })

  it('sends the blob as the state of the executed action and returns only the name', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(restore('authed'), {
      decidedBy: 'agent-qa-loop',
      storageState: recordingStore('authed'),
    })

    expect(dispatched).toStrictEqual({
      status: 'dispatched',
      ...loop,
      result: { success: true, metadata: { storageState: { name: 'authed' } } },
    })
    expect(fake.executed.map((call) => call.action)).toStrictEqual([
      { type: 'storageState', op: 'restore', name: 'authed', state: BLOB },
    ])
    expect(JSON.stringify(dispatched)).not.toContain(MARKER)
  })

  it("returns the adapter's error without its metadata when the restore fails", async () => {
    const fake = makeFakeAdapter({
      executeResult: {
        success: false,
        error: 'the cookies were rejected',
        metadata: { browser: 'chromium' },
      },
    })
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(restore('authed'), {
      decidedBy: 'agent-qa-loop',
      storageState: recordingStore('authed'),
    })

    expect(dispatched).toStrictEqual({
      status: 'failed',
      ...loop,
      result: { success: false, error: 'the cookies were rejected' },
      error: 'the cookies were rejected',
    })
    expect(fake.executed).toHaveLength(1)
    expect(JSON.stringify(dispatched)).not.toContain(MARKER)
  })
})

describe('a store that throws rejects the dispatch', () => {
  const throwingStore: StorageStatePort = {
    async save() {
      throw new Error('store refused the save')
    },
    async load() {
      throw new Error('store refused the load')
    },
  }

  it('rejects when the store throws on save', async () => {
    const fake = makeFakeAdapter({ executeResult: { success: true, data: BLOB } })
    const session = createCtrlSession(fake.adapter)

    await expect(
      session.dispatch(save, { decidedBy: 'agent-qa-loop', storageState: throwingStore }),
    ).rejects.toThrow('store refused the save')
  })

  it('rejects when the store throws on load', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    await expect(
      session.dispatch(restore('authed'), {
        decidedBy: 'agent-qa-loop',
        storageState: throwingStore,
      }),
    ).rejects.toThrow('store refused the load')
    expect(fake.executed).toStrictEqual([])
  })
})
