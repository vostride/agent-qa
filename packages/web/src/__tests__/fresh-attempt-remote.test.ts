import type { ActionsFor, RemoteBrowserConfig } from '@vostride/agent-qa-ctrl/adapter'
import { InfrastructureOutcomeSchema } from '@vostride/agent-qa-schema'
import type { Browser, Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { REMOTE_CLEANUP_BOUND_MS, WebPlatformAdapter } from '../adapter.js'
import type { WebPlatformAdapterOptions } from '../adapter.js'
import { readDraft, startLeakPages } from './fixtures/outcome-pages.js'
import type { LeakPages } from './fixtures/outcome-pages.js'
import {
  refuseWithoutChromium,
  startCdpBrowser,
  startCountingProxy,
  startPlaywrightServer,
} from './fixtures/remote-browsers.js'
import type { CdpBrowser, CountingProxy } from './fixtures/remote-browsers.js'

const CONNECT_TIMEOUT_MS = 30_000
const CELL_TIMEOUT_MS = 90_000
const SHORT_HEARTBEAT_MS = 100
const ATTEMPTS = 3
const ADDRESS = /127\.0\.0\.1|localhost|:\/\//

type RemoteKind = 'a Playwright server' | 'a CDP browser in a new context'

interface Scene {
  readonly remote: RemoteBrowserConfig
  readonly proxy: CountingProxy
  readonly cdp?: CdpBrowser
}

// What a page script reads; the package's tsconfig has no DOM lib.
interface PageGlobals {
  localStorage: { setItem(name: string, value: string): void }
}

describe('a fresh attempt on a live remote session', () => {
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
    const proxy = await startCountingProxy(cdp.port)
    opened.push(() => proxy.close())
    return {
      proxy,
      cdp,
      remote: {
        name: 'grid',
        protocol: 'cdp',
        url: `http://127.0.0.1:${String(proxy.port)}`,
        connectTimeoutMs: CONNECT_TIMEOUT_MS,
        context: 'new',
      },
    }
  }

  async function connected(
    remote: RemoteBrowserConfig,
    options: WebPlatformAdapterOptions = {},
  ): Promise<WebPlatformAdapter> {
    const adapter = new WebPlatformAdapter(options)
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

  function browserOf(adapter: WebPlatformAdapter): Browser {
    const browser = pageOf(adapter).context().browser()
    if (browser === null) throw new Error('the page has no browser')
    return browser
  }

  // The browser is an event emitter, though its public type does not say so.
  function disconnectListeners(browser: Browser): number {
    return (browser as unknown as { listenerCount(event: string): number }).listenerCount(
      'disconnected',
    )
  }

  function heartbeatOf(adapter: WebPlatformAdapter): { sent: number; failed: number } {
    const evidence = adapter.placeEvidence
    if (evidence?.place !== 'remote' || evidence.heartbeat === undefined) {
      throw new Error('the adapter reports no heartbeat')
    }
    return evidence.heartbeat
  }

  async function leaveDraft(page: Page): Promise<void> {
    await page.evaluate(() => {
      ;(globalThis as unknown as PageGlobals).localStorage.setItem('draft', 'left by attempt 1')
    })
    expect(await readDraft(page)).toBe('left by attempt 1')
  }

  const kinds: RemoteKind[] = ['a Playwright server', 'a CDP browser in a new context']

  it.each(kinds)(
    'on %s keeps the one session and starts on a new context with no storage left',
    async (kind) => {
      const { remote, proxy } = await sceneOn(kind)
      const adapter = await connected(remote)
      const page = pageOf(adapter)
      const context = page.context()
      const browser = browserOf(adapter)
      await leaveDraft(page)

      expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })

      const fresh = pageOf(adapter)
      expect(fresh).not.toBe(page)
      expect(fresh.context()).not.toBe(context)
      expect(page.isClosed()).toBe(true)
      expect(browserOf(adapter)).toBe(browser)
      expect(browser.isConnected()).toBe(true)
      expect(adapter.isBrowserDisconnected).toBe(false)
      await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/') })
      expect(await readDraft(fresh)).toBeNull()
      expect(proxy.sessions()).toBe(1)
    },
    CELL_TIMEOUT_MS,
  )

  it('does not call the hook for a replaced session when the session is kept', async () => {
    const { remote, proxy } = await sceneOn('a CDP browser in a new context')
    const adapter = await connected(remote)
    const beforeSessionReplaced = vi.fn(async () => undefined)

    expect(await adapter.startFreshAttempt({ beforeSessionReplaced })).toEqual({
      ok: true,
      sessionReplaced: false,
    })

    expect(beforeSessionReplaced).not.toHaveBeenCalled()
    expect(proxy.sessions()).toBe(1)
  }, CELL_TIMEOUT_MS)

  it.each(kinds)(
    'on %s the heartbeat beats on the new context, and attempts add no listener to the browser',
    async (kind) => {
      const { remote } = await sceneOn(kind)
      const adapter = await connected(remote, { heartbeatIntervalMs: SHORT_HEARTBEAT_MS })
      const browser = browserOf(adapter)
      const listeners = disconnectListeners(browser)

      for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
        expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })
      }

      expect(disconnectListeners(browser)).toBe(listeners)
      // A beat on the closed context would fail; these answer from the new one.
      await vi.waitFor(() => expect(heartbeatOf(adapter).sent).toBeGreaterThanOrEqual(3), {
        timeout: 10_000,
      })
      expect(heartbeatOf(adapter).failed).toBe(0)
    },
    CELL_TIMEOUT_MS,
  )

  it('answers a typed failure within the remote bound when the remote went silent', async () => {
    const { remote, proxy } = await sceneOn('a Playwright server')
    const adapter = await connected(remote)
    proxy.blackhole()

    const startedAt = Date.now()
    const result = await adapter.startFreshAttempt()

    expect(Date.now() - startedAt).toBeLessThan(3 * REMOTE_CLEANUP_BOUND_MS)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(InfrastructureOutcomeSchema.parse(result.outcome)).toEqual(result.outcome)
    expect(result.outcome.cause).toBe('session-unavailable')
    expect(result.outcome.message).toContain('remote grid')
    expect(result.outcome.message).not.toMatch(ADDRESS)
    expect(proxy.sessions()).toBe(1)
  }, CELL_TIMEOUT_MS)

  it('answers a typed failure and opens no session when the remote browser went away', async () => {
    const { remote, proxy, cdp } = await sceneOn('a CDP browser in a new context')
    const adapter = await connected(remote)
    await cdp!.close()
    await vi.waitFor(() => expect(adapter.isBrowserDisconnected).toBe(true))

    const result = await adapter.startFreshAttempt()

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.outcome.cause).toBe('session-unavailable')
    expect(result.outcome.message).not.toMatch(ADDRESS)
    expect(proxy.sessions()).toBe(1)
  }, CELL_TIMEOUT_MS)
})
