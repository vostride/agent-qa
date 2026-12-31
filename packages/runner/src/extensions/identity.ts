export type Subject = {
  quotation: string[]
  place: string
  address: string
  field: string
  person: string
  action: string
  check: string
  run: string
  // As in git bisect. No build is good if the old one failed as well.
  good?: string
  bad: string
}

export type Identity =
  | { kind: 'start' }
  | { kind: 'accessibility', element: string, pages: string[] }
  | { kind: 'behavior', crash: boolean, checks: Subject[] }

export type KnownBug = { id: string, open: boolean, identity: Identity }

type Previous = { run: string, failing?: string }

// The next search picks another record or filter, so the page has to do without them.
export function page(address: string) {
  return address.replace(/[?#](?!\/).*$/s, '').replaceAll(/(?<=\/)[^/]*\d[^/]*/g, '…')
}

// Only a saved case can use a check ID. Between independent runs even the
// names of the checks can be exchanged.
function replayed(now: Subject, old: Subject, previous?: Previous) {
  return now.check === old.check && previous?.run === old.run && previous.failing === old.bad
}

const details = ['address', 'field', 'person', 'action'] as const

// Two bugs can break the same sentence on the same page. The one with more in common comes first.
function similarity(now: Subject, old: Subject) {
  // One of them fails on a build where the other one doesn't.
  if (now.bad === old.good || now.good === old.bad) return 0
  if (now.place !== old.place || !now.quotation.some(q => old.quotation.includes(q))) return 0
  return details.filter(key => now[key] === old[key]).length
}

export function matches(now: Identity, old: Identity, earlier: ReadonlyMap<Subject, Previous>) {
  switch (now.kind) {
    case 'start': return Number(old.kind === 'start')
    case 'accessibility': return Number(old.kind === 'accessibility' && now.element === old.element)
    case 'behavior': {
      if (old.kind !== 'behavior' || now.crash !== old.crash) return 0
      return Math.max(...now.checks.flatMap(a => old.checks.map(b =>
        replayed(a, b, earlier.get(a)) ? Infinity : similarity(a, b))))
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
