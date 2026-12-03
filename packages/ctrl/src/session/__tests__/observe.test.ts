import { afterEach, describe, expect, it, vi } from 'vitest'

import { screenIdentityHash } from '@vostride/agent-qa-schema'
import type { Action, ElementInfo, ScreenState } from '@vostride/agent-qa-schema'

import { makeScreenState } from '../../testing/screen-fixtures.js'
import { createCtrlSession } from '../session.js'
import { makeFakeAdapter } from './fake-adapter.js'

// Names differ by letters: the identity hash drops digits, so "frame 1" and "frame 2" hash alike.
function screenNamed(name: string): ScreenState {
  const element: ElementInfo = {
    ref: 'e1' as ElementInfo['ref'],
    role: 'button',
    name,
    nameNormalized: name,
    state: { enabled: true, focused: false, visible: true },
    labels: {},
    attributes: {},
  }
  return makeScreenState({ elements: [element] })
}

const neverSettles = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'].map(screenNamed)

describe('a session numbers the observations it returns', () => {
  it('gives the first observation o1 and each next one the next id', async () => {
    const session = createCtrlSession(makeFakeAdapter().adapter)

    const ids = [
      (await session.observe()).id,
      (await session.observe()).id,
      (await session.observe()).id,
    ]

    expect(ids).toStrictEqual(['o1', 'o2', 'o3'])
  })

  it('keeps counting across a dispatch between two observes', async () => {
    const session = createCtrlSession(makeFakeAdapter().adapter)

    const first = await session.observe()
    await session.dispatch({ type: 'click', ref: 'e1' } as Action, { decidedBy: 'agent-qa-loop' })
    const second = await session.observe()

    expect([first.id, second.id]).toStrictEqual(['o1', 'o2'])
  })

  it('numbers the fresh observation of a stale binding between two observes', async () => {
    const lost = {
      success: false,
      error: 'The element under e1 is gone',
      metadata: { binding: { outcome: 'binding-lost', ref: 'e1', inputSent: false } },
    }
    const session = createCtrlSession(makeFakeAdapter({ executeResult: lost }).adapter)

    const first = await session.observe()
    const dispatched = await session.dispatch({ type: 'click', ref: 'e1' } as Action, {
      decidedBy: 'agent-qa-loop',
      staleBindingObserve: {},
    })
    const second = await session.observe()

    const fresh = 'staleBinding' in dispatched ? dispatched.staleBinding.observation.id : undefined
    expect([first.id, fresh, second.id]).toStrictEqual(['o1', 'o2', 'o3'])
  })

  it('starts each session on its own adapter at o1', async () => {
    const one = createCtrlSession(makeFakeAdapter().adapter)
    const two = createCtrlSession(makeFakeAdapter().adapter)

    await one.observe()
    const oneSecond = await one.observe()
    const twoFirst = await two.observe()

    expect(oneSecond.id).toBe('o2')
    expect(twoFirst.id).toBe('o1')
  })
})

describe('a session observes as its caller settles', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('observes the adapter once when no settle is asked for', async () => {
    const fake = makeFakeAdapter({ observeResults: neverSettles })
    const session = createCtrlSession(fake.adapter)

    await session.observe()

    expect(fake.calls).toStrictEqual(['observe'])
  })

  it('polls a screen that never settles as many times as asked, under one id', async () => {
    const fake = makeFakeAdapter({ observeResults: neverSettles })
    const session = createCtrlSession(fake.adapter)

    const settled = await session.observe({ settle: { maxPolls: 3, intervalMs: 0 } })
    const next = await session.observe()

    expect(fake.calls).toStrictEqual(['observe', 'observe', 'observe', 'observe', 'observe'])
    expect(settled.id).toBe('o1')
    expect(settled.settled).toBe(false)
    expect(settled.state).toBe(neverSettles[3])
    expect(next.id).toBe('o2')
  })

  it('spaces the polls by the interval it is given', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const fake = makeFakeAdapter({ observeResults: neverSettles })
    const observedAt: number[] = []
    const scripted = fake.adapter.observe
    fake.adapter.observe = async () => {
      observedAt.push(Date.now())
      return await scripted()
    }
    const session = createCtrlSession(fake.adapter)

    const pending = session.observe({ settle: { maxPolls: 3, intervalMs: 500 } })
    for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(500)
    await pending

    expect(observedAt.map((at) => at - observedAt[0])).toStrictEqual([0, 500, 1000, 1500])
  })

  it('uses up no id on an observe that rejects', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const scripted = fake.adapter.observe

    const first = await session.observe()
    fake.adapter.observe = async () => {
      throw new Error('observe failed')
    }
    await expect(session.observe()).rejects.toThrow('observe failed')
    fake.adapter.observe = scripted
    const next = await session.observe()

    expect([first.id, next.id]).toStrictEqual(['o1', 'o2'])
  })

  it("returns the adapter's screen untouched, with settle's hash and verdict", async () => {
    const screen = screenNamed('alpha')
    const session = createCtrlSession(makeFakeAdapter({ observeResults: [screen] }).adapter)

    const observation = await session.observe({ settle: { maxPolls: 3, intervalMs: 0 } })

    expect(observation.state).toBe(screen)
    expect(observation.state).toStrictEqual(screenNamed('alpha'))
    expect('id' in observation.state).toBe(false)
    expect(observation.hash).toBe(screenIdentityHash(screen))
    expect(observation.settled).toBe(true)
  })

  it('calls an observe replaced on the adapter after the session was built', async () => {
    const fake = makeFakeAdapter({ observeResults: [screenNamed('alpha')] })
    const session = createCtrlSession(fake.adapter)
    const replacement = screenNamed('bravo')
    fake.adapter.observe = async () => replacement

    const observation = await session.observe()

    expect(observation.state).toBe(replacement)
    expect(fake.calls).toStrictEqual([])
  })
})

describe('a session takes a screenshot with an observation on request', () => {
  const image = Buffer.from('png')

  it('takes the screenshot after the last observe', async () => {
    const fake = makeFakeAdapter({ observeResults: neverSettles, screenshot: async () => image })
    const session = createCtrlSession(fake.adapter)

    const observation = await session.observe({
      settle: { maxPolls: 1, intervalMs: 0 },
      screenshot: true,
    })

    expect(observation.screenshot).toBe(image)
    expect(fake.calls).toStrictEqual(['observe', 'observe', 'screenshot'])
  })

  it('has no screenshot when the adapter cannot take one', async () => {
    const session = createCtrlSession(makeFakeAdapter().adapter)

    const observation = await session.observe({ screenshot: true })

    expect(observation.screenshot).toBeUndefined()
    expect('screenshot' in observation).toBe(false)
  })

  it('takes no screenshot when none is asked for', async () => {
    const fake = makeFakeAdapter({ screenshot: async () => image })
    const session = createCtrlSession(fake.adapter)

    const observation = await session.observe()

    expect('screenshot' in observation).toBe(false)
    expect(fake.calls).toStrictEqual(['observe'])
  })

  it('has no screenshot when the adapter throws taking it', async () => {
    const fake = makeFakeAdapter({
      screenshot: async () => {
        throw new Error('screenshot failed')
      },
    })
    const session = createCtrlSession(fake.adapter)

    const observation = await session.observe({ screenshot: true })

    expect(observation.id).toBe('o1')
    expect('screenshot' in observation).toBe(false)
    expect(fake.calls).toStrictEqual(['observe', 'screenshot'])
  })
})

describe("a session's bare reads", () => {
  it("returns the adapter's screenshot with no observe beside it", async () => {
    const image = Buffer.from('png')
    const fake = makeFakeAdapter({ screenshot: async () => image })
    const session = createCtrlSession(fake.adapter)

    expect(await session.screenshot()).toBe(image)
    expect(fake.calls).toStrictEqual(['screenshot'])
  })

  it('returns no screenshot when the adapter has none or throws taking it', async () => {
    const without = createCtrlSession(makeFakeAdapter().adapter)
    const throwing = createCtrlSession(
      makeFakeAdapter({
        screenshot: async () => {
          throw new Error('screenshot failed')
        },
      }).adapter,
    )

    expect(await without.screenshot()).toBeUndefined()
    expect(await throwing.screenshot()).toBeUndefined()
  })

  it("passes a download's hash to the adapter and returns its bytes", () => {
    const bytes = new Uint8Array([1, 2, 3])
    const asked: string[] = []
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    fake.adapter.readDownloadBytes = (sha256) => {
      asked.push(sha256)
      return bytes
    }

    expect(session.readDownloadBytes('abc123')).toBe(bytes)
    expect(asked).toStrictEqual(['abc123'])
  })

  it('reads no download bytes when the adapter cannot', () => {
    const session = createCtrlSession(makeFakeAdapter().adapter)

    expect(session.readDownloadBytes('abc123')).toBeUndefined()
  })

  it('reports the operation capture support the adapter reports now', () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const before = session.operationCaptureSupport
    const support = { download: true, clipboard: false, reason: 'firefox' }
    fake.adapter.operationCaptureSupport = support

    expect(before).toBeUndefined()
    expect(session.operationCaptureSupport).toBe(support)
  })
})
