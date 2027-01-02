import type { PlayedStep } from '@vostride/protocol/facts'
import type { LateReply, StepReply } from '@vostride/protocol/worker'
import { isWrite, kindOf, lookupKey, operationKey, tryRequests, unsent, writeKey, type Action, type Result } from '../rooms/meeting.ts'

export type Timing = Pick<PlayedStep, 'timing' | 'missed'>
type Sent = Extract<Result, { requests: unknown }>['requests'][number]

export function delivered({ timing, results }: LateReply): Timing {
  if (timing) return { timing }
  const details = results[0]!.live
    ? 'It comes over a live connection, and vostride can only do it with requests.'
    : 'The first step asked for nothing that vostride can hold.'
  return { missed: { details: 'A way to hold the answer back. ' + details, remedy: 'Take both steps quickly yourself.' } }
}

// The proxy knows who sent a request, but not from which tab. Only the worker saw what each action sent.
export function met(result: Result, actions: readonly Action[], replies: readonly StepReply[], targets = new Set<string>()): Timing {
  if (replies.some(({ live, sent }) => live && !sent?.some(r => r.kind !== 'request'))) return { missed: {
    details: 'A way to let both arrive together. The page sends this over a live connection, and vostride can only do it with requests.',
    remedy: 'Click at once with a colleague.',
  } }
  const idle = actions.find((_, i) => !replies[i]!.sent?.length)
  if (idle) return { missed: unsent(idle) }
  function own({ as, method, path, name, destination }: Sent) {
    const { sent } = replies[actions.findIndex(a => a.as === as)]!
    // A tab can fetch a receipt and then open the same URL in a new window.
    const document = destination === 'document'
    return sent!.some(r => r.method === method && r.path === path && r.name === name && (r.kind === 'document') === document)
  }
  const lookups = new Map<string, string>()
  function writes(reply: StepReply, { as }: Action) {
    const keys = new Set<string>()
    for (const request of reply.sent!) {
      if (isWrite(request.method)) {
        const key = writeKey(request)
        const earlier = operationKey(key, keys)
        // A page that follows a hash with the full mutation did nothing on the first request.
        if (earlier !== key) {
          keys.delete(earlier)
          lookups.set(lookupKey(as, earlier), earlier)
        }
        keys.add(key)
      }
      // The page behind a form can fetch more data of its own.
      if (request.kind === 'document') break
    }
    return keys
  }
  const [left, right] = [writes(replies[0]!, actions[0]!), writes(replies[1]!, actions[1]!)]
  const keysOf = (keys: Set<string>, partner: Set<string>) => new Set(keys.values().map(key => operationKey(key, partner)))
  const [one, other] = [keysOf(left, right), keysOf(right, left)]
  const kinds = (keys: Set<string>) => new Set(keys.values().map(kindOf))
  // Both can write to the very same address. Otherwise each can write to a record of their own, and the kind tells what belongs together.
  const same = one.intersection(other)
  const shared = same.union(kinds(one).intersection(kinds(other)).difference(kinds(same)))
  function keyOf(request: Sent) {
    const sent = writeKey(request)
    if (lookups.has(lookupKey(request.as, sent))) return
    const key = operationKey(sent, same)
    return same.has(key) ? key : kindOf(key)
  }
  const together = new Set<string>()
  const paired = new Set<string>()
  // The next try holds these for each other. It counts by what it sends itself, because a report can come only now and then.
  function again(missed: PlayedStep['missed']) {
    const missing = shared.difference(together)
    for (const key of missing) targets.add(key).add(kindOf(key))
    // Unless the hashes are known to have gone together, the first person may have filled the cache for the second. Try them together first.
    for (const [lookup, key] of lookups) if (missing.has(key) && paired.has(key)) targets.add(lookup)
    return { missed }
  }
  if ('details' in result) return again(result)
  const { timing, requests } = result
  let proven = false
  for (let i = 0; i < requests.length; i += 2) {
    const pair = requests.slice(i, i + 2)
    const [stray, another] = pair.filter(request => !own(request))
    // Two other tabs say nothing. A single one may have taken the place of a request before the first proven pair.
    if (another) continue
    if (!proven && stray) return again(unsent(actions.find(a => a.as === stray.as)!))
    proven = true
    if (lookups.size && !stray) {
      const first = writeKey(pair[0]!)
      if (first === writeKey(pair[1]!)) paired.add(first)
    }
    const keys = pair.filter(r => r !== stray).map(keyOf).filter(key => key !== undefined)
    if (keys.length === 2 && keys[0] === keys[1]) {
      if (shared.has(keys[0]!)) together.add(keys[0]!)
      continue
    }
    // Different actions can compete. But if both sent this write, their first ones must meet.
    // A receipt or a retry after they met cannot take that away.
    if (keys.some(key => shared.has(key) && !together.has(key))) break
  }
  if (!proven) return again(unsent(actions[0]!))
  // While one address waited, both writes to another one could have passed separately.
  if (shared.isSubsetOf(together)) return { timing }
  return again({ details: 'An extra write kept the two matching requests from arriving together.', remedy: tryRequests })
}
