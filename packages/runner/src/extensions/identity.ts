export type Subject = {
  quotation: string[]
  place: string
  address: string
  field: string
  person: string
  action: string
  timing?: string
  // The recording with this check. A repair plays it unchanged, while the ID can stand for something else in another run.
  check: string
  typed: (string | null)[]
  // A decision about occasional errors no longer covers a case that stopped on every attempt.
  stoppedEveryTime?: boolean
  // As in git bisect. No build is good if the old one failed as well.
  good?: string
  bad: string
}

export type Identity =
  | { kind: 'start' }
  | { kind: 'accessibility', element: string, pages: string[] }
  // The title of a crash or an error of the app. Without one the value was wrong.
  | { kind: 'behavior', error?: string, checks: Subject[] }

export type KnownBug = { id: string, open: boolean, identity: Identity }

// The next search picks another record or filter, so the page has to do without them.
export function page(address: string) {
  return address.replace(/[?#](?!\/).*$/s, '').replaceAll(/(?<=\/)[^/]*\d[^/]*/g, '…')
}

const details = ['address', 'field', 'person', 'action'] as const

// Two bugs can break the same sentence on the same page. The one with more in common comes first.
function similarity(now: Subject, old: Subject) {
  if (now.timing !== old.timing) return 0
  // One of them fails on a build where the other one doesn't.
  if (now.bad === old.good || now.good === old.bad) return 0
  if (now.check === old.check && now.typed.every((text, i) => text === null || old.typed[i] === null || text === old.typed[i])) return Infinity
  if (now.place !== old.place || !now.quotation.some(q => old.quotation.includes(q))) return 0
  return details.filter(key => now[key] === old[key]).length
}

export function matches(now: Identity, old: Identity) {
  switch (now.kind) {
    case 'start': return Number(old.kind === 'start')
    case 'accessibility': return Number(old.kind === 'accessibility' && now.element === old.element)
    case 'behavior': {
      if (old.kind !== 'behavior' || !now.error !== !old.error) return 0
      const score = Math.max(...now.checks.flatMap(a => old.checks.map(b => similarity(a, b))))
      // The same recording can meet several errors, and each of them is a bug of its own.
      return score === Infinity && now.error !== old.error ? 0 : score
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
