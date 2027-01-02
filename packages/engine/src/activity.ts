import { setTimeout } from 'node:timers/promises'
import type { CDPSession, Page, Request } from 'playwright-core'
import type { Observation } from './actions.ts'
import type { Look } from './context.ts'
import { paints } from './page/settled.ts'

export function isWrite(method: string) {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method)
}

type Held = { requestId: string, status: number, drained?: PromiseWithResolvers<void> }
export type Exchange = { status?: number, failed?: 'aborted' | 'lost', held?: Held, retry?: boolean, pollInterval?: AbortSignal }

function traffic() {
  return {
    requested: false, live: false, asked: false,
    requests: new Map<Request, Exchange>(), pending: new Set<Request>(), repeating: new Set<string>(),
  }
}

export type Options = { typing?: boolean, timed?: boolean, twice?: boolean }
type Traffic = ReturnType<typeof traffic>
type Finish = (delivered: boolean, last?: Look) => Promise<Observation>

export function activity(page: Page, session: CDPSession, javaScript: boolean, signal: AbortSignal) {
  let current: Traffic | undefined
  let first: Traffic | undefined
  let collecting = false
  let finish: Finish | undefined
  let listen: (() => Disposable) | undefined
  let last: Look | undefined
  const known = new Set<string>()
  const intercepted = new Map<string, string[]>()
  const held = new Map<string, Held>()

  const owner = (request: Request) => [first, current].find(step => step?.requests.has(request))
  // Parts of the page can ask at once, and each can ask again after its answer, such as once a sign-in is renewed.
  // Holding replies makes even a poll ask many times before its first answer, so nothing tells it from such parts.
  function retrying(step: Traffic, url: string) {
    if (first) return false
    const same = step.requests.entries().filter(([r]) => r.method() === 'GET' && r.url() === url).toArray()
    const answered = same.filter(([r, { status, retry }]) => status && !retry && !r.isNavigationRequest() && !r.redirectedTo())
    return answered.length > same.filter(([, { retry }]) => retry).length
  }
  function polling(step: Traffic, url: string) {
    const same = (request: Request) => request.method() === 'GET' && request.url() === url
    // Two parts of the page can ask at once. A later GET suggests a poll only while the
    // first still has no status, since a status alone can trigger a retry.
    if (step.pending.values().some(r => {
      if (!same(r)) return false
      const { status, pollInterval } = step.requests.get(r)!
      return !status && pollInterval?.aborted
    })) return true
    // A long poll asks again only after the last answer. Allow one retry first.
    const answered = step.requests.entries().filter(([r, { status, held }]) =>
      same(r) && !r.isNavigationRequest() && !r.redirectedTo() && (status || held))
    if (answered.take(2).toArray().length < 2) return false
    // After submitting a job the page can keep reading the same resource until the result is ready.
    return !step.requests.keys().some(r => r.url() === url && isWrite(r.method()))
  }

  page.on('request', request => {
    if (request.frame() !== page.mainFrame()) return
    const earlier = request.redirectedFrom()
    const step = (earlier && owner(earlier)) ?? current
    // A page never sees an answer to a beacon.
    if (step && request.resourceType() !== 'ping') step.requested = true
    if (!['document', 'fetch', 'xhr'].includes(request.resourceType())) return
    const [method, url] = [request.method(), request.url()]
    const question = [method, url, request.postData()].join(' ')
    if (step) {
      const exchange: Exchange = {}
      if (method === 'GET' && !step.repeating.has(url)) {
        exchange.retry = retrying(step, url)
        if (!exchange.retry && polling(step, url)) step.repeating.add(url)
        // Holding replies can make unrelated requests overlap for any length of time.
        else if (!first) exchange.pollInterval = AbortSignal.timeout(250)
      }
      step.requests.set(request, exchange)
      step.pending.add(request)
      // A reply to hold can belong to any new question. A simultaneous click can also ask or report something before it saves.
      if (request.isNavigationRequest() || first && !known.has(question)) step.asked = true
    }
    known.add(question)
  })
  page.on('websocket', socket => socket.on('framesent', () => {
    if (current) current.live = true
  }))
  page.on('response', response => {
    const request = response.request()
    const exchange = owner(request)?.requests.get(request)
    if (exchange) exchange.status = response.status()
  })
  page.on('requestfinished', request => { owner(request)?.pending.delete(request) })
  page.on('requestfailed', request => {
    const step = owner(request)
    if (!step) return
    const exchange = step.requests.get(request)!
    exchange.failed = request.failure()?.errorText === 'net::ERR_ABORTED' ? 'aborted' : 'lost'
    exchange.held?.drained?.resolve()
    step.pending.delete(request)
  })

  // Playwright tells what becomes of a request, and Chromium the ID under which its reply waits. Both list the
  // requests to an address in the same order, but one that the page gives up at once may be missing in Chromium.
  function pair(step: Traffic) {
    const fetches = step.requests.entries().filter(([request]) => !request.isNavigationRequest())
    const requests = Map.groupBy(fetches, ([request]) => request.method() + ' ' + request.url())
    for (const [address, ids] of intercepted) {
      const exchanges = requests.get(address) ?? []
      let missing = exchanges.length - ids.length
      let next = Math.max(0, -missing)
      for (const [, exchange] of exchanges) {
        const skipped = missing > 0 && exchange.failed === 'aborted'
        if (skipped) missing--
        exchange.held = skipped ? undefined : held.get(ids[next++]!)
      }
    }
  }

  async function settle(step: Traffic, until: AbortSignal) {
    // A script may use a reply's status without ever reading the body. Chromium need not
    // report requestfinished then, even after the page has shown the answer.
    const polling = AbortSignal.timeout(750)
    function waiting(request: Request) {
      if (request.isNavigationRequest()) return true
      // A poll on one path says nothing about a sign-in or a page load on another.
      if (request.method() === 'GET' && step.repeating.has(request.url())) return false
      return !step.requests.get(request)!.status
    }
    let awaited = new Set<Request>()
    for (;;) {
      await page.waitForLoadState('load', { signal: until, timeout: 0 })
      if (!javaScript) return
      const count = step.requests.size
      awaited = polling.aborted ? awaited.intersection(step.pending) : new Set(step.pending)
      await (await page.waitForFunction(paints, undefined, { signal: until, timeout: 0 })).dispose()
      // A reply that arrived during the last paint can still start another request.
      // Give its handler a quiet interval of its own, but a quick poll only for a while.
      if (awaited.difference(step.pending).size) continue
      if (collecting) pair(step)
      const pending = step.pending.values().filter(r => !collecting || !step.requests.get(r)!.held).toArray()
      if (count === step.requests.size && !pending.length) return
      // A poll must not shorten the time another response has to finish its body.
      if (polling.aborted && !pending.some(waiting)) return
    }
  }

  function begin(until: AbortSignal, { typing, timed, twice }: Options = {}) {
    const step = collecting ? first! : traffic()
    // A timed input only starts collecting once the runner is ready for it.
    if (!timed) current = step
    const grouped = !!first || !!timed
    const patient = javaScript && grouped
    step.asked = false
    return {
      step, timeout: grouped ? 0 : undefined,
      start() { current = step },
      async settle() {
        // A search or a save may wait until the user stops typing, and another request in between says nothing about it.
        // A live message can finish a timed click before a background request passes for what the click sent.
        const sent = () => step.asked || timed && step.live
        const patience = AbortSignal.timeout(1000)
        while (patient && (typing || !sent()) && !patience.aborted) await setTimeout(20, undefined, { signal: until })
        // Playwright has waited for the page that one click opens, but not for a second one.
        while (twice && !javaScript && step.pending.size) await setTimeout(20, undefined, { signal: until })
        await settle(step, until)
      },
      // Aborting a fetch cannot undo a write. A response already waiting in
      // Chromium confirms it, even if the page never gets to see the status.
      // After two clicks Chromium itself gives up a request for the other one. Only the proxy still hears the answer then.
      unconfirmed: () => step.requests.entries().some(([request, { status, failed, held }]) => isWrite(request.method())
        ? failed === 'lost' || failed && !status && !held && !twice
        : failed === 'lost' && request.isNavigationRequest()),
      [Symbol.dispose]() {
        if (!collecting) current = undefined
      },
    }
  }

  function clear() {
    current = first = finish = listen = last = undefined
    collecting = false
    intercepted.clear()
    for (const reply of held.values()) reply.drained?.resolve()
    held.clear()
  }
  page.once('close', clear)

  return {
    begin,
    intercept(requestId: string, address: string) {
      if (collecting) intercepted.getOrInsertComputed(address, () => []).push(requestId)
      return collecting
    },
    pause(requestId: string, status: number, sized: boolean) {
      if (!intercepted.values().some(ids => ids.includes(requestId))) return false
      // Chromium has six connections per origin. Drain to leave one free, but
      // let responses without a length stream on release when there is room.
      const streams = held.values().filter(r => !r.drained).toArray()
      const drained = sized || streams.length >= 5 ? Promise.withResolvers<void>() : undefined
      held.set(requestId, { requestId, status, drained })
      // On cancellation getResponseBody can stay pending until the tab closes.
      if (drained) void session.send('Fetch.getResponseBody', { requestId }).then(() => drained.resolve(), () => drained.resolve())
      return true
    },
    onArrival(view: Look | undefined, answer: () => Disposable, complete: Finish) {
      if (collecting) [listen, finish] = [answer, complete]
      else if (first) last = view
    },
    late: {
      get waiting() { return !collecting && held.size > 0 },
      hold() {
        if (first) throw new Error('This tab is already holding replies')
        current = first = traffic()
        collecting = true
      },
      pass() {
        // After an early release, another pass gives a retried input the same wait.
        first ??= traffic()
        current = undefined
        collecting = false
        return held.size > 0
      },
      async arrive(): Promise<{ timing?: 'late' | 'cancelled', first?: Observation }> {
        if (!first) return {}
        current = first
        collecting = false
        pair(first)
        intercepted.clear()
        const replies = first.requests.values().filter(r => r.held).toArray()
        for (const { failed, held } of replies) if (failed) held!.drained?.resolve()
        // A question can open only with the reply. The first action says how to answer it.
        using _ = listen?.()
        try {
          for (const reply of held.values()) {
            if (reply.drained) await reply.drained.promise
            try {
              await session.send('Fetch.continueRequest', { requestId: reply.requestId })
            } catch {
              // The page may have given up the request. Check its actual outcome below.
            }
          }
          signal.throwIfAborted()
          if (!held.size) return { first: await finish?.(false) }
          await settle(first, signal)
          const timing = replies.some(r => r.status) ? 'late'
            : replies.length && replies.every(r => r.failed === 'aborted') ? 'cancelled' : undefined
          return { timing, first: await finish?.(timing === 'late', last) }
        } finally {
          clear()
        }
      },
    },
  }
}
