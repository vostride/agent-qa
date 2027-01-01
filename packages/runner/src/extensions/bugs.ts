import { hash } from 'node:crypto'
import { compare, compareCheck } from '@vostride/answers/compare'
import { crashId, effectId, readingKeys, type Recording } from '@vostride/protocol/cases'
import { crashed, crashTitle, failedStart } from '@vostride/protocol/crashes'
import { knownFailure, originalCheck, type Case, type Run, type Scan, type Violation } from '@vostride/protocol/facts'
import { originalsFor } from '@vostride/protocol/measurements'
import { scans } from '@vostride/protocol/scans'
import { groupKind, needsTiming, when } from '@vostride/protocol/timing'
import { publicRecording } from '../inputs.ts'
import { evidence, type Detail, type Proof } from '../report/evidence.ts'
import { markdown } from '../report/markdown.ts'
import { words } from '../sources.ts'
import { matches, page, pair, type Identity, type KnownBug, type Subject } from './identity.ts'

type Broken = Extract<Case, { answer: 'broken' }>
type Complete = Extract<Scan, { state: 'complete' }>
type Behavior = Extract<Identity, { kind: 'behavior' }>
type Repair = Behavior & { acceptedSometimes?: boolean }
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
const visited = (scan: Complete) => JSON.stringify([scan.as, scan.path, (scan.status ?? 0) >= 400 ? scan.status : undefined])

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

// The replacement shares the original check's identity, but must still exercise its timing.
function timing(recording?: Recording) {
  const kinds = new Set(recording?.steps.flatMap((step, i, steps) => when(step) && needsTiming(steps, i + 1)
    ? [groupKind([steps[i - 1]!, step])] : []))
  return [...kinds].toSorted().join(',') || undefined
}

function behavior(run: Run, { details, proofs }: Report) {
  const promises = new Map(run.expectations.map(e => [e.id, e]))
  const original = originalCheck(run.recordings)
  const checks = new Map(run.recordings.flatMap(recording => recording.checks.map(check => [check.id, { recording, check }] as const)))
  const before = run.builds.before.hash
  const after = run.builds.after.hash
  // A crash that came only sometimes beside a wrong value stays open in a case of its own.
  const crashing = new Set(run.cases.flatMap(({ previous }) => previous?.check ? [original(previous.check)] : []))

  function subject(item: Case, { trace, reading, pair, failure }: Proof, builds: Pick<Subject, 'good' | 'bad'>): Subject {
    const promise = promises.get(item.expectation)!
    const id = item.check ?? item.previous?.check ?? trace.check
    const recording = id ? checks.get(id)?.recording : run.recordings.find(r => r.expectation === item.expectation)
    const check = item.check ? checks.get(item.check)?.check : recording?.checks.find(c => !c.given)
    const read = check && recording?.readings[check.reading]
    const quotes = promise.sources.map(s => words(s.words))
    const action = recording?.steps.find(s => 'deciding' in s && s.deciding) ?? recording?.steps.at(-1)
    // An app that has stopped is no longer on any page.
    const address = reading?.place ?? (failure && 'place' in failure ? failure.place : undefined) ?? 'app'
    const file = reading && read && 'file' in read ? read.link : undefined
    const pointer = read && 'pointer' in read ? read.pointer : undefined
    const scope = read && 'in' in read ? read.in : undefined
    const saved = checks.get(effectId(original(check!.id)))!
    const { steps, control } = saved.recording
    const inputs = control && 'step' in control ? [...steps, control.step] : steps
    // A passing check on one of these pages alone tells us nothing about the other person's result.
    const places = pair && check && recording && readingKeys(check).map(key => {
      const selector = recording.readings[key]!
      const value = pair.get(key)!
      return JSON.stringify([selector.as, page(value.place), 'file' in selector && selector.link,
        value.field, 'pointer' in selector && selector.pointer, 'in' in selector && selector.in])
    }).toSorted()
    return {
      quotation: quotes.length ? quotes : [words(promise.says)],
      place: JSON.stringify(places ?? [page(address), file]),
      address,
      field: reading ? JSON.stringify([reading.field, pointer, scope]) :
        JSON.stringify([failure?.kind, failure?.kind === 'response' && failure.status]),
      person: reading?.person ?? read?.as ?? promise.as ?? '',
      timing: timing(recording),
      action: JSON.stringify({ ...action, path: action && 'path' in action && page(action.path) }, ['do', 'method', 'path', 'role', 'name']),
      // A replay can reveal a field that was hidden before. Compare each visible input separately.
      check: hash('sha256', JSON.stringify([saved.check.id, publicRecording(saved.recording, [], {})])),
      typed: inputs.filter(step => step.do === 'type').map(step => step.text === '[private]' ? null : hash('sha256', step.text)),
      ...builds,
    }
  }

  function lines(item: Broken): Detail[] {
    const promise = promises.get(item.expectation)!
    const result = details(item, { ...promise, sources: [] })
    if (promise.sources.length) result.push(['Promised', promise.sources.map(s => s.words)])
    return result
  }
  function findings(items: Broken[], bad: string) {
    const groups = Map.groupBy(items, item => {
      const check = item.check ?? proofs.get(item.restsOn[0]!)!.trace.check
      return JSON.stringify([crashed(run, item), item.title, timing(check ? checks.get(check)?.recording : undefined)])
    })
    return groups.values().map(group => {
      const first = group[0]!
      const error = crashed(run, first) ? first.title : undefined
      const marks = group.map(item => {
        const mark = subject(item, proofs.get(item.restsOn[0]!)!, { good: item.old ? undefined : before, bad })
        if (error && item.failed === item.tried) mark.stoppedEveryTime = true
        return mark
      })
      return finding({ kind: 'behavior', error, checks: marks }, first.title, group.flatMap(lines))
    }).toArray()
  }

  // A case that holds now proves a fix if it failed in the earlier run or on the old build.
  // Each list is good for one bug.
  function repaired(item: Extract<Case, { answer: 'works' }>, errors: Set<string | undefined>): Repair[][] {
    const { previous } = item
    const id = item.check ?? previous?.check
    if (!id) return []
    const { recording, check } = checks.get(id)!
    const first = item.check ? original(id) : crashId(id, previous!.crashTitle!)
    // A separate crash still leaves the ticket open when a fresh failure prevents another replacement.
    if (run.cases.some(c => c.answer === 'could not check' &&
      (c.check === first || c.previous?.check && crashId(c.previous.check, c.previous.crashTitle!) === first))) return []
    if (check.or) {
      const originals = originalsFor(recording, check, run.readings)
      const trials = item.restsOn.map(id => proofs.get(id)!).filter(p => p.trace.purpose === 'first' || p.trace.purpose === 'again')
      if (!trials.length || !trials.every(p => p.pair && compareCheck(check, p.pair, originals).result === 'pass')) return []
    }
    if (previous && knownFailure(previous)) {
      // The control can appear first, and can be the only wrong value in the run.
      const trial = item.restsOn.map(id => proofs.get(id)!).find(p => p.trace.purpose === 'first' || p.trace.purpose === 'again')!
      const mark = subject(item, trial, { good: after, bad: previous.failing! })
      // One that stands for an error alone says nothing about the rest of the recording.
      const alone = !checks.has(first)
      const error = alone ? first.slice(first.indexOf(' ') + 1) : previous.crashTitle
      const held: Repair[][] = [[{ kind: 'behavior', error, checks: [mark] }]]
      // Half a fix can turn one failure into another. Only this recording can settle both.
      if (!alone && !crashing.has(first)) for (const other of errors) {
        if (other === error) continue
        const accepted = run.accepted?.filter(a => original(a.check) === first && (a.crash ? a.title : undefined) === other)
        if (accepted?.some(a => a.crash !== 'sometimes')) continue
        held.push([{ kind: 'behavior', error: other, checks: [{ ...mark, quotation: [] }], acceptedSometimes: !!accepted?.length }])
      }
      return held
    }
    const failed = (item.before ?? []).map(id => proofs.get(id)!).filter(({ reading, pair }) =>
      reading && (pair ? compareCheck(check, pair) : compare(check, reading)).result === 'fail')
    // The case leaves out the attempts in which the old build crashed, because there was nothing to compare.
    for (const trace of run.attempts) {
      if (trace.purpose !== 'before' || !trace.check || checks.get(trace.check)?.recording !== recording) continue
      const failure = trace.failures?.find(crashTitle)
      if (failure || trace.stop?.cause === 'app') failed.push({ trace, failure })
    }
    const groups = Map.groupBy(failed, ({ reading, failure }) => reading ? undefined : failure ? crashTitle(failure) : failedStart)
    return groups.entries().map(([error, proofs]) => proofs.map((proof): Behavior =>
      ({ kind: 'behavior', error, checks: [subject(item, proof, { good: after, bad: before })] }))).toArray()
  }
  function fixes(known: KnownBug[]) {
    const pending = known.flatMap(({ identity }) => identity.kind === 'behavior'
      ? identity.checks.map(check => ({ ...identity, checks: [check] })) : [])
    const errors = new Set(pending.map(p => p.error))
    const attempts = pending.length ? run.cases.filter(item => item.answer === 'works').flatMap(item => repaired(item, errors)) : []
    const proof = (old: Behavior, now: Repair[]) => Math.max(0, ...now.map(n =>
      n.acceptedSometimes && !old.checks[0]!.stoppedEveryTime ? 0 : matches(n, old)))
    return new Map(pair(pending, attempts, proof).entries().map(([old, now]) => [old.checks[0]!, proof(old, now)]))
  }
  const found = findings(run.cases.filter(item => item.answer === 'broken'), after)
  const old = findings(run.oldBugs.filter(item => item.answer === 'broken'), before)
  return { found, old, fixes }
}

function accessibility(run: Run, { errors }: Report) {
  const scanned = new Map<string, Set<string>>()
  const byId = new Map<string, Complete>()
  for (const { trace, scan } of scans(run)) {
    if (trace.build !== 'after' || scan.state !== 'complete') continue
    if (scan.id) byId.set(scan.id, scan)
    const seen = scanned.getOrInsertComputed(visited(scan), () => new Set())
    for (const node of scan.violations) seen.add(element(node))
  }
  const findings = (run.errors ?? []).map((item, index) => {
    const scan = byId.get(item.scan)!
    return { scan, node: scan.violations[item.violation]!, ...errors[index]! }
  })
  const found = Map.groupBy(findings, row => element(row.node)).entries().map(([key, group]) => {
    const { node, title, scan } = group[0]!
    const pages = [...new Set(group.map(row => visited(row.scan)))]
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
  // An old bug is no new finding, but it can be one that is known already.
  const pairs = pair([...found, ...cases.old], open, (now, { identity }) => {
    const score = matches(now.identity, identity)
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
  function state({ identity }: KnownBug) {
    switch (identity.kind) {
      case 'start': return run.startup?.answer === 'works' ? 'fixed' : 'untried'
      case 'accessibility': {
        const seen = new Set(identity.pages.map(key => scanned.get(key)?.has(identity.element)))
        return seen.has(true) ? 'still there' : seen.has(undefined) ? 'untried' : 'fixed'
      }
      case 'behavior': return identity.checks.every(check => settled.has(check)) ? 'fixed' : 'untried'
    }
  }
  const result = Object.groupBy(remaining, state)
  return {
    found: found.map(item => ({ ...item, id: pairs.get(item)?.id })),
    fixed: (result.fixed ?? []).map(bug => bug.id),
    untried: (result.untried ?? []).map(bug => bug.id),
  }
}
