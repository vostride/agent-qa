import { addAbortListener } from 'node:events'
import { setTimeout } from 'node:timers/promises'
import { AppPath, FormFields, type Step } from '@vostride/protocol/cases'
import { withoutTime } from '@vostride/protocol/worker'
import { chromium, type Browser, type BrowserContext, type Request as BrowserRequest } from 'playwright-core'
import { activity, isWrite, type Exchange, type Options } from './activity.ts'
import { readPage } from './look.ts'
import { interceptInput, saveScroll } from './page/controls.ts'
import { privateFields, readFields } from './page/fields.ts'
import { focused } from './page/input.ts'
import { fontsLoading } from './page/settled.ts'

export type { PageNode } from './look.ts'

type Settings = {
  address: string
  proxy: string
  signIn?: string
  javaScript?: boolean
  signal: AbortSignal
}
type Request = Pick<Extract<Step, { do: 'request' }>, 'method' | 'path' | 'body' | 'form'>
type Failure =
  | { kind: 'response' | 'refused'; path: string; status: number; document?: true }
  | { kind: 'request'; path: string }
  | { kind: 'blocked'; origin: string }

export type Look = Awaited<ReturnType<typeof readPage>> & {
  path: string
  documentNumber?: number
  recoveries?: number
  status?: number
  notLoaded: Failure[]
  scriptErrors: string[]
}

function resourceFailure(url: URL, method: string, status: number): Failure {
  const kind = status < 500 && isWrite(method) ? 'refused' : 'response'
  return { kind, path: pathOf(url), status }
}

export function pageState({ path, documentNumber, status, empty, scriptErrors, notLoaded }: Look,
  requests = new Map<BrowserRequest, Exchange>(), twice = false) {
  // Opening a new page clears the previous page’s errors. Keep a held reply with its action
  // and a failed save with the double click even when the other save opens the next page.
  const errors = requests.entries().flatMap(([request, { held, status }]) => {
    if (held && held.status >= 400) return [resourceFailure(new URL(request.url()), request.method(), held.status)]
    if (twice && status && status >= 500 && isWrite(request.method()) && !request.isNavigationRequest()) {
      return [resourceFailure(new URL(request.url()), request.method(), status)]
    }
    return []
  }).toArray()
  if (errors.length) notLoaded = new Map([...notLoaded, ...errors].map(f => [JSON.stringify(f), f])).values().toArray()
  return { path, documentNumber, status, empty, scriptErrors, notLoaded }
}

export async function start(signal: AbortSignal) {
  signal.throwIfAborted()
  const browser = await chromium.launch({ headless: true, args: [
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    // Chromium draws what is out of view on a thread of the lowest priority, and a page waits for what it has begun.
    // A busy Mac can let such a thread stand still for most of a minute.
    '--disable-best-effort-tasks',
  ] })
  if (signal.aborted) {
    await browser.close()
    signal.throwIfAborted()
  }
  const stop = () => void browser.close()
  signal.addEventListener('abort', stop, { once: true })
  browser.once('disconnected', () => signal.removeEventListener('abort', stop))
  return browser
}

function allowed(url: URL, origin: string) {
  return url.protocol === 'http:' && url.origin === origin && !url.username && !url.password
}

function appURL(path: string, origin: string) {
  const url = URL.parse(path, origin)
  if (!AppPath.safeParse(path).success || !url || !allowed(url, origin)) {
    throw new Error('Expected a path in this app')
  }
  return url.href
}

function pathOf(url: URL) {
  return url.pathname + url.search + url.hash
}

const errorNames = new Set(['AggregateError', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError'])

async function newTab(context: BrowserContext, origin: string, javaScript: boolean, signal: AbortSignal) {
  // Playwright never settles this call if the context closes before the page is there.
  const { promise: closed, reject } = Promise.withResolvers<never>()
  using _ = addAbortListener(signal, () => reject(signal.reason))
  const page = await Promise.race([context.newPage(), closed])
  // An empty text is no secret, and neither is one that was also typed where everybody can read it.
  const typed = { open: new Set(['']), hidden: new Set<string>(), withheld: new Set<string>() }
  const failures = new Map<string, Failure>()
  const errors = new Set<string>()
  const failed = (failure: Failure) => failures.set(JSON.stringify(failure), failure)
  // Keep the failure as evidence even if a retry later fills in the table.
  const unresolved = new Set<string>()
  const retries = new WeakSet<BrowserRequest>()
  let recoveries = 0
  function resource(request: BrowserRequest, failure?: Failure) {
    if (failure) failed(failure)
    if (failure?.kind === 'refused' || !failure && !unresolved.size) return
    // A retry can succeed directly after the original request redirected to a sign-in page.
    for (let hop: BrowserRequest | null = request; hop; hop = hop.redirectedFrom()) {
      const url = new URL(hop.url())
      if (!allowed(url, origin)) continue
      const key = hop.method() + ' ' + withoutTime(pathOf(url))
      if (failure) unresolved.add(key)
      else if (unresolved.delete(key) && !retries.has(request)) {
        retries.add(request)
        recoveries++
      }
    }
  }

  let visits = 0
  let documentNumber = 0
  let failing = false
  let status: number | undefined
  let navigation: { url: string; kind: 'response' | 'refused'; status: number } | undefined

  // Playwright routes only the first request of a redirect chain, and any route switches off the
  // cache that Back uses. Let Chromium perform the redirect, preserving its history, cookies and
  // method, but check every hop.
  const session = await context.newCDPSession(page)
  let documentId = ''
  let main = ''
  let submissions = 0
  let submittingGet = false
  let getForm: BrowserRequest | undefined
  let popups = 0
  // Playwright's popup event can arrive only after the new tab's first response.
  session.on('Page.windowOpen', () => popups++)
  session.on('Page.frameNavigated', ({ frame }) => {
    if (frame.parentId) return
    main = frame.id
    documentId = frame.loaderId
  })
  session.on('Page.frameRequestedNavigation', ({ frameId, reason }) => {
    if (frameId === main && (reason === 'formSubmissionGet' || reason === 'formSubmissionPost')) submissions++
  })
  // Chromium sends a submitted form a moment later, and the page can jump to a fragment before that.
  // The form's request comes between these two events, unless a fragment or a router takes over.
  session.on('Page.frameScheduledNavigation', ({ frameId, reason }) => {
    if (frameId === main) submittingGet = reason === 'formSubmissionGet'
  })
  session.on('Page.frameClearedScheduledNavigation', ({ frameId }) => {
    if (frameId === main) submittingGet = false
  })
  await session.send('Page.enable')
  main = (await session.send('Page.getFrameTree')).frameTree.frame.id
  const network = activity(page, session, javaScript, signal)
  session.on('Fetch.requestPaused', event => {
    const { requestId, request, networkId, resourceType, frameId, responseStatusCode, responseErrorReason } = event
    const url = new URL(request.url)
    if (!allowed(url, origin)) {
      void session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {})
      return
    }
    let interceptResponse = false
    if (networkId && frameId === main && (resourceType === 'XHR' || resourceType === 'Fetch')) {
      if (!responseStatusCode && !responseErrorReason) interceptResponse = network.intercept(requestId, request.method + ' ' + request.url)
      else if (responseStatusCode && !responseErrorReason) {
        const redirect = [301, 302, 303, 307, 308].includes(responseStatusCode) &&
          event.responseHeaders?.some(header => header.name.toLowerCase() === 'location')
        const sized = event.responseHeaders?.some(header => header.name.toLowerCase() === 'content-length')
        if (!redirect && network.pause(requestId, responseStatusCode, !!sized)) return
      }
    }
    // The tab or request can disappear while paused.
    void session.send('Fetch.continueRequest', { requestId, interceptResponse }).catch(() => {})
  })
  await session.send('Fetch.enable')
  const live = origin.replace('http', 'ws')
  await page.routeWebSocket(url => url.origin !== live, socket => {
    failed({ kind: 'blocked', origin: new URL(socket.url()).origin })
    return socket.close()
  })
  // A GET form and a direct visit can request exactly the same address.
  page.on('request', request => {
    if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return
    getForm = submittingGet || (getForm && request.redirectedFrom() === getForm) ? request : undefined
    submittingGet = false
  })
  page.on('response', response => {
    const request = response.request()
    const code = response.status()
    const url = new URL(response.url())
    // Whoever sends something gets a refusal as the answer. Nothing of the page is missing because of it.
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      const kind = code < 500 && (isWrite(request.method()) || request === getForm) ? 'refused' : 'response'
      navigation = { url: response.url(), kind, status: code }
    } else if (code >= 400 && allowed(url, origin)) {
      resource(request, resourceFailure(url, request.method(), code))
    } else if (response.ok() || code === 304) {
      // After a 304 a page can show the copy it kept.
      resource(request)
    }
  })
  // A download or a 204 gets a navigation response but leaves the current document in place.
  page.on('framenavigated', frame => {
    if (frame !== page.mainFrame()) return
    visits++
    failing = false
    if (!navigation || navigation.url !== frame.url().split('#')[0]) return
    const { kind } = navigation
    status = navigation.status
    navigation = undefined
    // A fragment change is a visit, but the same document still owns its failed requests.
    documentNumber++
    failures.clear()
    unresolved.clear()
    errors.clear()
    if (status >= 400) failed({ kind, path: pathOf(new URL(frame.url())), status, document: true })
  })
  page.on('requestfailed', request => {
    const url = new URL(request.url())
    const aborted = request.failure()?.errorText === 'net::ERR_ABORTED'
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) failing = !aborted
    if (request.isNavigationRequest() && navigation?.url === request.url()) navigation = undefined
    if (!allowed(url, origin)) resource(request, { kind: 'blocked', origin: url.origin })
    else if (!aborted) {
      // A broken transfer can follow a 200. A page that cancels a stream may have used it already.
      if (retries.delete(request)) recoveries--
      resource(request, { kind: 'request', path: pathOf(url) })
    }
  })
  // Error messages and stacks are app-controlled and may contain credentials.
  page.on('pageerror', error => {
    const name = error.name || error.message
    errors.add(errorNames.has(name) ? name : 'Error')
  })

  return {
    page, signal, javaScript, session, typed,
    late: network.late, onArrival: network.onArrival,
    begin(until: AbortSignal, options?: Options) {
      const visit = network.begin(until, options)
      async function navigate(path: string) {
        until.throwIfAborted()
        const url = appURL(path, origin)
        const response = await page.goto(url, { waitUntil: 'load', signal: until, timeout: visit.timeout })
        await visit.settle()
        if (!allowed(new URL(page.url()), origin)) throw new Error('The page is outside this app')
        return response?.status()
      }
      function requests() {
        // After a double click the next page can give up a save that a 307 or 308 has already sent on to another address.
        return visit.step.requests.entries().filter(([request]) => allowed(new URL(request.url()), origin) &&
          (!request.redirectedFrom() || options?.twice && isWrite(request.method())))
      }
      return { ...visit, navigate, requests }
    },
    // What is shared hides every private input, even once the page shows it. A check has to see that,
    // unless the runner withholds it.
    masked: (shared: boolean) => (shared ? typed.hidden : typed.withheld).difference(typed.open),
    documentId: () => documentId,
    submissions: () => submissions,
    popups: () => popups,
    visits: () => visits,
    // Chromium shows its error page a moment after a visit has failed, and that interrupts the next visit.
    settled: async () => {
      if (failing) await page.waitForEvent('framenavigated', frame => frame === page.mainFrame())
    },
    state: () => ({ documentNumber, recoveries, status, notLoaded: failures.values().toArray(), scriptErrors: [...errors] }),
  }
}

type Tab = Awaited<ReturnType<typeof newTab>>
export type Person = Awaited<ReturnType<typeof person>>
const pages = new WeakMap<Person, (tab: string, opening?: boolean) => Promise<Tab>>()

// Actions and accessibility use the live tab. Neither a reading nor a recording carries a handle.
export async function tabFor(person: Person, tab = 'main', opening = false) {
  const current = pages.get(person)
  if (!current) throw new Error('The browser context is closed')
  return current(tab, opening)
}

export async function pageFor(person: Person, tab = 'main') {
  return (await tabFor(person, tab)).page
}

export async function person(browser: Browser, { address, proxy, signIn, javaScript = true, signal }: Settings) {
  signal.throwIfAborted()
  const { origin } = new URL(address)
  const context = await browser.newContext({
    proxy: { server: proxy },
    timezoneId: 'UTC',
    javaScriptEnabled: javaScript,
    serviceWorkers: 'block',
  })
  const tabs = new Map<string, Promise<Tab>>()
  const current = async (name: string, opening = false) => {
    signal.throwIfAborted()
    const tab = opening ? tabs.getOrInsertComputed(name, () => newTab(context, origin, javaScript, signal)) : tabs.get(name)
    if (!tab) throw new Error('This tab has not been opened')
    const ready = await tab
    await ready.settled()
    if (!opening && !allowed(new URL(ready.page.url()), origin)) throw new Error('The page is outside this app')
    return ready
  }
  // A page can redirect, reload or still be filling itself while it is read. Then read it again.
  async function look(name = 'main', until = signal, shared = false): Promise<Look> {
    const limit = AbortSignal.timeout(5000)
    let problem: unknown = new Error('The page kept changing while reading it')
    while (!limit.aborted) {
      const tab = await current(name)
      const visits = tab.visits()
      try {
        const view = await readPage(tab.page, tab.masked(shared), signal, until)
        if (view && tab.visits() === visits) {
          const path = pathOf(new URL(tab.page.url()))
          const state = tab.state()
          const lines = ['path ' + JSON.stringify(path), view.text]
          for (const failure of state.notLoaded) lines.push('not loaded ' + JSON.stringify(failure))
          for (const error of state.scriptErrors) lines.push('script error ' + error)
          return { path, ...view, ...state, text: lines.join('\n') }
        }
      } catch (error) {
        problem = error
      }
      await setTimeout(50, undefined, { signal })
    }
    throw problem
  }
  async function navigate(path: string, name: string, until = signal) {
    using visit = (await current(name, true)).begin(until)
    return await visit.navigate(path)
  }
  async function open(path: string, name = 'main', until = signal) {
    await navigate(path, name, until)
    return look(name, until)
  }
  async function request({ method, path, body, form }: Request, timed = false) {
    signal.throwIfAborted()
    const url = appURL(path, origin)
    try {
      await using response = await context.request.fetch(url, {
        method, signal, maxRedirects: 0, timeout: timed ? 0 : undefined,
        // A browser names the origin of a form, and many apps refuse one without it.
        ...(form ? { form: FormFields.parse(body), headers: { Origin: origin } }
          : body !== undefined && { data: Buffer.from(JSON.stringify(body)), headers: { 'Content-Type': 'application/json' } }),
      })
      return { status: response.status(), body: await response.body() }
    } catch {
      signal.throwIfAborted()
      // The request client's error includes its headers.
      throw new Error('The app did not finish answering the request')
    }
  }
  async function picture(name = 'main', until?: AbortSignal) {
    const { page, session, ...tab } = await current(name)
    const masked = tab.masked(true)
    // The deadline can expire between polls. Playwright still waits for fonts before a screenshot.
    if (until?.aborted && await page.evaluate(fontsLoading)) await session.send('Page.stopLoading')
    const mask = [page.locator(privateFields)]
    if (masked.size) {
      const inputs = page.locator('input, textarea, [contenteditable]')
      const values = await inputs.evaluateAll(readFields, privateFields)
      for (const [index, { field }] of values.entries()) {
        if (typeof field.value === 'string' && masked.has(field.value)) mask.push(inputs.nth(index))
      }
    }
    // While a field has the focus, Chromium leaves the page scrolled to its end. It can jump back in the middle of the next click, which then misses.
    await using field = await page.evaluateHandle(focused)
    await using scrolled = await field.evaluateHandle(saveScroll)
    const bytes = await page.screenshot({ fullPage: true, mask, signal })
    try {
      await scrolled.evaluate(restore => restore())
    } catch {
      signal.throwIfAborted()
      // Another page has taken its place.
    }
    return bytes
  }

  async function end() {
    try {
      await context.close()
    } catch {
      // At the end of a run the browser closes at the same time and can have removed the context first.
    }
  }
  let closing: Promise<void> | undefined
  const close = () => (closing ??= end())
  const stop = () => void close()
  signal.addEventListener('abort', stop, { once: true })
  context.once('close', () => signal.removeEventListener('abort', stop))
  try {
    signal.throwIfAborted()
    context.setDefaultTimeout(15_000)
    if (javaScript) await context.addInitScript(interceptInput)
    if (signIn !== undefined) {
      const status = await navigate(signIn, 'main')
      if (status === undefined || status >= 400) throw new Error('Sign-in failed with HTTP status ' + status)
    }
    const result = { open, look, request, picture, close, [Symbol.asyncDispose]: close }
    pages.set(result, current)
    context.once('close', () => {
      pages.delete(result)
      tabs.clear()
    })
    return result
  } catch (error) {
    await close()
    signal.throwIfAborted()
    throw error
  }
}
