import type { StepReply } from '@vostride/protocol/worker'
import { unsent, type Action, type Result } from '../rooms/meeting.ts'
import type { Exchange } from '../rooms/requests.ts'
import type { Timing } from './timing.ts'

// A tab can fetch a receipt and then open the same URL in a new window.
const seenByTab = ({ method, path, kind }: NonNullable<StepReply['sent']>[number]) => [method, path, kind === 'document'].join(' ')
const seenByProxy = ({ method, path, destination }: Pick<Exchange, 'method' | 'path' | 'destination'>) => [method, path, destination === 'document'].join(' ')

// Chromium gives up the first form for the second one, and a save as soon as another page opens. The app can have finished
// each of them, and only the proxy still hears its answer.
export function answered(reply: StepReply, exchanges: Iterable<Exchange>): StepReply {
  const { sent = [], after } = reply
  const open = new Set(sent.filter(request => request.givenUp).map(seenByTab))
  if (reply.outcome !== 'done' || !open.size) return reply
  const requests = Map.groupBy(sent, seenByTab)
  const answers = Map.groupBy(Iterator.from(exchanges).filter(exchange => exchange.status), seenByProxy)
  if (open.values().some(key => (answers.get(key)?.length ?? 0) < requests.get(key)!.length)) {
    const { form, made, visibleInput, ...effect } = reply
    return { ...effect, outcome: 'unknown', because: 'The browser did not receive a complete reply.' }
  }
  const errors = open.values().flatMap(key => answers.get(key)!).filter(({ status }) => status! >= 500)
    .map(({ path, status }) => ({ kind: 'response' as const, path, status: status! }))
  return { ...reply, after: { ...after!, notLoaded: [...after!.notLoaded ?? [], ...errors] } }
}

// The worker has made both clicks. What counts is how quick they were and what the app got from this tab.
export function clicked(result: Result, action: Action, { sent = [], live, unproven }: StepReply): Timing {
  const miss = (details: string) => ({ missed: { details, remedy: 'Click twice quickly yourself.' } })
  if (live && !sent.some(request => request.kind !== 'request')) {
    return miss('A way to let both arrive together. The page sends this over a live connection, and vostride can only do it with requests.')
  }
  if ('details' in result) return { missed: result }
  const own = new Set(sent.map(seenByTab))
  if (!result.requests.some(request => own.has(seenByProxy(request)))) {
    return { missed: unsent(action, 'Try a click that sends a request.') }
  }
  if (unproven === 'too slow') return miss(action.as + '’s second click came too late.')
  if (unproven) return miss(action.as + '’s browser sent only one form for both clicks.')
  // Nobody follows the first form or save to its new address once it has been given up. A pair of lookups can come before it.
  if (result.timing === 'two requests' && result.requests.some((request, i) => i % 2 === 0 && [307, 308].includes(request.status) &&
    sent.find(own => seenByTab(own) === seenByProxy(request))?.givenUp)) {
    return miss('The app redirects these requests, and ' + action.as + '’s browser followed only one of them.')
  }
  return { timing: result.timing }
}
