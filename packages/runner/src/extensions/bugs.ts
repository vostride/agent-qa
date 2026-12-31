import { compare } from '@vostride/answers/compare'
import { crashed, knownFailure, originalCheck, type Case, type Run, type Scan, type Violation } from '@vostride/protocol/facts'
import { scans } from '@vostride/protocol/scans'
import { evidence, type Detail, type Proof } from '../report/evidence.ts'
import { markdown } from '../report/markdown.ts'
import { words } from '../sources.ts'
import { matches, pair, replayed, similarity, type Identity, type KnownBug, type Subject } from './identity.ts'

type Broken = Extract<Case, { answer: 'broken' }>
type Complete = Extract<Scan, { state: 'complete' }>
type Finding = { identity: Identity, bug: { kind: Identity['kind'], title: string, text: string } }
type Report = ReturnType<typeof evidence>

function finding(identity: Identity, title: string, lines: Detail[]): Finding {
  return { identity, bug: { kind: identity.kind, ...markdown(title, lines) } }
}

function element(node: Violation) {
  const path = [...node.target]
  // A numbered ID can follow the row's position when a list is sorted.
  if (node.ancestry && /^#.*\d/.test(path.at(-1)!)) path[path.length - 1] = node.ancestry
  return JSON.stringify([node.rule, path.map(part => part.replaceAll(/:nth-(?:child|of-type)\(\d+\)/g, ''))])
}

// A complete scan of an error page cannot clear a finding on the requested page.
const page = (scan: Complete) => JSON.stringify([scan.as, scan.path, (scan.status ?? 0) >= 400 ? scan.status : undefined])

function start(run: Run): Finding[] {
  const { startup } = run
  if (startup?.answer !== 'broken') return []
  const probe = run.probes?.find(p => p.stop && startup.restsOn.includes(p.stop.id))
  const steps = [probe?.data ? 'Start the new build with the old data.' : 'Start the new build with an empty data folder.']
  if (probe?.stop?.stage === 'page') steps.push('Open the start page at /.')
  return [finding({ kind: 'start' }, startup.title, [
    ['Expected', 'It starts, as the old build does.'], ['Found', startup.details],
    ['Steps', steps], ['Seen', `${startup.failed} of ${startup.tried} times`],
  ])]
}

function behavior(run: Run, { details, proofs }: Report) {
  const promises = new Map(run.expectations.map(e => [e.id, e]))
  const original = originalCheck(run.recordings)
  const earlier = new Map<Subject, NonNullable<Case['previous']>>()
  const checks = new Map(run.recordings.flatMap(recording => recording.checks.map(check => [check.id, { recording, check }] as const)))

  function subject(item: Case, { trace, reading, failure }: Proof): Subject {
    const promise = promises.get(item.expectation)!
    const id = item.check ?? item.previous?.check ?? trace.check
    const recording = id ? checks.get(id)?.recording : run.recordings.find(r => r.expectation === item.expectation)
    const check = item.check ? checks.get(item.check)?.check : recording?.checks.find(c => !c.given)
    const read = check && recording?.readings[check.reading]
    const quotes = promise.sources.map(s => words(s.words))
    const step = failure?.step ? trace.steps.find(s => s.number === failure.step) : trace.steps.at(-1)
    const action = step && recording?.steps[step.number - 1]
    const address = reading?.place ?? (failure && 'place' in failure && failure.place) ??
      step?.result.after?.path ?? (action && 'path' in action ? action.path : 'start')
    const file = read && 'file' in read ? read.link : undefined
    const pointer = read && 'pointer' in read ? read.pointer : undefined
    const scope = read && 'in' in read ? read.in : undefined
    return {
      quotation: quotes.length ? quotes : [words(promise.says)],
      place: JSON.stringify([address, file]),
      field: reading ? JSON.stringify([reading.field, pointer, scope]) :
        JSON.stringify([failure?.kind, failure?.kind === 'response' && failure.status]),
      person: reading?.person ?? read?.as ?? promise.as ?? '',
      check: JSON.stringify([run.builds.before.hash, item.expectation, check && original(check.id)]),
      run: run.id, build: run.builds.after.hash,
    }
  }

  function lines(item: Broken): Detail[] {
    const promise = promises.get(item.expectation)!
    const result = details(item, { ...promise, sources: [] })
    if (promise.sources.length) result.push(['Promised', promise.sources.map(s => s.words)])
    return result
  }
  const failures = run.cases.filter(item => item.answer === 'broken')
  const groups = Map.groupBy(failures, item => JSON.stringify([crashed(run, item), item.title]))
  const found = groups.values().map(group => {
    const first = group[0]!
    const crash = crashed(run, first)
    const marks = group.map(item => {
      const mark = subject(item, proofs.get(item.restsOn[0]!)!)
      if (item.previous && knownFailure(item.previous) && !!item.previous.crash === crash) earlier.set(mark, item.previous)
      return mark
    })
    return finding({ kind: 'behavior', crash, checks: marks }, first.title, group.flatMap(lines))
  })

  function passed(item: Extract<Case, { answer: 'works' }>) {
    // The control can appear first, and can be the only wrong value in the run.
    const trial = item.restsOn.map(id => proofs.get(id)!).find(p => p.trace.purpose === 'first' || p.trace.purpose === 'again')!
    const mark = subject(item, trial)
    const check = item.check && checks.get(item.check)?.check
    const before = (item.before ?? []).map(id => proofs.get(id)!).flatMap(proof => {
      const { reading, failure, trace } = proof
      if (reading && check && compare(check, reading).result === 'fail') {
        const old = subject(item, proof)
        if (old.place === mark.place) return [{ check: old, crash: false }]
      }
      if (trace.stop?.cause === 'app' || failure && ['response', 'empty page', 'no response', 'exit'].includes(failure.kind)) {
        return [{ check: subject(item, proof), crash: true }]
      }
      return []
    })
    return { mark, before, previous: item.previous }
  }
  function fixes(known: KnownBug[]) {
    const pending = known.flatMap(({ identity }) => identity.kind === 'behavior'
      ? identity.checks.map(check => ({ check, crash: identity.crash })) : [])
    const attempts = pending.length ? run.cases.filter(item => item.answer === 'works').map(passed) : []
    function proof({ check, crash }: typeof pending[number], { mark, before, previous }: ReturnType<typeof passed>) {
      if (knownFailure(previous) && !!previous?.crash === crash) {
        if (replayed(mark, check, previous)) return 4
        // A later, independent report can have replaced the original check IDs.
        return similarity(mark, check)
      }
      return Math.max(0, ...before.filter(b => b.crash === crash).map(b => similarity(b.check, check)))
    }
    const proven = pair(pending, attempts, proof)
    return new Map(proven.entries().map(([old, now]) => [old.check, proof(old, now)]))
  }
  return { found, earlier, fixes }
}

function accessibility(run: Run, { errors }: Report) {
  const scanned = new Map<string, Set<string>>()
  const byId = new Map<string, Complete>()
  for (const { trace, scan } of scans(run)) {
    if (trace.build !== 'after' || scan.state !== 'complete') continue
    if (scan.id) byId.set(scan.id, scan)
    const seen = scanned.getOrInsertComputed(page(scan), () => new Set())
    for (const node of scan.violations) seen.add(element(node))
  }
  const findings = (run.errors ?? []).map((item, index) => {
    const scan = byId.get(item.scan)!
    return { scan, node: scan.violations[item.violation]!, ...errors[index]! }
  })
  const found = Map.groupBy(findings, row => element(row.node)).entries().map(([key, group]) => {
    const { node, title, scan } = group[0]!
    const pages = [...new Set(group.map(row => page(row.scan)))]
    return finding({ kind: 'accessibility', element: key, pages }, title, [
      ['Expected', `The element passes the accessibility rule ${node.rule}.`],
      ['Element', node.text || node.target.join(' ')],
      ...group.flatMap(row => row.lines),
      ['Steps', `Open ${scan.path} as ${scan.as} and check accessibility.`],
    ])
  })
  return { found, scanned }
}

export function bugs(run: Run, known: readonly KnownBug[] = []) {
  const report = evidence(run)
  const cases = behavior(run, report)
  const { scanned, found: errors } = accessibility(run, report)
  const found = [...start(run), ...cases.found, ...errors]
  const open = known.filter(bug => bug.open)
  const settled = cases.fixes(open)
  const pairs = pair(found, open, (now, { identity }) => {
    const score = matches(now.identity, identity, cases.earlier)
    // A passing replay has first claim too. A different check of the same
    // sentence can break on the same page while this bug is being fixed.
    if (identity.kind === 'behavior' && identity.checks.every(check => (settled.get(check) ?? 0) > score)) return 0
    return score
  })
  for (const [{ identity }, old] of pairs) {
    if (identity.kind === 'accessibility' && old.identity.kind === 'accessibility') {
      const unresolved = old.identity.pages.filter(key => scanned.get(key)?.has(identity.element) !== false)
      identity.pages = [...new Set(Iterator.concat(identity.pages, unresolved))]
    }
  }
  const matched = new Set(pairs.values())
  const remaining = open.filter(bug => !matched.has(bug))
  function fixed({ identity }: KnownBug) {
    switch (identity.kind) {
      case 'start': return run.startup?.answer === 'works'
      case 'accessibility': return identity.pages.every(key => scanned.get(key)?.has(identity.element) === false)
      case 'behavior': return identity.checks.every(check => settled.has(check))
    }
  }
  const result = Object.groupBy(remaining, bug => fixed(bug) ? 'fixed' : 'untried')
  return {
    found: found.map(item => ({ ...item, id: pairs.get(item)?.id })),
    fixed: (result.fixed ?? []).map(bug => bug.id),
    untried: (result.untried ?? []).map(bug => bug.id),
  }
}
