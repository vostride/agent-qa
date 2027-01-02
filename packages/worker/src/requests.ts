import type { Timing } from '@vostride/engine/actions'
import { isWrite } from '@vostride/engine/activity'
import type { AppStep } from '@vostride/protocol/cases'
import { changeName, isGraphQLQuery } from '@vostride/protocol/graphql'
import type { StepReply } from '@vostride/protocol/worker'

// Use the request target on the wire. The fragment belongs to the page alone.
function pathOf(url: URL) {
  return url.pathname + url.search
}

export function requests(acting: Timing['acting']) {
  const sent: NonNullable<StepReply['sent']> = []
  const evidence: Pick<StepReply, 'sent' | 'live'> = { sent }
  const observe: Timing['observe'] = (requests, live) => {
    if (live) evidence.live = true
    for (const [request, { status, failed }] of requests) {
      const method = request.method()
      const body = method === 'POST' ? request.postData() ?? '' : ''
      // A question can go to the same address as the change, also from another tab.
      if (isGraphQLQuery(body)) continue
      const kind = request.isNavigationRequest() ? 'document' : isWrite(method) ? 'write' : 'request'
      const givenUp = isWrite(method) && failed === 'aborted' && !status || undefined
      const name = changeName(body, request.headers()['next-action'])
      sent.push({ method, path: pathOf(new URL(request.url())), kind, name, givenUp })
    }
  }
  return {
    acting, observe, evidence,
    async direct({ method, path, body, form }: Extract<AppStep, { do: 'request' }>, address: string) {
      await acting()
      const name = method === 'POST' && !form && body !== undefined ? changeName(JSON.stringify(body)) : undefined
      sent.push({ method, path: pathOf(new URL(path, address)), kind: 'request', name })
    },
  }
}
