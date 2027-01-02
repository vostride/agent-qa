import { hash } from 'node:crypto'
import { compare, compareCheck } from '@vostride/answers/compare'
import { crashId, effectId, readingKeys, type Recording } from '@vostride/protocol/cases'
import { crashCheck, crashed, crashTitle, matchesCrash, titleOf } from '@vostride/protocol/crashes'
import { originalCheck, type Case, type Command, type Run, type Scan, type Snapshot, type Violation } from '@vostride/protocol/facts'
import { originalsFor } from '@vostride/protocol/measurements'
import { unchanged } from '@vostride/protocol/occasional'
import { scans } from '@vostride/protocol/scans'
import { bothOrders, controlCount, groupKind, missedTiming, needsOrder, needsTiming, releaseOrder, simultaneous, when } from '@vostride/protocol/timing'
import { publicRecording } from '../inputs.ts'
import { evidence, type Detail, type Proof } from '../report/evidence.ts'
import { markdown } from '../report/markdown.ts'
import { words } from '../sources.ts'
import { matches, page, pair, sameRecording, similarity, type Identity, type KnownBug, type Recorded, type Subject } from './identity.ts'

type Broken = Extract<Case, { answer: 'broken' }>
type Complete = Extract<Scan, { state: 'complete' }>
type Passing = Extract<Case, { answer: 'works' }>
type Reason = { case?: number, text: string }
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
  return [finding({ kind: 'start', bad: run.builds.after.hash, data: probe?.data }, startup.title, [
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

// Saving and reading a recording can change the order of its properties.
const digest = (value: unknown) => hash('sha256', JSON.stringify(value, (_, part: unknown) => {
  if (!part || typeof part !== 'object' || Array.isArray(part) || JSON.isRawJSON(part)) return part
  return Object.fromEntries(Object.keys(part).toSorted().map(key => [key, Reflect.get(part, key)]))
}))
const commandKey = ({ step, command }: Command) => digest([step, command])

function behavior(run: Run, { details, proofs }: Report) {
  const promises = new Map(run.expectations.map(e => [e.id, e]))
  const original = originalCheck(run.recordings)
  const checks = new Map(run.recordings.flatMap(recording => recording.checks.map(check => [check.id, { recording, check }] as const)))
  const before = run.builds.before.hash
  const after = run.builds.after.hash
  const keys = new Map<string, Recorded>()
  const sources = new Map(run.expectations.map(e => [e.id, e.sources.length ? e.sources.map(s =>
    digest([s.from, 'file' in s && [s.file, s.line, s.through, s.under], 'build' in s && s.build,
      'extension' in s && [s.extension, s.search], words(s.words)])) : [digest(words(e.says))]]))

  // A correction can discover a failure of its own. Keep both the actual recording and the one it corrects.
  function recorded(id: string) {
    return keys.getOrInsertComputed(id, () => {
      const { recording } = checks.get(id)!
      const { steps, control } = recording
      const inputs = control && 'step' in control ? [...steps, control.step] : steps
      return {
        check: digest([id, publicRecording(recording, [], {})]),
        sources: sources.get(recording.expectation)!,
        typed: inputs.filter(step => step.do === 'type').map(step => step.text === '[private]' ? null : digest(step.text)),
      }
    })
  }

  const checkOf = (item: Case) => item.check ?? item.previous?.check ?? crashCheck(run, item)

  function subject(id: string, { reading, pair, failure, command }: Proof) {
    const { recording, check } = checks.get(id)!
    const promise = promises.get(recording.expectation)!
    const read = recording.readings[check.reading]!
    const quotes = promise.sources.map(s => words(s.words))
    const deciding = recording.steps.find(s => 'deciding' in s && s.deciding)
    const action = deciding ?? recording.steps.at(-1)
    // An app that has stopped is no longer on any page.
    const address = reading?.place ?? (failure && 'place' in failure ? failure.place : undefined) ?? 'app'
    const file = reading && read && 'file' in read ? read.link : undefined
    const pointer = read && 'pointer' in read ? read.pointer : undefined
    const scope = read && 'in' in read ? read.in : undefined
    const root = effectId(original(id))
    // Independent searches can take different routes to the same page. What they did there still matters.
    const inputs = recording.steps.filter(step => step.do !== 'open' &&
      (step.do !== 'request' || step.method !== 'GET' || step.body !== undefined || step.deciding))
      .map(step => ({ ...step, result: undefined }))
    // Either person can be listed first. Keep each address and field with the person who saw it.
    const fields = readingKeys(check).map(key => {
      const part = pair?.get(key)
      return digest([{ ...recording.readings[key], result: undefined }, part && [part.person, part.place, part.field]])
    }).toSorted()
    // A passing check on one of these pages alone tells us nothing about the other person's result.
    const places = pair && readingKeys(check).map(key => {
      const selector = recording.readings[key]!
      const value = pair.get(key)!
      return JSON.stringify([selector.as, page(value.place), 'file' in selector && selector.link,
        value.field, 'pointer' in selector && selector.pointer, 'in' in selector && selector.in])
    }).toSorted()
    return {
      ...recorded(id),
      original: root === id ? undefined : recorded(root),
      quotation: quotes.length ? quotes : [words(promise.says)],
      place: JSON.stringify(places ?? [page(address), file]),
      address,
      field: reading ? JSON.stringify([reading.field, pointer, scope]) :
        JSON.stringify([failure?.kind, failure?.kind === 'response' && failure.status]),
      person: reading?.person ?? read?.as ?? promise.as ?? '',
      timing: timing(recording),
      action: JSON.stringify({ ...action, path: action && 'path' in action && page(action.path) }, ['do', 'method', 'path', 'role', 'name']),
      inputs: digest([inputs, recording.values, recording.data,
        { ...check, id: undefined, reading: undefined, or: !!check.or, replaces: undefined }, fields]),
      command: command && commandKey(command),
    }
  }

  function lines(item: Broken): Detail[] {
    const promise = promises.get(item.expectation)!
    const result = details(item, { ...promise, sources: [] })
    if (promise.sources.length) result.push(['Promised', promise.sources.map(s => s.words)])
    return result
  }
  function findings(items: Broken[], { hash: failing, recipe }: Snapshot) {
    const groups = Map.groupBy(items, item => {
      const proof = proofs.get(item.restsOn[0]!)!
      return JSON.stringify([crashed(run, item), !!proof.command, item.title, timing(checks.get(checkOf(item)!)!.recording)])
    })
    return groups.values().map(group => {
      const first = group[0]!
      const error = crashed(run, first) ? first.title : undefined
      const marks = group.map(item => {
        const proof = proofs.get(item.restsOn[0]!)!
        const { failed, tried, seen } = item
        const bad: Subject['bad'] = {
          run: run.id, answer: 'broken', failing, recipe, failed, tried, seen, order: releaseOrder(proof.trace), crashTitle: error,
        }
        return { ...subject(checkOf(item)!, proof), good: item.old ? undefined : before, bad }
      })
      return finding({ kind: 'behavior', error, checks: marks }, first.title, group.flatMap(lines))
    }).toArray()
  }

  // One correction can follow another, and each can stand for the whole check before it or for a single error of it.
  function corrects(id: string, old: Subject) {
    for (let target = checks.get(id)!.check.replaces; target; target = checks.get(target)?.check.replaces) {
      const check = effectId(target)
      const { crashTitle } = old.bad
      if (sameRecording(recorded(check), old) && (target === check || crashTitle && target === crashId(check, crashTitle))) return true
    }
    return false
  }

  // A correction can carry the failure of its predecessor without having failed itself.
  const standing = run.cases.flatMap((item, index) => {
    if (item.answer === 'works' || item.previous?.inherited && !item.failed) return []
    const id = checkOf(item)
    if (!id) return []
    const error = item.failed ? crashed(run, item) ? titleOf(run, item.restsOn[0]!) : undefined : item.previous?.crashTitle
    const command = item.failed && proofs.get(item.restsOn[0]!)?.command
    const text = item.answer === 'could not check' ? item.details : item.title
    return [{ id, error, command: command && commandKey(command), reason: { case: index, text } }]
  })

  function leftOpen(old: Subject, match: 'recording' | 'including corrections') {
    return standing.find(now => {
      if (now.error !== old.bad.crashTitle || now.command && now.command !== old.command) return false
      const saved = recorded(now.id)
      if (match === 'recording' || saved.check === old.check) return sameRecording(saved, old)
      // A correction can be the first to confirm an error that the original case still leaves open.
      return sameRecording(recorded(effectId(original(now.id))), old.original ?? old)
    })?.reason
  }

  function accepted(old: Subject) {
    return run.accepted?.some(a => (a.crash ? a.title : undefined) === old.bad.crashTitle &&
      (a.crash !== 'sometimes' || old.bad.failed !== old.bad.tried) && sameRecording(recorded(a.check), old))
  }

  function untried(old: Subject): Reason {
    const index = run.cases.findIndex(item => {
      const id = checkOf(item)
      return id && (sameRecording(recorded(id), old) || corrects(id, old))
    })
    if (index < 0) return { text: 'No case showed that this failure was fixed.' }
    const { previous } = run.cases[index]!
    const text = unchanged(run, old.bad) ? 'The build has not changed since it failed.' :
      previous?.failing && previous.failing !== old.bad.failing ? 'This case refers to a different failing build.' :
        'This case did not prove that the earlier failure was fixed.'
    return { case: index, text }
  }

  function replay(item: Passing) {
    const id = checkOf(item)
    if (!id || item.next?.length) return []
    const { recording, check } = checks.get(id)!
    const { steps } = recording
    const timingOfCase = timing(recording)
    const saved = recorded(id)
    const { previous } = item
    const linked = previous && run.earlier === 'runs/' + previous.run &&
      (previous.failing || previous.answer === 'broken' || previous.answer === 'could not check')
    const reviewed = check.replaces && run.replacements?.some(r =>
      r.expectation === item.expectation && r.check === id && r.answer === 'whole')
    const originals = originalsFor(recording, check, run.readings)
    function result({ reading, pair }: Proof) {
      if (check.or) return pair && compareCheck(check, pair, originals).result
      return compare(check, reading, originals.get(check.reading)).result
    }
    const cited = item.restsOn.map(key => proofs.get(key)!)
    const trials = cited.filter(p => p.trace.purpose === 'first' || p.trace.purpose === 'again')
    if (!trials.length || trials.some(p => p.trace.build !== 'after' || p.trace.eligible === false ||
      missedTiming(steps, p.trace) || result(p) !== 'pass')) return []
    if (simultaneous(steps) && (new Set(trials.map(p => p.trace.id)).size !== 5 ||
      needsOrder(steps) && !bothOrders(trials.map(p => p.trace)))) return []

    const controls = cited.filter(p => p.trace.control === 'on the failing build')
    const baseline = (item.before ?? []).map(key => proofs.get(key)!)
    // When the app stopped there was no old reading to compare, so it can be absent from before.
    for (const trace of run.attempts) {
      if (trace.purpose !== 'before' || !trace.check || checks.get(trace.check)?.recording !== recording) continue
      for (const failure of trace.failures ?? []) if (crashTitle(failure)) baseline.push({ trace, failure })
      if (trace.stop?.cause === 'app') baseline.push({ trace })
    }

    function reproduced(old: Subject, proof: Proof, order = old.bad.order) {
      const { trace, failure, command } = proof
      if (missedTiming(steps, trace) || order && releaseOrder(trace) !== order) return false
      if (old.command) return command && commandKey(command) === old.command && !command.timedOut && !command.leftovers &&
        command.exitCode !== null && command.exitCode !== 0
      if (old.bad.crashTitle) {
        const error = failure?.id ?? trace.stop?.id
        return error && matchesCrash(trace, error, old.bad.crashTitle)
      }
      return trace.eligible !== false && result(proof) === 'fail'
    }

    function proves(old: Subject) {
      const { failing, crashTitle: error } = old.bad
      if (unchanged(run, old.bad) || old.timing !== timingOfCase) return 0
      if (old.command && !trials.every(({ trace }) => trace.commands?.some(c =>
        commandKey(c) === old.command && c.exitCode === 0 && !c.timedOut && !c.leftovers))) return 0

      const exact = sameRecording(saved, old)
      const correction = reviewed && corrects(check.id, old)
      const count = controlCount(steps, { ...old.bad, inherited: !exact || undefined })
      if (linked) {
        if (unchanged(run, previous) || previous.check && previous.crashTitle !== error) return 0
        if (previous.run === old.bad.run && previous.answer === 'broken' && previous.failing !== failing) return 0
        if (!exact && !correction) return 0
        // Seeing the same failure once on a later repair makes that build the one to reproduce it on.
        const again = previous.answer === 'could not check' && previous.run !== old.bad.run &&
          previous.failed === 1 && previous.crashTitle === error
        const needed = again ? Math.max(count, controlCount(steps, previous)) : count
        // A replay of the same case can settle more than one failure, even if the last
        // attempt was inconclusive or another error had taken its place in the meantime.
        if (exact && !previous.inherited && needed === 1) return Infinity
        if (!previous.failing || !again && previous.failing !== failing) return 0
        // History drops the crash title once this case has reproduced it. A wrong value keeps its counts.
        if (previous.control === 'on the failing build' && previous.answer === 'works' &&
          (previous.failed ? previous.crashTitle === error : !!error)) return Infinity
        if (item.control === 'on the failing build' && new Set(controls.filter(p =>
          p.trace.failing === previous.failing && reproduced(old, p, again ? previous.order : old.bad.order))
          .map(p => p.trace.id)).size >= needed) return Infinity
        return 0
      }

      // A later build can still show the bug, but a failure and a pass on the same build show no repair.
      if (before === old.good || before === after) return 0
      const failed = baseline.filter(p => {
        if (p.trace.build !== 'before' || !reproduced(old, p)) return false
        // The same recording or its reviewed correction can show the failure in another place.
        if (exact || correction) return true
        const mark = subject(check.id, p)
        if (mark.inputs !== old.inputs || mark.place !== old.place || !mark.sources.some(s => old.sources.includes(s))) return false
        return !!p.pair || mark.address === old.address && mark.field === old.field && mark.person === old.person
      })
      return new Set(failed.map(p => p.trace.id)).size >= count ? 1 : 0
    }

    // The wrong value that this case showed before it passed can be the one of another search. That proves no fix.
    function resembles(old: Subject) {
      if (old.bad.crashTitle || linked && (!previous.failing || previous.crashTitle)) return 0
      const shown = linked ? [{ proof: trials[0]!, bad: previous }] :
        baseline.filter(p => p.trace.build === 'before' && reproduced(old, p)).map(proof => ({ proof, bad: { ...old.bad, failing: before } }))
      return Math.max(0, ...shown.map(({ proof, bad }) => similarity({ ...subject(check.id, proof), good: after, bad }, old)))
    }
    return [{ item, proves, resembles }]
  }

  function fixes(known: KnownBug[]) {
    const pending = known.flatMap(({ identity }) => identity.kind === 'behavior' ? identity.checks : [])
    const settled = new Map<Subject, string[]>()
    const claims = new Map<Subject, number>()
    const reasons = new Map<Subject, Reason>()
    if (!pending.length) return { settled, claims, reasons }
    const attempts = run.cases.filter(item => item.answer === 'works').flatMap(replay)
    for (const old of pending) {
      const reason = leftOpen(old, 'including corrections')
      if (reason) reasons.set(old, reason)
      else if (accepted(old)) reasons.set(old, { text: 'Accepting the failure does not show a fix.' })
    }
    // One passing case can settle a wrong value and a crash, but not two different checks of the value.
    const groups = Map.groupBy(pending.filter(old => !reasons.has(old)), old => JSON.stringify([old.bad.crashTitle, old.command]))
    for (const group of groups.values()) {
      for (const [old, attempt] of pair(group, attempts, (old, attempt) => attempt.resembles(old))) claims.set(old, attempt.resembles(old))
      for (const [old, attempt] of pair(group, attempts, (old, attempt) => attempt.proves(old))) {
        settled.set(old, attempt.item.restsOn)
        claims.set(old, Math.max(attempt.proves(old), claims.get(old) ?? 0))
      }
    }
    return { settled, claims, reasons }
  }
  const found = findings(run.cases.filter(item => item.answer === 'broken'), run.builds.after)
  const old = findings(run.oldBugs.filter(item => item.answer === 'broken'), run.builds.before)
  return { found, old, fixes, leftOpen, untried }
}

function accessibility(run: Run, { errors }: Report) {
  const scanned = new Map<string, { id: string, seen: Set<string> }>()
  const byId = new Map<string, Complete>()
  for (const { trace, scan } of scans(run)) {
    if (trace.build !== 'after' || scan.state !== 'complete' || !scan.id) continue
    byId.set(scan.id, scan)
    const { seen } = scanned.getOrInsertComputed(visited(scan), () => ({ id: scan.id!, seen: new Set<string>() }))
    for (const node of scan.violations) seen.add(element(node))
  }
  const findings = (run.errors ?? []).map((item, index) => {
    const scan = byId.get(item.scan)!
    return { scan, node: scan.violations[item.violation]!, ...errors[index]! }
  })
  const found = Map.groupBy(findings, row => element(row.node)).entries().map(([key, group]) => {
    const { node, title, scan } = group[0]!
    const pages = [...new Set(group.map(row => visited(row.scan)))]
    return finding({ kind: 'accessibility', element: key, pages, bad: run.builds.after.hash }, title, [
      ['Expected', `The element passes the accessibility rule ${node.rule}.`],
      ['Element', node.text || node.target.join(' ')],
      ...group.flatMap(row => row.lines),
      ['Steps', `Open ${scan.path} as ${scan.as} and check accessibility.`],
    ])
  })
  return { found, scanned }
}

export function bugs(run: Run, known: readonly KnownBug[] = []) {
  // A broken change does not need an independent final review.
  const complete = !run.stop && run.listFinished && (run.lastLook || run.answer === 'broken')
  const report = evidence(run)
  const cases = behavior(run, report)
  const { scanned, found: errors } = accessibility(run, report)
  const found = [...start(run), ...cases.found, ...errors]
  const open = known.filter(bug => bug.open)
  const { settled, claims, reasons: missing } = cases.fixes(open)
  // An old bug is no new finding, but it can be one that is known already.
  const pairs = pair([...found, ...cases.old], open, (now, { identity }) => {
    const score = matches(now.identity, identity)
    // A passing case has first claim too. A different check of the same
    // sentence can break on the same page while this bug is being fixed.
    if (identity.kind === 'behavior' && identity.checks.every(check => (claims.get(check) ?? 0) > score)) return 0
    return score
  })
  for (const [{ identity }, old] of pairs) {
    if (identity.kind === 'accessibility' && old.identity.kind === 'accessibility') {
      const unchanged = old.identity.bad === run.builds.after.hash
      const unresolved = old.identity.pages.filter(key => !complete || unchanged || scanned.get(key)?.seen.has(identity.element) !== false)
      identity.pages = [...new Set(Iterator.concat(identity.pages, unresolved))]
    }
    if (identity.kind === 'behavior' && old.identity.kind === 'behavior') {
      // A new recording cannot displace one whose own case is still open in this report.
      const replaced = new Set<Subject>()
      for (const [now, was] of pair(identity.checks, old.identity.checks, similarity)) {
        if (sameRecording(now, was)) now.typed = now.typed.map((value, i) => value ?? was.typed[i]!)
        else if (cases.leftOpen(was, 'recording')) continue
        replaced.add(was)
      }
      identity.checks.push(...old.identity.checks.filter(check => !replaced.has(check)))
    }
  }
  const matched = new Set(pairs.values())
  const proof = new Map<string, string[]>()
  const reasons = new Map<string, Reason>()
  for (const bug of open) {
    if (matched.has(bug)) continue
    const { id, identity } = bug
    if (!complete) {
      reasons.set(id, { text: 'The run did not finish.' })
      continue
    }
    switch (identity.kind) {
      case 'start': {
        const probe = run.probes?.find(p => p.build === 'after' && !p.stop && p.data === identity.data)
        if (run.startup?.answer === 'works' && probe && identity.bad !== run.builds.after.hash) proof.set(id, [probe.attempt.id])
        else reasons.set(id, { text: 'The new build has not started successfully with the same data.' })
        break
      }
      case 'accessibility': {
        const pages = identity.pages.map(key => scanned.get(key))
        if (pages.some(scan => scan?.seen.has(identity.element))) break
        if (identity.bad !== run.builds.after.hash && pages.every(scan => !!scan)) proof.set(id, pages.map(scan => scan.id))
        else reasons.set(id, { text: 'The new build needs a complete scan of each affected page as the same person.' })
        break
      }
      case 'behavior': {
        const unresolved = identity.checks.find(check => missing.has(check)) ?? identity.checks.find(check => !settled.has(check))
        if (unresolved) reasons.set(id, missing.get(unresolved) ?? cases.untried(unresolved))
        else proof.set(id, [...new Set(identity.checks.flatMap(check => settled.get(check)!))])
        break
      }
    }
  }
  return {
    found: found.map(item => ({ ...item, id: pairs.get(item)?.id })),
    fixed: proof.keys().toArray(), untried: reasons.keys().toArray(), proof, reasons,
  }
}
