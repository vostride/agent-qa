import type { PlayedStep } from '@vostride/protocol/facts'
import type { LateReply, StepReply } from '@vostride/protocol/worker'
import { unsent, type Action, type Result } from '../rooms/meeting.ts'

export type Timing = Pick<PlayedStep, 'timing' | 'missed'>

export function delivered({ timing, results }: LateReply): Timing {
  if (timing) return { timing }
  const details = results[0]!.live
    ? 'It comes over a live connection, and vostride can only do it with requests.'
    : 'The first step asked for nothing that vostride can hold.'
  return { missed: { details: 'A way to hold the answer back. ' + details, remedy: 'Take both steps quickly yourself.' } }
}

// The proxy knows who sent a request, but not from which tab. Only the worker saw what each action sent.
export function met(result: Result, actions: readonly Action[], replies: readonly StepReply[]): Timing {
  if (replies.some(({ live, sent }) => live && !sent?.some(r => r.kind !== 'request'))) return { missed: {
    details: 'A way to let both arrive together. The page sends this over a live connection, and vostride can only do it with requests.',
    remedy: 'Click at once with a colleague.',
  } }
  const idle = actions.find((_, i) => !replies[i]!.sent?.length)
  if (idle) return { missed: unsent(idle) }
  if ('details' in result) return { missed: result }
  const { timing, requests } = result
  function own({ as, method, path, destination }: typeof requests[number]) {
    const { sent } = replies[actions.findIndex(a => a.as === as)]!
    // A tab can fetch a receipt and then open the same URL in a new window.
    const document = destination === 'document'
    return sent!.some(r => r.method === method && r.path === path && (r.kind === 'document') === document)
  }
  // Each pair left together. One that neither action sent, such as the reports of two other tabs, says nothing about them.
  // After their first common pair nothing can spoil the proof. Before it, a request of only one of them may have met the wrong one.
  for (let i = 0; i < requests.length; i += 2) {
    const [stray, another] = requests.slice(i, i + 2).filter(request => !own(request))
    if (!stray) return { timing }
    if (!another) return { missed: unsent(actions.find(a => a.as === stray.as)!) }
  }
  return { missed: unsent(actions[0]!) }
}
