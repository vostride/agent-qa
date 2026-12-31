import { subscribe } from 'node:diagnostics_channel'
import type { ClientRequest, IncomingMessage, ServerResponse } from 'node:http'
import { setTimeout } from 'node:timers/promises'
import { elapsedMs } from '../../clock.ts'

type Open = { since: number, problem: string }

// Observe the extension's HTTP activity without reading a body or sending a request of our own.
export function watch() {
  const open = new Map<object, Open>()
  let last = elapsedMs()
  let failed: string | undefined
  function begin(request: object, problem: string) {
    open.set(request, { since: elapsedMs(), problem })
  }
  function finish(request: object) {
    open.delete(request)
    last = elapsedMs()
  }
  // An app that asks again and again always has a request under way, also when it restarts. Only one that had to wait counts.
  const unanswered = (request?: Open) => request && elapsedMs() - request.since > 1000 ? request.problem : undefined

  subscribe('http.server.request.start', message => {
    const { request, response } = message as { request: IncomingMessage, response: ServerResponse }
    const what = `${request.method} ${request.url?.split('?')[0]}`
    begin(request, `It got ${what} and gave no answer.`)
    response.once('close', () => {
      if (response.headersSent && response.statusCode === 500) failed ??= `It answered ${what} with status 500.`
      else if (!response.writableFinished) failed ??= unanswered(open.get(request))
      finish(request)
    })
  })
  // A request of its own is over once the answer begins. Not every extension reads the page that comes with it.
  subscribe('http.client.request.start', message => {
    const { request } = message as { request: ClientRequest }
    begin(request, 'Its request has not finished.')
    request.once('close', () => finish(request))
  })
  subscribe('undici:request:create', message => begin((message as { request: object }).request, 'Its request has not finished.'))
  for (const end of ['http.client.response.finish', 'undici:request:headers', 'undici:request:error']) {
    subscribe(end, message => finish((message as { request: object }).request))
  }
  return async () => {
    const limit = AbortSignal.timeout(5000)
    while (!limit.aborted && (open.size || elapsedMs() - last < 100)) await setTimeout(20)
    return { problem: failed ?? unanswered(open.values().next().value) }
  }
}
