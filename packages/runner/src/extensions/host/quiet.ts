import { subscribe } from 'node:diagnostics_channel'
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http'
import { setTimeout } from 'node:timers/promises'
import { elapsedMs } from '../../clock.ts'

type Open = { since: number, step?: number, response?: ServerResponse, poll?: boolean }

// Observe the extension's HTTP activity without reading a body or sending a request of our own.
export function watch(current: () => number | undefined = () => undefined) {
  const open = new Map<object, Open>()
  let last = elapsedMs()
  let failed: string | undefined
  let unanswered: Open | undefined
  let cancelled: Open | undefined
  function begin(request: object, response?: ServerResponse) {
    open.set(request, { since: elapsedMs(), step: current(), response })
  }
  const what = ({ req }: ServerResponse) => `${req.method} ${req.url?.split('?')[0]}`
  function finish(request: object) {
    const item = open.get(request)
    if (!item) return
    open.delete(request)
    last = elapsedMs()
    const { response, step, poll } = item
    if (!response) return
    if (response.headersSent) {
      if (response.statusCode === 500) failed ??= `It answered ${what(response)} with status 500.`
    } else if (!poll && (!step || current())) {
      // A deliberate restart cuts off requests. A short cancellation can also be the app's own deadline.
      if (last - item.since > 1000 || step && response.req.method !== 'GET') unanswered ??= item
      else cancelled = item
    }
  }
  subscribe('http.server.request.start', message => {
    const { request, response } = message as { request: IncomingMessage, response: ServerResponse }
    begin(request, response)
    response.once('close', () => finish(request))
  })
  // A request of its own is over once the answer begins. Not every extension reads the page that comes with it.
  subscribe('http.client.request.start', message => {
    const { request } = message as { request: ClientRequest }
    begin(request)
    request.once('close', () => finish(request))
  })
  subscribe('undici:request:create', message => begin((message as { request: object }).request))
  for (const end of ['http.client.response.finish', 'undici:request:headers', 'undici:request:error']) {
    subscribe(end, message => finish((message as { request: object }).request))
  }
  return async ({ failed: appFailed = false } = {}) => {
    const limit = AbortSignal.timeout(5000)
    while (!limit.aborted) {
      // A stream can continue indefinitely after its reply. Check the status even if the body never ends.
      for (const [request, { response }] of open) if (response?.headersSent) finish(request)
      if (elapsedMs() - last >= 100 && (failed || !open.values().some(item => !item.poll))) break
      await setTimeout(20)
    }
    if (failed) return { problem: failed }
    // A long poll can stay open while the app works. A fresh poll at the five-second limit hasn't had time to answer.
    const waiting = unanswered ?? (appFailed && cancelled?.step === current() ? cancelled : undefined) ?? open.values().find(item => {
      if (elapsedMs() - item.since < 1000) return false
      if (!appFailed && item.response?.req.method === 'GET') item.poll = true
      return !item.poll
    })
    cancelled = undefined
    if (!waiting) return {}
    if (!waiting.response) return { problem: 'Its request has not finished.' }
    return { problem: `It got ${what(waiting.response)} and gave no answer.`, waitingSince: waiting.step }
  }
}
