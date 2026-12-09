import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SecretStore } from '@vostride/agent-qa-ctrl'
import { createRemoteRefusalMemory } from '@vostride/agent-qa-ctrl/adapter'
import type { ActionsFor, PlatformConfig, RemoteBrowserConfig } from '@vostride/agent-qa-ctrl/adapter'
import {
  InfrastructureOutcomeSchema,
  readBindingOutcomeMeta,
  remoteLabel,
} from '@vostride/agent-qa-schema'
import type { ScreenState } from '@vostride/agent-qa-schema'
import { chromium } from 'playwright-core'
import type { Browser, Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { REMOTE_CLEANUP_BOUND_MS, WebPlatformAdapter } from '../adapter.js'
import type { WebPlatformAdapterOptions } from '../adapter.js'
import { readDraft, readGreeting, SITE_GREETING, startLeakPages } from './fixtures/outcome-pages.js'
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
const SILENT_CONNECT_TIMEOUT_MS = 5_000
// Longer than the bound a release step gets, and well inside the remote's connect timeout.
const SLOW_CONTEXT_OPEN_MS = REMOTE_CLEANUP_BOUND_MS + 500
const GRID_KEY = 'made-up grid key/+&=?'
const PW_TOKEN = 'made-up-pw-token'
const MOCKED_GREETING = '{"from":"mock"}'

type RemoteKind =
  | 'a Playwright server'
  | 'a CDP browser in a new context'
  | 'a CDP browser in its reused default context'

interface Scene {
  readonly remote: RemoteBrowserConfig
  readonly proxy: CountingProxy
  readonly cdp?: CdpBrowser
  // The page the service had open before agent-qa connected, on a reused context only.
  readonly servicePage?: string
}

// What a page script reads; the package's tsconfig has no DOM lib.
interface PageGlobals {
  localStorage: { setItem(name: string, value: string): void }
  document: { addEventListener(type: string, listener: () => void, capture: boolean): void }
  __clicks: string[]
}

function refsOf(state: ScreenState): string[] {
  return state.elements.flatMap((element) => (element.ref === undefined ? [] : [element.ref]))
}

function numberOf(ref: string): number {
  return Number(ref.slice(1))
}

describe('a fresh attempt on a live remote session', () => {
  let pages: LeakPages
  let folder = ''
  const opened: Array<() => Promise<void>> = []

  beforeAll(async () => {
    refuseWithoutChromium()
    pages = await startLeakPages()
    folder = await mkdtemp(join(tmpdir(), 'agent-qa-fresh-attempt-remote-'))
  })

  afterEach(async () => {
    for (const close of opened.splice(0).reverse()) await close()
    vi.restoreAllMocks()
  })

  afterAll(async () => {
    await pages.close()
    await rm(folder, { recursive: true, force: true })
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
      cdp,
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

  async function connected(
    remote: RemoteBrowserConfig,
    options: WebPlatformAdapterOptions = {},
    config: Partial<PlatformConfig> = {},
  ): Promise<WebPlatformAdapter> {
    const adapter = new WebPlatformAdapter(options)
    opened.push(() => adapter.cleanup())
    await adapter.setup({ platform: 'web', browser: { name: 'chromium', remote }, ...config })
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

  function cookieNames(cookies: ReadonlyArray<{ name: string }>): string[] {
    return cookies.map((cookie) => cookie.name)
  }

  // Records every click the page receives from here on.
  async function recordClicks(page: Page): Promise<void> {
    await page.evaluate(() => {
      const globals = globalThis as unknown as PageGlobals
      globals.__clicks = []
      globals.document.addEventListener('click', () => globals.__clicks.push('click'), true)
    })
  }

  function askRef(state: ScreenState): string {
    const ask = state.elements.find((element) => element.name === 'Ask a name')
    if (ask?.ref === undefined) throw new Error('the observation holds no Ask a name button')
    return ask.ref
  }

  // The reused default context is reset in place, and the service's own page stays open in it.
  const contextKinds: RemoteKind[] = [
    'a CDP browser in a new context',
    'a CDP browser in its reused default context',
  ]

  it.each(contextKinds)(
    'on %s refuses a ref from before the attempt as a new document, and the new page receives no click',
    async (kind) => {
      const { remote } = await sceneOn(kind)
      const adapter = await connected(remote)
      const held = askRef(await adapter.observe())

      expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })
      await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/') })
      const fresh = pageOf(adapter)
      await recordClicks(fresh)
      const result = await adapter.execute({ type: 'click', ref: held } as never)

      expect(result.success).toBe(false)
      expect(readBindingOutcomeMeta(result)).toEqual({
        outcome: 'stale-observation',
        ref: held,
        inputSent: false,
      })
      expect(await fresh.evaluate(() => (globalThis as unknown as PageGlobals).__clicks)).toEqual(
        [],
      )
    },
    CELL_TIMEOUT_MS,
  )

  it.each(contextKinds)(
    'on %s numbers every element of the first observation after the attempt above every ref issued before it',
    async (kind) => {
      const { remote } = await sceneOn(kind)
      const adapter = await connected(remote)
      const before = refsOf(await adapter.observe())

      expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })
      await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/') })
      const after = refsOf(await adapter.observe())

      expect(before.length).toBeGreaterThan(0)
      expect(after).toHaveLength(before.length)
      expect(Math.min(...after.map(numberOf))).toBeGreaterThan(Math.max(...before.map(numberOf)))
    },
    CELL_TIMEOUT_MS,
  )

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

  it.each(kinds)(
    'on %s whose session the service ended opens one new session and starts on it',
    async (kind) => {
      const { remote, proxy } = await sceneOn(kind)
      const adapter = await connected(remote)
      const browser = browserOf(adapter)
      await leaveDraft(pageOf(adapter))
      proxy.endSessions()
      await vi.waitFor(() => expect(adapter.isBrowserDisconnected).toBe(true))
      const beforeSessionReplaced = vi.fn(async () => undefined)

      const result = await adapter.startFreshAttempt({ beforeSessionReplaced })

      expect(result).toEqual({ ok: true, sessionReplaced: true })
      expect(beforeSessionReplaced).toHaveBeenCalledTimes(1)
      expect(proxy.sessions()).toBe(2)
      expect(adapter.isBrowserDisconnected).toBe(false)
      expect(browserOf(adapter)).not.toBe(browser)
      await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/') })
      expect((await adapter.observe()).url).toBe(pages.url('/'))
      expect(await readDraft(pageOf(adapter))).toBeNull()
      const scheme = new URL(remote.url).protocol
      expect(adapter.placeEvidence).toMatchObject({
        place: 'remote',
        name: 'grid',
        protocol: remote.protocol,
        origin: `${scheme}//127.0.0.1:${String(proxy.port)}`,
      })
      expect(proxy.sessions()).toBe(2)
    },
    CELL_TIMEOUT_MS,
  )

  it('asks a remote that went silent for one new session and answers a typed failure within its connect timeout', async () => {
    const scene = await sceneOn('a Playwright server')
    const { proxy } = scene
    const remote = { ...scene.remote, connectTimeoutMs: SILENT_CONNECT_TIMEOUT_MS }
    const adapter = await connected(remote)
    proxy.blackhole()

    const startedAt = Date.now()
    const result = await adapter.startFreshAttempt()

    expect(Date.now() - startedAt).toBeLessThan(
      3 * REMOTE_CLEANUP_BOUND_MS + SILENT_CONNECT_TIMEOUT_MS,
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(InfrastructureOutcomeSchema.parse(result.outcome)).toEqual(result.outcome)
    expect(result.outcome).toEqual({
      cause: 'remote-refused',
      message: `Remote ${remoteLabel(remote)} did not connect within 5s. Raise its connectTimeout or check the service.`,
      remote: { name: 'grid', protocol: 'playwright', origin: `ws://127.0.0.1:${String(proxy.port)}` },
    })
    expect(result.outcome.message).not.toContain(new URL(remote.url).pathname)
    expect(proxy.sessions()).toBe(2)
  }, CELL_TIMEOUT_MS)

  it('answers that the remote refused, and remembers it for the run, when the remote browser went away', async () => {
    const { remote, proxy, cdp } = await sceneOn('a CDP browser in a new context')
    const refusalMemory = createRemoteRefusalMemory()
    const adapter = await connected(remote, { refusalMemory })
    await cdp!.close()
    await vi.waitFor(() => expect(adapter.isBrowserDisconnected).toBe(true))
    const beforeSessionReplaced = vi.fn(async () => undefined)

    const result = await adapter.startFreshAttempt({ beforeSessionReplaced })

    expect(result).toEqual({
      ok: false,
      outcome: {
        cause: 'remote-refused',
        message: `Remote ${remoteLabel(remote)} did not answer. Check its url and that the service is running.`,
        remote: { name: 'grid', protocol: 'cdp', origin: `http://127.0.0.1:${String(proxy.port)}` },
      },
    })
    expect(beforeSessionReplaced).toHaveBeenCalledTimes(1)
    expect(refusalMemory.refusalFor('grid')?.kind).toBe('unreachable')
    expect(proxy.sessions()).toBe(1)
    expect(adapter.getPage()).toBeNull()
    await adapter.cleanup()
  }, CELL_TIMEOUT_MS)

  it('answers that no session could be had, naming the remote, when the new session opens no context', async () => {
    const { remote, proxy } = await sceneOn('a Playwright server')
    const adapter = await connected(remote)
    const connect = chromium.connect.bind(chromium)
    const replacements: Browser[] = []
    vi.spyOn(chromium, 'connect').mockImplementation(async (...args) => {
      const browser = await connect(...args)
      replacements.push(browser)
      vi.spyOn(browser, 'newContext').mockRejectedValue(
        new Error(`newContext refused by ${remote.url}?token=made-up`),
      )
      return browser
    })
    proxy.endSessions()
    await vi.waitFor(() => expect(adapter.isBrowserDisconnected).toBe(true))

    const result = await adapter.startFreshAttempt()

    expect(result).toEqual({
      ok: false,
      outcome: {
        cause: 'session-unavailable',
        message: `No browser could be started for this attempt. The session on remote ${remoteLabel(remote)} is gone, and no new session could be had for this attempt.`,
        remote: { name: 'grid', protocol: 'playwright', origin: `ws://127.0.0.1:${String(proxy.port)}` },
      },
    })
    expect(replacements).toHaveLength(1)
    expect(replacements[0]?.isConnected()).toBe(false)
    expect(proxy.sessions()).toBe(2)
    expect(adapter.getPage()).toBeNull()
    await adapter.cleanup()
  }, CELL_TIMEOUT_MS)

  it('names a refused remote with no path, query or credential in the message or the remote part', async () => {
    const server = await startPlaywrightServer()
    opened.push(() => server.close())
    const upstream = new URL(server.wsEndpoint)
    const proxy = await startCountingProxy(Number(upstream.port))
    opened.push(() => proxy.close())
    const remote: RemoteBrowserConfig = {
      name: 'grid',
      protocol: 'playwright',
      url: `ws://127.0.0.1:${String(proxy.port)}${upstream.pathname}`,
      headers: { Authorization: 'Bearer {{secret:PW_TOKEN}}' },
      query: { token: '{{secret:GRID_KEY}}' },
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
    }
    const secrets = new SecretStore([
      ['GRID_KEY', GRID_KEY],
      ['PW_TOKEN', PW_TOKEN],
    ])
    const adapter = await connected(remote, { connectionSecrets: secrets })
    proxy.endSessions()
    await proxy.close()
    await vi.waitFor(() => expect(adapter.isBrowserDisconnected).toBe(true))

    const result = await adapter.startFreshAttempt()

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.outcome.cause).toBe('remote-refused')
    expect(result.outcome.remote).toEqual({
      name: 'grid',
      protocol: 'playwright',
      origin: `ws://127.0.0.1:${String(proxy.port)}`,
    })
    const carried = `${result.outcome.message}\n${JSON.stringify(result.outcome.remote)}`
    for (const hidden of [
      upstream.pathname,
      'token',
      GRID_KEY,
      encodeURIComponent(GRID_KEY),
      PW_TOKEN,
      'Bearer',
      '?',
    ]) {
      expect(carried).not.toContain(hidden)
    }
  }, CELL_TIMEOUT_MS)

  it('gives a new context on a live session as long as the first open had, and keeps the session', async () => {
    const { remote, proxy } = await sceneOn('a Playwright server')
    const adapter = await connected(remote)
    const browser = browserOf(adapter)
    const newContext = browser.newContext.bind(browser)
    vi.spyOn(browser, 'newContext').mockImplementation(async (options) => {
      await new Promise((settle) => setTimeout(settle, SLOW_CONTEXT_OPEN_MS))
      return newContext(options)
    })

    expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })

    expect(browserOf(adapter)).toBe(browser)
    expect(proxy.sessions()).toBe(1)
  }, CELL_TIMEOUT_MS)

  // Closing a reused default context drops the service's whole connection, so it is reset in
  // place. The stated limit: the HTTP cache and service workers are not reset.
  it('resets a reused default context in place, never closes it, and leaves the service page open', async () => {
    const { remote, proxy, servicePage } = await sceneOn('a CDP browser in its reused default context')
    const adapter = await connected(remote)
    const page = pageOf(adapter)
    const context = page.context()
    const service = context.pages().find((open) => open.url() === servicePage)
    if (service === undefined) throw new Error('the service page is not in the reused context')
    let closed = false
    context.on('close', () => {
      closed = true
    })
    const beforeSessionReplaced = vi.fn(async () => undefined)

    expect(await adapter.startFreshAttempt({ beforeSessionReplaced })).toEqual({
      ok: true,
      sessionReplaced: false,
    })

    const fresh = pageOf(adapter)
    expect(fresh.context()).toBe(context)
    expect(closed).toBe(false)
    expect(page.isClosed()).toBe(true)
    expect(fresh).not.toBe(page)
    expect(fresh.isClosed()).toBe(false)
    expect(service.isClosed()).toBe(false)
    expect(service.url()).toBe(servicePage)
    expect(context.pages()).toEqual(expect.arrayContaining([service, fresh]))
    expect(context.pages()).toHaveLength(2)
    expect(adapter.isBrowserDisconnected).toBe(false)
    expect(beforeSessionReplaced).not.toHaveBeenCalled()
    await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/') })
    expect(proxy.sessions()).toBe(1)
  }, CELL_TIMEOUT_MS)

  it('on a reused default context with no saved login drops the cookies and storage of the failed attempt', async () => {
    const { remote } = await sceneOn('a CDP browser in its reused default context')
    const adapter = await connected(remote)
    const origin = new URL(pages.url('/')).origin
    await act(adapter, { type: 'setCookies', cookies: [{ name: 'cart', value: 'three-items' }] })
    await leaveDraft(pageOf(adapter))
    expect(cookieNames(await pageOf(adapter).context().cookies(origin))).toEqual(['cart'])

    expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })

    await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/') })
    const fresh = pageOf(adapter)
    expect(cookieNames(await fresh.context().cookies(origin))).toEqual([])
    expect(await readDraft(fresh)).toBeNull()
  }, CELL_TIMEOUT_MS)

  it('on a reused default context applies the saved login again and drops a cookie the failed attempt added', async () => {
    const storageStatePath = join(folder, 'saved-login.json')
    await writeFile(storageStatePath, JSON.stringify({
      cookies: [{
        name: 'saved-session',
        value: 'made-up-saved-value',
        domain: 'localhost',
        path: '/',
        expires: -1,
        httpOnly: false,
        secure: false,
        sameSite: 'Lax',
      }],
      origins: [],
    }))
    const { remote } = await sceneOn('a CDP browser in its reused default context')
    const adapter = await connected(remote, {}, {
      authState: {
        version: 2,
        kind: 'web',
        targetName: 'made-up-target',
        stateName: 'made-up-state',
        capturedAt: '2026-01-01T00:00:00.000Z',
        storageStatePath,
      },
    })
    const origin = new URL(pages.url('/')).origin
    const context = pageOf(adapter).context()
    expect(cookieNames(await context.cookies(origin))).toEqual(['saved-session'])
    await context.clearCookies({ name: 'saved-session' })
    await context.addCookies([{ name: 'cart', value: 'made-up-cart-value', url: origin }])

    expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })

    expect(pageOf(adapter).context()).toBe(context)
    expect(cookieNames(await context.cookies(origin))).toEqual(['saved-session'])
  }, CELL_TIMEOUT_MS)

  it('on a reused default context a route and offline mode do not act after the fresh attempt', async () => {
    const { remote } = await sceneOn('a CDP browser in its reused default context')
    const adapter = await connected(remote)
    await act(adapter, { type: 'route', urlPattern: '**/api/greeting*', body: MOCKED_GREETING })
    expect(await readGreeting(pageOf(adapter))).toBe(MOCKED_GREETING)
    await act(adapter, { type: 'networkState', mode: 'offline' })

    expect(await adapter.startFreshAttempt()).toEqual({ ok: true, sessionReplaced: false })

    // The greeting comes from the site only when the route is gone and the context is online.
    await act(adapter, { type: 'navigate', to: 'url', url: pages.url('/') })
    expect(await readGreeting(pageOf(adapter))).toBe(SITE_GREETING)
  }, CELL_TIMEOUT_MS)
})
