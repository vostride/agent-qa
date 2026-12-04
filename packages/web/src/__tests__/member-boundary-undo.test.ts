import type { ActionsFor } from '@vostride/agent-qa-ctrl/adapter'
import type { Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { WebPlatformAdapter } from '../adapter.js'
import {
  askForName,
  readDraft,
  readGreeting,
  SITE_GREETING,
  startLeakPages,
  timePayload,
} from './fixtures/outcome-pages.js'
import type { LeakPages } from './fixtures/outcome-pages.js'
import { refuseWithoutChromium } from './fixtures/remote-browsers.js'

const CELL_TIMEOUT_MS = 60_000
const MOCKED_GREETING = '{"from":"mock"}'
const THROTTLE: ActionsFor<'web'> = {
  type: 'networkState',
  mode: 'throttle',
  latencyMs: 400,
  downloadKbps: 400,
  uploadKbps: 400,
}
// A throttled fetch of the payload takes at least this many times as long as a free one.
const THROTTLED_FACTOR = 4

describe('undoing what one test leaves for the next on a local browser', () => {
  let pages: LeakPages
  const opened: Array<() => Promise<void>> = []

  beforeAll(async () => {
    refuseWithoutChromium()
    pages = await startLeakPages()
  })

  afterEach(async () => {
    for (const close of opened.splice(0).reverse()) await close()
    vi.restoreAllMocks()
  })

  afterAll(async () => {
    await pages.close()
  })

  async function started(): Promise<WebPlatformAdapter> {
    const adapter = new WebPlatformAdapter()
    opened.push(() => adapter.cleanup())
    await adapter.setup({ platform: 'web', browser: { name: 'chromium' } })
    await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/') })
    return adapter
  }

  async function act(adapter: WebPlatformAdapter, action: ActionsFor<'web'>): Promise<void> {
    const result = await adapter.execute(action)
    expect(result.error).toBeUndefined()
    expect(result.success).toBe(true)
  }

  function pageOf(adapter: WebPlatformAdapter): Page {
    const page = adapter.getPage()
    if (page === null) throw new Error('the adapter has no page')
    return page
  }

  it('a mocked route answers from the site again after the undo', async () => {
    const adapter = await started()
    const page = pageOf(adapter)
    await act(adapter, {
      type: 'route',
      urlPattern: '**/api/greeting*',
      contentType: 'application/json',
      body: MOCKED_GREETING,
    })
    expect(await readGreeting(page)).toBe(MOCKED_GREETING)

    expect(await adapter.undoMemberLeaks()).toEqual({ notUndone: [] })

    expect(await readGreeting(page)).toBe(SITE_GREETING)
  }, CELL_TIMEOUT_MS)

  it('an offline context is online again after the undo', async () => {
    const adapter = await started()
    const page = pageOf(adapter)
    await act(adapter, { type: 'networkState', mode: 'offline' })
    expect(await readGreeting(page)).toMatch(/^failed: /)

    expect(await adapter.undoMemberLeaks()).toEqual({ notUndone: [] })

    expect(await readGreeting(page)).toBe(SITE_GREETING)
  }, CELL_TIMEOUT_MS)

  it('a throttled page is at full speed after the undo', async () => {
    const adapter = await started()
    const page = pageOf(adapter)
    await act(adapter, THROTTLE)
    const throttled = await timePayload(page)

    expect(await adapter.undoMemberLeaks()).toEqual({ notUndone: [] })

    const free = await timePayload(page)
    expect(throttled).toBeGreaterThan(free * THROTTLED_FACTOR)
  }, CELL_TIMEOUT_MS)

  it('a second throttle on one page reuses its session, and the undo removes it', async () => {
    const adapter = await started()
    const page = pageOf(adapter)
    const sessions = vi.spyOn(page.context(), 'newCDPSession')
    await act(adapter, THROTTLE)
    await act(adapter, THROTTLE)
    expect(sessions).toHaveBeenCalledTimes(1)
    const throttled = await timePayload(page)

    await adapter.undoMemberLeaks()

    const free = await timePayload(page)
    expect(throttled).toBeGreaterThan(free * THROTTLED_FACTOR)
  }, CELL_TIMEOUT_MS)

  it('a throttle set on two tabs is undone on both', async () => {
    const adapter = await started()
    const first = pageOf(adapter)
    await act(adapter, THROTTLE)
    await act(adapter, { type: 'tab', action: 'new', url: pages.url('/other') })
    const second = pageOf(adapter)
    expect(second).not.toBe(first)
    await act(adapter, THROTTLE)
    const throttledFirst = await timePayload(first)
    const throttledSecond = await timePayload(second)

    expect(await adapter.undoMemberLeaks()).toEqual({ notUndone: [] })

    const freeFirst = await timePayload(first)
    const freeSecond = await timePayload(second)
    expect(throttledFirst).toBeGreaterThan(freeFirst * THROTTLED_FACTOR)
    expect(throttledSecond).toBeGreaterThan(freeSecond * THROTTLED_FACTOR)
  }, CELL_TIMEOUT_MS)

  it('an armed prompt answer is gone after the undo', async () => {
    const adapter = await started()
    const page = pageOf(adapter)
    await act(adapter, { type: 'handleDialog', accept: true, promptText: 'Ada' })
    expect(await askForName(page)).toBe('Answer: Ada')
    await act(adapter, { type: 'handleDialog', accept: true, promptText: 'Ada' })

    expect(await adapter.undoMemberLeaks()).toEqual({ notUndone: [] })

    expect(await askForName(page)).toBe('No answer')
  }, CELL_TIMEOUT_MS)

  it('removes the prompt answer from the tab it was armed on after the active tab changed', async () => {
    const adapter = await started()
    const first = pageOf(adapter)
    await act(adapter, { type: 'handleDialog', accept: true, promptText: 'Ada' })
    await act(adapter, { type: 'tab', action: 'new', url: pages.url('/other') })
    expect(pageOf(adapter)).not.toBe(first)

    await adapter.undoMemberLeaks()

    expect(await askForName(first)).toBe('No answer')
  }, CELL_TIMEOUT_MS)

  it('keeps the page, its address, its tabs, cookies and storage', async () => {
    const adapter = await started()
    const first = pageOf(adapter)
    await act(adapter, { type: 'setCookies', cookies: [{ name: 'cart', value: 'three-items' }] })
    await act(adapter, { type: 'setLocalStorage', entries: [{ key: 'draft', value: 'kept' }] })
    await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/?step=two') })
    await act(adapter, { type: 'tab', action: 'new', url: pages.url('/other') })
    await act(adapter, { type: 'tab', action: 'switch', index: 0 })
    await act(adapter, { type: 'route', urlPattern: '**/api/greeting*', body: MOCKED_GREETING })
    await act(adapter, { type: 'networkState', mode: 'offline' })
    await act(adapter, { type: 'handleDialog', accept: false })

    expect(await adapter.undoMemberLeaks()).toEqual({ notUndone: [] })

    expect(pageOf(adapter)).toBe(first)
    expect(first.url()).toBe(pages.url('/?step=two'))
    expect(first.context().pages().map((page) => page.url())).toEqual([
      pages.url('/?step=two'),
      pages.url('/other'),
    ])
    const cookies = await first.context().cookies()
    expect(cookies.find((cookie) => cookie.name === 'cart')?.value).toBe('three-items')
    expect(await readDraft(first)).toBe('kept')
    expect(adapter.isBrowserDisconnected).toBe(false)
  }, CELL_TIMEOUT_MS)

  it('answers without throwing after the browser was closed from outside', async () => {
    const adapter = await started()
    const page = pageOf(adapter)
    await act(adapter, { type: 'route', urlPattern: '**/api/greeting*', body: MOCKED_GREETING })
    await act(adapter, THROTTLE)
    await act(adapter, { type: 'handleDialog', accept: true, promptText: 'Ada' })
    await page.context().browser()?.close()

    expect(await adapter.undoMemberLeaks()).toEqual({ notUndone: [] })
  }, CELL_TIMEOUT_MS)
})
