import type { Case } from '@vostride/protocol/facts'

export type Recorded = {
  check: string
  typed: (string | null)[]
  sources: string[]
}

export type Subject = Recorded & {
  original?: Recorded
  quotation: string[]
  place: string
  address: string
  field: string
  person: string
  action: string
  inputs: string
  timing?: string
  command?: string
  // As in git bisect. No build is good if the old one failed as well.
  good?: string
  bad: NonNullable<Case['previous']>
}

export type Identity =
  | { kind: 'start', bad: string, data?: 'seed' }
  | { kind: 'accessibility', element: string, pages: string[], bad: string }
  // The title of a crash or an error of the app. Without one the value was wrong.
  | { kind: 'behavior', error?: string, checks: Subject[] }

export type KnownBug = { id: string, open: boolean, identity: Identity }

// The next search picks another record or filter, so the page has to do without them.
export function page(address: string) {
  return address.replace(/[?#](?!\/).*$/s, '').replaceAll(/(?<=\/)[^/]*\d[^/]*/g, '…')
}

const details = ['address', 'field', 'person', 'action'] as const

// An attempt that could not reach a field can hide text that was visible on the other build.
export function sameRecording(a: Recorded, b: Recorded) {
  return a.check === b.check && a.sources.some(s => b.sources.includes(s)) &&
    a.typed.every((text, i) => text === null || b.typed[i] === null || text === b.typed[i])
}

// Two bugs can break the same sentence on the same page. The one with more in common comes first.
export function similarity(now: Subject, old: Subject) {
  if (now.timing !== old.timing || now.command !== old.command) return 0
  // One of them fails on a build where the other one doesn't.
  if (now.bad.failing === old.good || now.good === old.bad.failing) return 0
  // The same recording can meet several errors, and each of them is a bug of its own.
  const error = now.bad.crashTitle
  const sameError = error === old.bad.crashTitle
  if (sameRecording(now, old)) return sameError ? Infinity : 0
  if (sameError && (now.original || old.original) && sameRecording(now.original ?? now, old.original ?? old)) return details.length + 1
  if (now.place !== old.place || !now.quotation.some(q => old.quotation.includes(q))) return 0
  // A different record can change an error's title. At the same address a different title means a different error.
  if (error && (now.field !== old.field || !sameError && now.address === old.address)) return 0
  return details.filter(key => now[key] === old[key]).length
}

export function matches(now: Identity, old: Identity) {
  switch (now.kind) {
    case 'start': return Number(old.kind === 'start')
    case 'accessibility': return Number(old.kind === 'accessibility' && now.element === old.element)
    case 'behavior': {
      if (old.kind !== 'behavior' || !now.error !== !old.error) return 0
      return Math.max(...now.checks.flatMap(a => old.checks.map(b => similarity(a, b))))
    }
  }
}

// Give saved cases first choice. Within a tie, a bug with several possible
// matches can move to make room for one with only a single match.
export function pair<A, B>(current: A[], previous: B[], rank: (a: A, b: B) => number) {
  const pairs = new Map<A, B>()
  const choices = current.flatMap(a => previous.flatMap(b => {
    const score = rank(a, b)
    return score ? [{ a, b, score }] : []
  }))
  const used = new Set<B>()
  const priorities = Map.groupBy(choices, c => c.score)
  for (const rank of priorities.keys().toArray().toSorted((a, b) => b - a)) {
    const options = Map.groupBy(priorities.get(rank)!, c => c.a)
    const assigned = new Map<B, A>()
    function assign(a: A, seen: Set<B>): boolean {
      for (const { b } of options.get(a)!) {
        if (seen.has(b) || used.has(b)) continue
        seen.add(b)
        const other = assigned.get(b)
        if (other !== undefined && !assign(other, seen)) continue
        assigned.set(b, a)
        return true
      }
      return false
    }
    for (const a of options.keys()) if (!pairs.has(a)) assign(a, new Set())
    for (const [b, a] of assigned) {
      pairs.set(a, b)
      used.add(b)
    }
  }
  return pairs
}
