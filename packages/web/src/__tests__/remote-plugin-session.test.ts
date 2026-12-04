import { chromium } from 'playwright-core'
import type { Browser } from 'playwright-core'
import {
  createRemoteRefusalMemory,
  createRemoteSessionRegistry,
  MIN_PLUGIN_CONNECT_MS,
  RemoteRefusalError,
} from '@vostride/agent-qa-runner'
import type {
  RemoteLease,
  RemoteLeaseAnswer,
  RemoteLeaseEnded,
  RemoteLeaseRequest,
  RemoteLeaseSource,
  RemotePluginBrowserConfig,
  RemoteSessionRegistry,
} from '@vostride/agent-qa-runner'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

import { WebPlatformAdapter } from '../adapter.js'
import type { WebPlatformAdapterOptions } from '../adapter.js'
import {
  freePort,
  startPlaywrightServer,
  startSilentSocket,
  startStatusServer,
} from './fixtures/remote-browsers.js'

const teardowns: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const teardown of teardowns.splice(0).reverse()) await teardown()
})

interface FakeLeases {
  readonly source: RemoteLeaseSource
  readonly requests: RemoteLeaseRequest[]
  readonly release: Mock<() => Promise<void>>
  readonly started: Mock<RemoteLease['started']>
  readonly leases: RemoteLease[]
  readonly listeners: Set<(ended: RemoteLeaseEnded) => void>
  end(ended: RemoteLeaseEnded): void
}

// A timer can fire a millisecond before the clock the adapter reads has moved by its delay.
async function clockMovedBy(ms: number): Promise<void> {
  const until = Date.now() + ms
  while (Date.now() < until) await new Promise((wait) => setTimeout(wait, until - Date.now()))
}

// With sessions, each lease registers its own release there once, as the run's plugin host does.
function fakeLeases(
  answer: RemoteLeaseAnswer,
  delayMs = 0,
  sessions?: RemoteSessionRegistry,
): FakeLeases {
  const requests: RemoteLeaseRequest[] = []
  const leases: RemoteLease[] = []
  const release = vi.fn<() => Promise<void>>(() => Promise.resolve())
  const started = vi.fn<RemoteLease['started']>(() => Promise.resolve({}))
  const listeners = new Set<(ended: RemoteLeaseEnded) => void>()
  const source: RemoteLeaseSource = {
    async acquire(request) {
      requests.push(request)
      if (delayMs > 0) await clockMovedBy(delayMs)
      let releasing: Promise<void> | undefined
      const releaseOnce = () => (releasing ??= release())
      const lease: RemoteLease = {
        connection: answer,
        plugin: {
          entry: 'lab',
          path: './tools/lab',
          version: '1.0.0',
          protocol: 1,
          origin: 'path',
        },
        started,
        end: () => Promise.resolve(),
        beforeRelease: () => undefined,
        release: releaseOnce,
        onEnded(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
      }
      leases.push(lease)
      sessions?.register(releaseOnce)
      return lease
    },
  }
  const end = (ended: RemoteLeaseEnded) => {
    for (const listener of [...listeners]) listener(ended)
  }
  return { source, requests, release, started, leases, listeners, end }
}

function pluginRemote(connectTimeoutMs = 30_000): RemotePluginBrowserConfig {
  return { name: 'lab-chrome', plugin: { entry: 'lab' }, connectTimeoutMs }
}

async function setupOn(
  remote: RemotePluginBrowserConfig,
  options: WebPlatformAdapterOptions,
): Promise<WebPlatformAdapter> {
  const adapter = new WebPlatformAdapter(options)
  teardowns.push(() => adapter.cleanup())
  await adapter.setup({ platform: 'web', browser: { name: 'chromium', remote } })
  return adapter
}

async function refusalOf(
  remote: RemotePluginBrowserConfig,
  options: WebPlatformAdapterOptions,
): Promise<RemoteRefusalError> {
  const error = await setupOn(remote, options).then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(error).toBeInstanceOf(RemoteRefusalError)
  return error as RemoteRefusalError
}

// Playwright's connect has an overload whose second argument holds the timeout.
function connectTimeout(call: readonly unknown[] | undefined): number | undefined {
  return (call?.[1] as { timeout?: number } | undefined)?.timeout
}

async function closedAnswer(): Promise<{ answer: RemoteLeaseAnswer; port: number }> {
  const port = await freePort()
  return { answer: { protocol: 'playwright', url: `ws://127.0.0.1:${String(port)}/lab` }, port }
}

describe("a plugin remote's leased session", () => {
  it('releases the lease once when the answered server does not take the connect', async () => {
    const { answer, port } = await closedAnswer()
    const leases = fakeLeases(answer)
    const adapter = new WebPlatformAdapter({ pluginSessions: leases.source })

    const error = await adapter
      .setup({ platform: 'web', browser: { name: 'chromium', remote: pluginRemote() } })
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      )

    expect(error).toBeInstanceOf(RemoteRefusalError)
    expect((error as RemoteRefusalError).kind).toBe('unreachable')
    expect((error as RemoteRefusalError).message).toBe(
      "Remote lab-chrome (plugin lab) did not answer at the endpoint its plugin gave. Check plugin entry lab's options and that the service is running.",
    )
    expect((error as RemoteRefusalError).message).not.toContain(String(port))
    expect(leases.release).toHaveBeenCalledTimes(1)
    await adapter.cleanup()
    expect(leases.release).toHaveBeenCalledTimes(1)
    expect(leases.started).not.toHaveBeenCalled()
  })

  it("points a refused credential at the plugin entry's options and the remote's settings", async () => {
    const server = await startStatusServer(401, 'refused')
    teardowns.push(() => server.close())
    const leases = fakeLeases({
      protocol: 'playwright',
      url: `ws://127.0.0.1:${String(server.port)}/`,
    })

    const error = await refusalOf(pluginRemote(), { pluginSessions: leases.source })

    expect(error.kind).toBe('auth')
    expect(error.message).toBe(
      "Remote lab-chrome (plugin lab) refused the credentials its plugin answered with. Check plugin entry lab's options and the remote's settings.",
    )
    expect(leases.release).toHaveBeenCalledTimes(1)
  })

  it("names the remote's whole connectTimeout when the connect after the acquire times out", async () => {
    const silent = await startSilentSocket()
    teardowns.push(() => silent.close())
    const answer: RemoteLeaseAnswer = {
      protocol: 'playwright',
      url: `ws://127.0.0.1:${String(silent.port)}/`,
    }

    const error = await refusalOf(pluginRemote(2_000), {
      pluginSessions: fakeLeases(answer, 300).source,
    })

    expect(error.kind).toBe('timeout')
    expect(error.message).toBe(
      'Remote lab-chrome (plugin lab) did not connect within 2s. Raise its connectTimeout or check the service.',
    )
  })

  it('asks the plugin for a web session with the deadline the remote allows', async () => {
    const { answer } = await closedAnswer()
    const leases = fakeLeases(answer)

    await refusalOf({ ...pluginRemote(4_000), context: 'new' }, { pluginSessions: leases.source })

    expect(leases.requests).toEqual([
      {
        remote: 'lab-chrome',
        plugin: { entry: 'lab' },
        deadlineMs: 4_000,
        session: { platform: 'web', engine: 'chromium', context: 'new' },
      },
    ])
  })

  it("leaves the connect only what the acquire did not spend of the remote's budget", async () => {
    const { answer } = await closedAnswer()
    const connect = vi.spyOn(chromium, 'connect')

    await refusalOf(pluginRemote(3_000), { pluginSessions: fakeLeases(answer, 300).source })

    const timeout = connectTimeout(connect.mock.calls[0])
    expect(timeout).toBeLessThanOrEqual(2_700)
    expect(timeout).toBeGreaterThan(2_000)
  })

  it('still gives the connect a floor when the acquire spent nearly all of the budget', async () => {
    const { answer } = await closedAnswer()
    const connect = vi.spyOn(chromium, 'connect')

    await refusalOf(pluginRemote(1_000), { pluginSessions: fakeLeases(answer, 300).source })

    const timeout = connectTimeout(connect.mock.calls[0])
    expect(timeout).toBe(MIN_PLUGIN_CONNECT_MS)
  })

  it('closes the browser and releases the lease once when the session registry releases both', async () => {
    const server = await startPlaywrightServer()
    teardowns.push(() => server.close())
    const sessions = createRemoteSessionRegistry()
    const leases = fakeLeases({ protocol: 'playwright', url: server.wsEndpoint }, 0, sessions)
    const connect = chromium.connect.bind(chromium)
    let browser: Browser | undefined
    vi.spyOn(chromium, 'connect').mockImplementation(async (...args) => {
      browser = await connect(...args)
      return browser
    })

    const adapter = await setupOn(pluginRemote(), { pluginSessions: leases.source, sessions })

    expect(adapter.remoteLease).toBe(leases.leases[0])
    expect(leases.started).toHaveBeenCalledTimes(1)
    expect(adapter.placeEvidence).toMatchObject({ place: 'remote', name: 'lab-chrome' })
    await sessions.releaseAll(2_000)
    expect(browser?.isConnected()).toBe(false)
    expect(leases.release).toHaveBeenCalledTimes(1)

    await adapter.cleanup()
    expect(leases.release).toHaveBeenCalledTimes(1)
    expect(adapter.remoteLease).toBeUndefined()
  })

  it('releases the lease after the browser closes at cleanup', async () => {
    const server = await startPlaywrightServer()
    teardowns.push(() => server.close())
    const leases = fakeLeases({ protocol: 'playwright', url: server.wsEndpoint })
    let connectedAtRelease: boolean | undefined
    let browser: Browser | undefined
    const connect = chromium.connect.bind(chromium)
    vi.spyOn(chromium, 'connect').mockImplementation(async (...args) => {
      browser = await connect(...args)
      return browser
    })
    leases.release.mockImplementation(() => {
      connectedAtRelease = browser?.isConnected()
      return Promise.resolve()
    })

    const adapter = await setupOn(pluginRemote(), { pluginSessions: leases.source })
    await adapter.cleanup()

    expect(leases.release).toHaveBeenCalledTimes(1)
    expect(connectedAtRelease).toBe(false)
  })

  it('after its session ended runs the hook, releases the old lease, then acquires one new lease', async () => {
    const server = await startPlaywrightServer()
    teardowns.push(() => server.close())
    const leases = fakeLeases({ protocol: 'playwright', url: server.wsEndpoint })
    const calls: string[] = []
    const source: RemoteLeaseSource = {
      acquire(request) {
        calls.push('acquire')
        return leases.source.acquire(request)
      },
    }
    leases.release.mockImplementation(() => {
      calls.push('release')
      return Promise.resolve()
    })
    const adapter = await setupOn(pluginRemote(), { pluginSessions: source })
    const first = leases.leases[0]
    calls.splice(0)
    const message = 'Remote lab-chrome: plugin entry lab stopped unexpectedly.'
    leases.end({ kind: 'lost', message })
    expect(adapter.isBrowserDisconnected).toBe(true)
    let leaseAtHook: RemoteLease | undefined
    const beforeSessionReplaced = vi.fn(() => {
      calls.push('beforeSessionReplaced')
      leaseAtHook = adapter.remoteLease
      return Promise.resolve()
    })

    const result = await adapter.startFreshAttempt({ beforeSessionReplaced })

    expect(result).toEqual({ ok: true, sessionReplaced: true })
    expect(calls).toEqual(['beforeSessionReplaced', 'release', 'acquire'])
    expect(leaseAtHook).toBe(first)
    expect(leases.leases).toHaveLength(2)
    expect(adapter.remoteLease).toBe(leases.leases[1])
    expect(leases.started).toHaveBeenCalledTimes(2)
    expect(adapter.isBrowserDisconnected).toBe(false)
    expect(leases.listeners.size).toBe(1)
    const step = await adapter.execute({ type: 'navigate', to: 'url', url: 'about:blank' })
    expect(step.success).toBe(true)

    leases.end({ kind: 'lost', message })
    expect(adapter.isBrowserDisconnected).toBe(true)
    await adapter.cleanup()
    expect(leases.release).toHaveBeenCalledTimes(2)
  })

  it('answers that the remote refused when the new acquire is refused, asks once and releases nothing twice', async () => {
    const server = await startPlaywrightServer()
    teardowns.push(() => server.close())
    const leases = fakeLeases({ protocol: 'playwright', url: server.wsEndpoint })
    let asked = 0
    const acquire = vi.fn<RemoteLeaseSource['acquire']>((request) => {
      asked += 1
      if (asked === 1) return leases.source.acquire(request)
      return Promise.reject(
        new RemoteRefusalError('Remote lab-chrome: no free session.', {
          remote: 'lab-chrome',
          kind: 'capacity',
        }),
      )
    })
    const refusalMemory = createRemoteRefusalMemory()
    const adapter = await setupOn(pluginRemote(), { pluginSessions: { acquire }, refusalMemory })
    leases.end({
      kind: 'lost',
      message: 'Remote lab-chrome: plugin entry lab stopped unexpectedly.',
    })

    const result = await adapter.startFreshAttempt()

    expect(result).toEqual({
      ok: false,
      outcome: {
        cause: 'remote-refused',
        message: 'Remote lab-chrome: no free session.',
        remote: {
          name: 'lab-chrome',
          protocol: 'playwright',
          origin: `ws://127.0.0.1:${new URL(server.wsEndpoint).port}`,
        },
      },
    })
    expect(acquire).toHaveBeenCalledTimes(2)
    expect(refusalMemory.refusalFor('lab-chrome')?.kind).toBe('capacity')
    expect(leases.release).toHaveBeenCalledTimes(1)
    expect(adapter.remoteLease).toBeUndefined()
    await adapter.cleanup()
    expect(leases.release).toHaveBeenCalledTimes(1)
  })

  it('on a live session neither runs the hook nor asks the lease source again', async () => {
    const server = await startPlaywrightServer()
    teardowns.push(() => server.close())
    const leases = fakeLeases({ protocol: 'playwright', url: server.wsEndpoint })
    const adapter = await setupOn(pluginRemote(), { pluginSessions: leases.source })
    const beforeSessionReplaced = vi.fn(() => Promise.resolve())

    const result = await adapter.startFreshAttempt({ beforeSessionReplaced })

    expect(result).toEqual({ ok: true, sessionReplaced: false })
    expect(beforeSessionReplaced).not.toHaveBeenCalled()
    expect(leases.requests).toHaveLength(1)
    expect(leases.release).not.toHaveBeenCalled()
    expect(adapter.remoteLease).toBe(leases.leases[0])
  })

  it('ends the test as lost, naming the remote, when the plugin that leased it stops', async () => {
    const server = await startPlaywrightServer()
    teardowns.push(() => server.close())
    const leases = fakeLeases({ protocol: 'playwright', url: server.wsEndpoint })
    const connect = vi.spyOn(chromium, 'connect')
    const adapter = await setupOn(pluginRemote(), { pluginSessions: leases.source })
    const browser = (await connect.mock.results[0]?.value) as Browser
    expect(adapter.isBrowserDisconnected).toBe(false)
    expect(leases.listeners.size).toBe(1)

    const message = 'Remote lab-chrome: plugin entry lab stopped unexpectedly.'
    leases.end({ kind: 'lost', message })

    expect(adapter.isBrowserDisconnected).toBe(true)
    expect(adapter.disconnectSummary).toBe(message)
    expect(adapter.placeEvidence).toMatchObject({
      place: 'remote',
      name: 'lab-chrome',
      failureKind: 'lost',
    })
    await vi.waitFor(() => expect(browser.isConnected()).toBe(false))
    await adapter.settleDisconnect()
    expect(adapter.disconnectSummary).toBe(message)
    const step = await adapter.execute({ type: 'navigate', to: 'url', url: 'about:blank' }).then(
      (result) => result.success,
      () => false,
    )
    expect(step).toBe(false)

    await adapter.cleanup()
    expect(leases.listeners.size).toBe(0)
    expect(leases.release).toHaveBeenCalledTimes(1)
  })

  it('refuses a remote whose plugin had no free session from memory, without asking again', async () => {
    const acquire = vi.fn<RemoteLeaseSource['acquire']>(() =>
      Promise.reject(
        new RemoteRefusalError('Remote lab-chrome: no free session.', {
          remote: 'lab-chrome',
          kind: 'capacity',
        }),
      ),
    )
    const options = { pluginSessions: { acquire }, refusalMemory: createRemoteRefusalMemory() }

    const first = await refusalOf(pluginRemote(), options)
    const second = await refusalOf(pluginRemote(), options)

    for (const error of [first, second]) {
      expect(error.kind).toBe('capacity')
      expect(error.message).toBe('Remote lab-chrome: no free session.')
    }
    expect(acquire).toHaveBeenCalledTimes(1)
  })
})
