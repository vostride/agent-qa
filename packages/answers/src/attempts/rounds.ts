import type { Recording } from '@vostride/protocol/cases'
import type { Next, Order } from '@vostride/protocol/facts'
import { needsOrder, releaseOrder, twoPeople } from '@vostride/protocol/timing'
import type { Trial } from './trials.ts'

type Trials = { fresh: Trial[], before: Trial[] }

// Keep the third miss so that the case gives the actual cause and remedy.
export function retryMisses(attempts: Trial[]) {
  const missed = new Set(attempts.filter(t => {
    if (t.problem?.reason !== 'no way to try it') return false
    const order = t.requested && releaseOrder(t.trace)
    return t.trace.steps.some(s => s.missed) || order && order !== t.requested
  }))
  return missed.size && missed.size < 3 ? attempts.filter(t => !missed.has(t)) : attempts
}

function orders(attempts: Trial[]) {
  const counts = { forward: 0, reverse: 0, unknown: 0 }
  for (const attempt of attempts) {
    const order = !attempt.absent && releaseOrder(attempt.trace)
    counts[order || 'unknown']++
  }
  return counts
}

// Missing controls and crashes can end a trial before the release. They say nothing about who won.
export function paired(recording: Recording, valid: Trial[], original: Trial[]) {
  if (!valid.length || original.length < valid.length) return false
  if (!needsOrder(recording.steps)) return true
  const now = orders(valid)
  const old = orders(original)
  return Math.max(0, now.forward - old.forward) + Math.max(0, now.reverse - old.reverse) <= old.unknown
}

export function dependsOnOrder(original: Iterable<{ order?: Order, result: string }>) {
  const results = new Map<Order, Set<string>>()
  for (const { order, result } of original) {
    if (order && (result === 'pass' || result === 'fail')) results.getOrInsertComputed(order, () => new Set()).add(result)
  }
  return results.size === 2 && results.values().every(set => set.size === 1) &&
    results.get('forward')!.has('pass') !== results.get('reverse')!.has('pass')
}

// The next release of a series that alternates.
export function nextOrder(played: Trial[]): Order | undefined {
  const counts = orders(played)
  // Fill the earliest open positions with trials that stopped before either request could leave.
  for (const order of ['forward', 'reverse', 'forward', 'reverse', 'forward'] as const) {
    if (counts[order]) counts[order]--
    else if (counts.unknown) counts.unknown--
    else return order
  }
}

// Request just the next trial. A first failure makes the old build catch up before the next candidate.
export function nextTrial(recording: Recording, { fresh, before }: Trials, started: Trials, failed: boolean): Next {
  const old = failed ? before.length < fresh.length : fresh.length > 0 && !started.before.length
  const played = old ? before : fresh
  if (played.length >= 5) return []
  const order = twoPeople(recording.steps) ? nextOrder(played) : undefined
  return old ? [{ purpose: 'before', build: 'before', ...(order && { order }) }]
    : [{ purpose: started.fresh.length ? 'again' : 'first', build: 'after', ...(order && { order }) }]
}
