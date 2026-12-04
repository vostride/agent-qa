import type { ActionsFor, RemoteBrowserConfig } from '@vostride/agent-qa-ctrl/adapter'
import { chromium } from 'playwright-core'
import type { Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { WebPlatformAdapter } from '../adapter.js'
import {
  askForName,
  readGreeting,
  SITE_GREETING,
  startLeakPages,
  timePayload,
} from './fixtures/outcome-pages.js'
import type { LeakPages } from './fixtures/outcome-pages.js'
import {
  refuseWithoutChromium,
  startCdpBrowser,
  startCountingProxy,
  startPlaywrightServer,
} from './fixtures/remote-browsers.js'
import type { CountingProxy } from './fixtures/remote-browsers.js'

const CONNECT_TIMEOUT_MS = 30_000
const CELL_TIMEOUT_MS = 90_000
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

type RemoteKind =
  | 'a Playwright server'
  | 'a CDP browser in a new context'
  | 'a CDP browser in its reused default context'

interface Scene {
  readonly remote: RemoteBrowserConfig
  readonly proxy: CountingProxy
  // The page the service had open before agent-qa connected, on a reused context only.
  readonly servicePage?: string
}

describe('undoing what one test leaves for the next on a remote browser', () => {
  let pages: LeakPages
  const opened: Array<() => Promise<void>> = []

  beforeAll(async () => {
    refuseWithoutChromium()
    pages = await startLeakPages()
  })

  afterEach(async () => {
    for (const close of opened.splice(0).reverse()) await close()
  })

  afterAll(async () => {
    await pages.close()
  })

  async function sceneOn(kind: RemoteKind): Promise<Scene> {
    if (kind === 'a Playwright server') {
      const server = await startPlaywrightServer()
      opened.push(() => server.close())
      const upstream = new URL(server.wsEndpoint)
      const proxy = await startCountingProxy(Number(upstream.port))
      opened.push(() => proxy.close())
      return {
        proxy,
        remote: {
          name: 'grid',
          protocol: 'playwright',
          url: `ws://127.0.0.1:${String(proxy.port)}${upstream.pathname}`,
          connectTimeoutMs: CONNECT_TIMEOUT_MS,
        },
      }
    }
    const cdp = await startCdpBrowser()
    opened.push(() => cdp.close())
    const reuse = kind === 'a CDP browser in its reused default context'
    let servicePage: string | undefined
    if (reuse) {
      servicePage = pages.url('/other?opened-by=service')
      const service = await chromium.connectOverCDP(cdp.endpoint, { timeout: CONNECT_TIMEOUT_MS })
      try {
        const [first] = service.contexts()
        if (first === undefined) throw new Error('the CDP browser has no context')
        await (await first.newPage()).goto(servicePage)
      } finally {
        await service.close()
      }
    }
    const proxy = await startCountingProxy(cdp.port)
    opened.push(() => proxy.close())
    return {
      proxy,
      remote: {
        name: 'grid',
        protocol: 'cdp',
        url: `http://127.0.0.1:${String(proxy.port)}`,
        connectTimeoutMs: CONNECT_TIMEOUT_MS,
        context: reuse ? 'reuse' : 'new',
      },
      ...(servicePage === undefined ? {} : { servicePage }),
    }
  }

  async function connected(remote: RemoteBrowserConfig): Promise<WebPlatformAdapter> {
    const adapter = new WebPlatformAdapter()
    opened.push(() => adapter.cleanup())
    await adapter.setup({ platform: 'web', browser: { name: 'chromium', remote } })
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

  const kinds: RemoteKind[] = [
    'a Playwright server',
    'a CDP browser in a new context',
    'a CDP browser in its reused default context',
  ]

  it.each(kinds)(
    'on %s a route, offline mode and a prompt answer do not act after the undo, and the cookie and address stay',
    async (kind) => {
      const { remote } = await sceneOn(kind)
      const adapter = await connected(remote)
      const page = pageOf(adapter)
      await act(adapter, { type: 'setCookies', cookies: [{ name: 'cart', value: 'three-items' }] })
      await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/?step=two') })
      await act(adapter, { type: 'networkState', mode: 'offline' })
      expect(await readGreeting(page)).toMatch(/^failed: /)
      // A route answers before the network, so it answers while the context is offline.
      await act(adapter, { type: 'route', urlPattern: '**/api/greeting*', body: MOCKED_GREETING })
      expect(await readGreeting(page)).toBe(MOCKED_GREETING)
      await act(adapter, { type: 'handleDialog', accept: true, promptText: 'Ada' })

      expect(await adapter.undoMemberLeaks()).toEqual({ notUndone: [] })

      expect(await readGreeting(page)).toBe(SITE_GREETING)
      expect(await askForName(page)).toBe('No answer')
      expect(pageOf(adapter)).toBe(page)
      expect(page.url()).toBe(pages.url('/?step=two'))
      const cookies = await page.context().cookies()
      expect(cookies.find((cookie) => cookie.name === 'cart')?.value).toBe('three-items')
    },
    CELL_TIMEOUT_MS,
  )

  it.each(kinds.filter((kind) => kind !== 'a Playwright server'))(
    'on %s a throttled page is at full speed after the undo',
    async (kind) => {
      const { remote } = await sceneOn(kind)
      const adapter = await connected(remote)
      const page = pageOf(adapter)
      await act(adapter, THROTTLE)
      const throttled = await timePayload(page)

      expect(await adapter.undoMemberLeaks()).toEqual({ notUndone: [] })

      const free = await timePayload(page)
      expect(throttled).toBeGreaterThan(free * THROTTLED_FACTOR)
    },
    CELL_TIMEOUT_MS,
  )

  it.each(kinds)(
    'on %s the session after the undo is the same one, and a further action succeeds',
    async (kind) => {
      const { remote, proxy } = await sceneOn(kind)
      const adapter = await connected(remote)
      await act(adapter, { type: 'route', urlPattern: '**/api/greeting*', body: MOCKED_GREETING })
      await act(adapter, { type: 'networkState', mode: 'offline' })
      await act(adapter, { type: 'handleDialog', accept: false })

      await adapter.undoMemberLeaks()

      expect(adapter.isBrowserDisconnected).toBe(false)
      await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/other') })
      expect(await readGreeting(pageOf(adapter))).toBe(SITE_GREETING)
      expect(proxy.sessions()).toBe(1)
    },
    CELL_TIMEOUT_MS,
  )

  it('on a remote that went silent the undo returns and names routes and offline as not undone', async () => {
    const { remote, proxy } = await sceneOn('a Playwright server')
    const adapter = await connected(remote)
    await act(adapter, { type: 'route', urlPattern: '**/api/greeting*', body: MOCKED_GREETING })
    await act(adapter, { type: 'networkState', mode: 'offline' })
    proxy.blackhole()

    expect(await adapter.undoMemberLeaks()).toEqual({ notUndone: ['routes', 'offline'] })
  }, CELL_TIMEOUT_MS)

  it('on a reused default context the pages the service had open stay open and untouched', async () => {
    const { remote, servicePage } = await sceneOn('a CDP browser in its reused default context')
    const adapter = await connected(remote)
    const page = pageOf(adapter)
    const service = page.context().pages().find((open) => open.url() === servicePage)
    if (service === undefined) throw new Error('the service page is not in the reused context')
    await act(adapter, { type: 'route', urlPattern: '**/api/greeting*', body: MOCKED_GREETING })
    await act(adapter, THROTTLE)
    await act(adapter, { type: 'networkState', mode: 'offline' })
    await act(adapter, { type: 'handleDialog', accept: true, promptText: 'Ada' })

    expect(await adapter.undoMemberLeaks()).toEqual({ notUndone: [] })

    expect(service.isClosed()).toBe(false)
    expect(service.url()).toBe(servicePage)
    expect(page.context().pages()).toContain(service)
    expect(await readGreeting(service)).toBe(SITE_GREETING)
    expect(await askForName(service)).toBe('No answer')
  }, CELL_TIMEOUT_MS)
})
