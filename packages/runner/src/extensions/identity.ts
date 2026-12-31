export type Subject = {
  quotation: string[]
  place: string
  field: string
  person: string
  check: string
  run: string
  build: string
}

export type Identity =
  | { kind: 'start' }
  | { kind: 'accessibility', element: string, pages: string[] }
  | { kind: 'behavior', crash: boolean, checks: Subject[] }

export type KnownBug = { id: string, open: boolean, identity: Identity }

type Previous = { run: string, failing?: string }

// Only a saved case can use a check ID. Between independent runs even the
// names of the checks can be exchanged.
export function replayed(now: Subject, old: Subject, previous?: Previous) {
  return now.check === old.check && previous?.run === old.run && (!previous.failing || previous.failing === old.build)
}

export function similarity(now: Subject, old: Subject) {
  if (now.place !== old.place || !now.quotation.some(q => old.quotation.includes(q))) return 0
  // Two checks can quote the same sentence on the very same page.
  return now.field !== old.field ? 1 : now.person !== old.person ? 2 : 3
}

export function matches(now: Identity, old: Identity, earlier: ReadonlyMap<Subject, Previous>) {
  switch (now.kind) {
    case 'start': return Number(old.kind === 'start')
    case 'accessibility': return Number(old.kind === 'accessibility' && now.element === old.element)
    case 'behavior': {
      if (old.kind !== 'behavior' || now.crash !== old.crash) return 0
      let best = 0
      for (const a of now.checks) {
        for (const b of old.checks) {
          if (replayed(a, b, earlier.get(a))) return 4
          best = Math.max(best, similarity(a, b))
        }
      }
      return best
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
