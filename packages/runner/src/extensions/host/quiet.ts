import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http'
import { setTimeout } from 'node:timers/promises'
import { elapsedMs } from '../../clock.ts'

type Open = { since: number, step?: number, response?: ServerResponse, written?: number, poll?: boolean, waited?: boolean }

// writeHead alone sends nothing yet, so without end the app is still waiting. A stream has answered with its first bytes.
const answered = ({ response, written }: Open) =>
  !!response?.headersSent && (response.writableEnded || response.req.socket.bytesWritten > written!)

// Observe the extension's HTTP activity without reading a body or sending a request of our own.
export function watch(current: () => number | undefined = () => undefined) {
  const open = new Map<object, Open>()
  // A worker that got its job asks for the next one at the same address.
  const again: string[] = []
  // What the app gave up on before its first step, and when. Its start page can have asked, or a worker.
  const early = new Map<string, number>()
  // True during the question after a good start. The start page has its answer by then, so only a worker asks again.
  let starting = false
  const resting = (address: string) => starting && elapsedMs() - early.get(address)! < 2000
  let last = elapsedMs()
  let failed: string | undefined
  let unanswered: Open | undefined
  let doubtful: Open | undefined
  let cancelled: Open | undefined
  const what = ({ req }: ServerResponse) => `${req.method} ${req.url?.split('?')[0]}`
  function begin(request: object, response?: ServerResponse) {
    const address = response ? what(response) : ''
    const place = again.indexOf(address)
    if (place >= 0) again.splice(place, 1)
    const poll = place >= 0 || resting(address) && early.delete(address)
    open.set(request, { since: elapsedMs(), step: current(), response, written: response?.req.socket.bytesWritten, poll })
  }
  function finish(request: object) {
    const item = open.get(request)
    if (!item) return
    open.delete(request)
    last = elapsedMs()
    const { response, step } = item
    if (!response) return
    if (item.poll) again.push(what(response))
    if (answered(item)) {
      if (response.statusCode === 500) failed ??= `It answered ${what(response)} with status 500.`
    } else if (!item.poll && !step && response.req.method === 'GET') {
      // It explains a failed start. Once the app runs, only what it asks during a step counts.
      if (current()) return
      early.set(what(response), last)
      cancelled = item
    } else if (!item.poll && (!step || current())) {
      // A deliberate restart cuts off requests. A short cancellation can also be the app's own deadline.
      const long = !item.waited && last - item.since > 1000
      if (long && !early.has(what(response)) || step && response.req.method !== 'GET') unanswered ??= item
      // A page can have asked there again, or a worker that rests for longer. So it only counts once something has failed.
      else if (long) doubtful ??= item
      else if (step === current()) cancelled = item
    }
  }
  const subscriptions: Parameters<typeof subscribe>[] = []
  function listen(...entry: Parameters<typeof subscribe>) {
    subscriptions.push(entry)
    subscribe(...entry)
  }
  listen('http.server.request.start', message => {
    const { request, response } = message as { request: IncomingMessage, response: ServerResponse }
    begin(request, response)
    response.once('close', () => finish(request))
  })
  // A request of its own is over once the answer begins. Not every extension reads the page that comes with it.
  listen('http.client.request.start', message => {
    const { request } = message as { request: ClientRequest }
    begin(request)
    request.once('close', () => finish(request))
  })
  listen('undici:request:create', message => begin((message as { request: object }).request))
  for (const end of ['http.client.response.finish', 'undici:request:headers', 'undici:request:error']) {
    listen(end, message => finish((message as { request: object }).request))
  }
  // The caller says whether something has failed. As long as the app works, an open GET can be a long poll.
  async function quiet({ failed: appFailed = false } = {}) {
    const limit = AbortSignal.timeout(5000)
    starting = !appFailed && !current()
    // Give a worker that gave up two seconds to ask again. Without that, a page can have asked.
    // An app that asks at a new address each time never rests, so seven seconds have to be enough.
    const enough = AbortSignal.timeout(7000)
    const wait = () => !enough.aborted && early.keys().some(resting)
    while (!limit.aborted || wait()) {
      // A stream can continue indefinitely after its reply. Check the status even if the body never ends.
      for (const [request, item] of open) if (answered(item)) finish(request)
      if (elapsedMs() - last >= 100 && (failed || !wait() && !open.values().some(item => !item.poll && !item.waited))) break
      await setTimeout(20)
    }
    starting = false
    if (failed) return { problem: failed }
    const recent = cancelled?.step === current() ? cancelled : undefined
    let waiting = unanswered ?? (appFailed ? doubtful ?? recent : undefined)
    for (const item of open.values()) {
      const allowed = !appFailed && item.response?.req.method === 'GET'
      // Between the steps only a worker of the app asks, and it can wait for a job as long as it likes.
      if (allowed && !item.step) item.poll = true
      // A fresh request at the five-second limit hasn't had time to answer.
      if (item.poll || elapsedMs() - item.since < 1000) continue
      if (allowed) item.waited = true
      else waiting ??= item
    }
    if (!current()) cancelled = undefined
    if (!waiting) return {}
    if (!waiting.response) return { problem: 'Its request has not finished.' }
    return { problem: `It got ${what(waiting.response)} and gave no answer.`, waitingSince: waiting.step }
  }
  return Object.assign(quiet, {
    [Symbol.dispose]() {
      for (const entry of subscriptions) unsubscribe(...entry)
    },
  })
}
