// An action is given no more than what is left of its step, on real Chromium. Each cell holds only
// what the test controls: the step time it hands in and what the page received.
import { afterEach, describe, expect, it } from 'vitest'
import { readCutShortMeta } from '@vostride/agent-qa-schema'
import type { Ref } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import { MOVING_PAGE } from './fixtures/check-pages.js'
import type { MovingPage } from './fixtures/check-pages.js'
import { refFor } from './fixtures/scripted-loop.js'

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function open(html: string): Promise<WebPlatformAdapter> {
  const created = new WebPlatformAdapter()
  try {
    await created.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  adapter = created
  await created.getPage()!.setContent(html)
  return created
}

async function pageEvents(web: WebPlatformAdapter): Promise<string[]> {
  return web.getPage()!.evaluate(() => [...(globalThis as unknown as MovingPage).__events])
}

async function observeGo(): Promise<{ web: WebPlatformAdapter; go: Ref }> {
  const web = await open(MOVING_PAGE)
  return { web, go: refFor(await web.observe(), 'button', 'Go') }
}

describe('an action bounded by what is left of its step', () => {
  it('a click on a button the page keeps moving, given a step time of its own, fails and the page records no click', async () => {
    const { web, go } = await observeGo()
    await web.getPage()!.evaluate(() => { (globalThis as unknown as MovingPage).startMoving() })

    const result = await web.execute({ type: 'click', ref: go }, { remainingStepMs: 3_000 })
    await web.getPage()!.evaluate(() => { (globalThis as unknown as MovingPage).stopMoving() })

    expect(result.success).toBe(false)
    expect(await pageEvents(web)).toEqual([])
  })

  it('a click given no time left makes no call: it is cut short before input and the page records nothing', async () => {
    const { web, go } = await observeGo()

    const result = await web.execute({ type: 'click', ref: go }, { remainingStepMs: 0 })

    expect(result.success).toBe(false)
    expect(readCutShortMeta(result)).toEqual({ by: 'step-budget', input: 'none' })
    expect(await pageEvents(web)).toEqual([])
  })

  it('a click on a still button with no step time given is sent', async () => {
    const { web, go } = await observeGo()

    const result = await web.execute({ type: 'click', ref: go })

    expect(result.success).toBe(true)
    expect(await pageEvents(web)).toEqual(['pointerdown', 'mousedown', 'mouseup', 'click'])
  })
})
