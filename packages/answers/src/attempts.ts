import { onPage, readingKeys, type Check, type Recording, when } from '@vostride/protocol/cases'
import { byHand, ownFailure, type Case, type Next, type SavedExpectation } from '@vostride/protocol/facts'
import { intermittentCrash } from '@vostride/protocol/occasional'
import { bothOrders, needsOrder, releaseOrder, simultaneous } from '@vostride/protocol/timing'
import { controlFor, retry, type Pending } from './attempts/controls.ts'
import { dependsOnOrder, nextTrial, paired, retryMisses } from './attempts/rounds.ts'
import { picture, problem, trials, unreadable, type Facts, type Seen, type Trial } from './attempts/trials.ts'
import { matchesPrevious, sameReadings, sameRefusals } from './compare.ts'

export type RecordedCase = {
  expectation: SavedExpectation
  recording: Recording
  previous?: ReadonlyMap<string, NonNullable<Case['previous']>>
  seen?: Seen
}

function matched(recording: Recording, check: Check, failures: Trial[], old: Trial) {
  if (old.absent || old.problem) return false
  const shown = (t: Trial) => t.readings.get(check.id)!
  return failures.some(failed => {
    if (!sameRefusals(recording, failed.crash ? undefined : check, old.refused, failed.refused)) return false
    if (failed.crash) {
      const { title, step } = failed.crash
      return old.crashes.some(c => c.title === title && c.step === step && !c.accepted === !old.crash?.accepted)
    }
    return !old.crash && old.results.get(check.id)!.result === 'fail' &&
      sameReadings(check, shown(failed), shown(old), failures.map(shown))
  })
}

function pairs(after: number, before: number, count: number) {
  const next: Next = []
  for (let i = 0; i < count; i++) {
    if (i >= after) next.push({ purpose: i ? 'again' : 'first', build: 'after' })
    if (i >= before) next.push({ purpose: 'before', build: 'before' })
  }
  return next
}

function unsettled(details: string, next: Next, remedy = 'Repeat the case on fresh data.'): Pending {
  return { reason: 'not settled', details, remedy, next }
}

function interruptionDetails(stop: NonNullable<Facts['stop']>, { fresh, before, controls }: ReturnType<typeof trials>) {
  if (fresh.length || before.length || controls.length) {
    return stop === 'stopped' ? 'The case was stopped.' : 'Time ran out during this case.'
  }
  return stop === 'stopped' ? 'Verification was stopped before this case started.' : 'Time ran out before this case started.'
}

function evidence(check: Check, t: Trial) {
  const failure = t.trace.failures?.[0]
  if (!t.crash && failure?.kind === 'extension') return failure.id
  return t.crash?.id ?? t.results.get(check.id)?.reading ?? t.trace.stop?.id ?? t.trace.failures?.[0]?.id
}

// Every attempt needs a bug in the report that says what stopped it. One cause can fail many requests
// of the same attempt, so what only ever comes together with a bug that is there already gets none of its own.
function errorTitles(fresh: Trial[], own: string | undefined, separate: (string | undefined)[]) {
  const attempts = fresh.map(t => t.crashes.filter(c => !c.accepted)).filter(errors => errors.length)
  const came = (title?: string): title is string => attempts.some(errors => errors.some(c => c.title === title))
  const titles = new Set([own].filter(came))
  const open = separate.filter(came)
  for (const errors of attempts) {
    const stops = errors.filter(c => !c.background)
    const causes = stops.length ? stops : errors
    if (!causes.some(c => titles.has(c.title) || open.includes(c.title))) titles.add(causes[0]!.title)
  }
  // A new one takes the place of the check before one that had a case of its own.
  return [...titles, ...open]
}

function study(check: Check, data: ReturnType<typeof trials>, subject: RecordedCase, title?: string, separate?: Case['previous']) {
  const { fresh, before, visit } = data
  const crash = title !== undefined
  function obstacle(t: Trial) {
    // A completed search can show the app responded even if the value is ambiguous.
    const readings = t.readings.get(check.id)
    return crash && readings?.size === readingKeys(check).length && readings.values().every(r => r.state !== 'not read')
      ? t.problem : problem(t, check)
  }
  const eligible = (t: Trial) => t.crash ? crash : !obstacle(t)
  const valid = fresh.filter(eligible)
  const original = before.filter(eligible)
    .toSorted((a, b) => Number(!!a.absent) - Number(!!b.absent))
  const inherited = (found: Trial[]) => original.some(t => !t.crash?.accepted && matched(subject.recording, check, found, t))
  const shown = valid.flatMap(t => {
    if (!crash) return t.results.get(check.id)!.result === 'fail' ? t : []
    const error = t.crashes.find(c => c.title === title && !c.accepted)
    return error ? { ...t, crash: error } : []
  })
  const old = inherited(shown)
  // Only unaccepted errors on the same side of the change confirm each other, once per attempt.
  const others = crash ? valid.filter(t => t.crash && !shown.some(s => s.trace === t.trace)) : []
  const confirming = others.filter(t => !t.crash!.accepted && (subject.expectation.basis === 'current' || inherited([t]) === old))
  const seen = !crash && subject.seen?.readings[check.reading] && visit && !problem(visit, check) &&
    visit.results.get(check.id)!.result === 'fail' ? visit.readings.get(check.id)?.get(check.reading) : undefined
  // The next repair remembers the first cited value and order, so cite a failure that is known already. Prefer a match
  // on its own before allowing for parts that vary across attempts, such as a time.
  const previous = separate ?? subject.previous?.get(check.id)
  const comparable = !crash && ownFailure(previous) && !previous?.crash ? shown : []
  const readings = (t: Trial) => t.readings.get(check.id)!
  const matching = (replays?: Trial[]) => comparable.filter(t => matchesPrevious(check, previous, readings(t), replays?.map(readings)))
  const exact = matching()
  const same = exact.length ? exact : matching(comparable)
  const repeated = same.length > 0
  const first = shown.length ? shown : valid
  const examples = repeated ? same : first
  const example = examples.find(t => picture(t, check)) ?? examples[0]
  const cited = example && shown.length && example !== first[0] && (repeated || subject.recording.steps.some(when))
    ? [example, ...first.filter(t => t !== example)] : first
  const image = example && picture(example, check)
  const comparison = !crash && example?.results.get(check.id)
  const hash = previous?.failing
  const source = {
    expectation: subject.expectation.id, check: separate ? undefined : check.id, title: subject.recording.ifBroken,
    restsOn: [...cited, ...confirming].map(t => evidence(check, t)!),
    before: original.flatMap(t => t.crashes.find(c => c.title === title)?.id ?? evidence(check, t) ?? []),
    failed: shown.length + confirming.length, tried: valid.length, old,
    ...(confirming.length && { seen: shown.length }),
    ...(image && { picture: image }),
    ...(comparison && { missing: comparison.missing, tooMuch: comparison.tooMuch }),
    ...(comparison && comparison.limitation && { limitation: comparison.limitation }),
    ...(previous && { previous }), ...(hash && { failing: { folder: 'builds/failing/' + hash, hash } }),
  }
  const inconsistent = (items: Trial[]) => {
    const failed = (t: Trial) => crash ? !!t.crash : !t.crash && !t.absent && t.results.get(check.id)!.result === 'fail'
    return items.some(failed) && items.some(t => !failed(t))
  }
  const full = seen && subject.seen?.full
  const intermittentCrash = !crash && original.length > 0 && before.some(t => t.crash)
  // Each of several errors came only now and then, so one good replay can miss what half a fix has left.
  const several = subject.previous?.values().some(p => p.answer !== 'works' && p.seen)
  const need = full || several || intermittentCrash || others.length || inconsistent(valid) || inconsistent(original) ? 5
    : shown.length ? 2 : 1
  const incomplete = fresh.find(obstacle)
  // What holds needs no comparison. Whether a failure is new does.
  const issue = incomplete ? obstacle(incomplete) : shown.length ? before.values().map(obstacle).find(Boolean) : undefined
  // Any error in the attempt can explain the same interruption on the original build, even an accepted one.
  const failures = crash ? valid.flatMap(t => t.crashes.map(crash => ({ ...t, crash }))) : shown
  return { source, check, crash, issue, incomplete, seen, need, valid, original, failures, repeated }
}

type Study = ReturnType<typeof study>

function nextPairs(studies: Study[], data: ReturnType<typeof trials>): Next {
  const eligible = studies.filter(s => !s.issue)
  if (!eligible.length) return []
  const { fresh, before } = data
  // An accepted crash still interrupted the reading, so it could have hidden a wrong value.
  const retry = fresh.some(t => t.crash?.accepted) ? 5 : 0
  const size = Math.max(fresh.length, before.length, retry, data.repeat, ...eligible.map(s => s.need))
  return pairs(fresh.length, before.length, Math.min(5, size))
}

// Each trial exercises all checks. Share its request, including when two checks
// need five copies of the same saved build.
function requests(cases: Case[]): Next {
  const next = new Map<string, Next>()
  for (const item of cases) {
    for (const [key, list] of Map.groupBy(item.next ?? [], n => JSON.stringify(n))) {
      if (list.length > (next.get(key)?.length ?? 0)) next.set(key, list)
    }
  }
  const all = Array.from(next.values()).flat()
  const playable = all.filter(n => 'purpose' in n)
  return playable.length ? playable : all
}

export function assess(subject: RecordedCase, facts: Facts): { cases: Case[], next: Next } {
  const { recording, expectation, seen } = subject
  const attempts = trials(recording, facts, seen, subject.previous)
  const together = simultaneous(recording.steps)
  const data = recording.steps.some(when) ? {
    ...attempts, fresh: retryMisses(attempts.fresh), before: retryMisses(attempts.before),
  } : attempts
  const { fresh, controls } = data
  // A missed release does not make an accepted crash occasional again.
  if (fresh.length >= 5 && fresh.every(t => t.crash?.accepted === 'sometimes')) for (const t of fresh) delete t.crash!.accepted
  const effects = recording.checks.filter(c => !c.given)
  const studies = effects.map(check => study(check, data, subject))
  const hasFailure = studies.some(s => s.failures.length)
  const { check: first, source: primary } = studies[0]!
  const separate = subject.previous?.values().filter(p => p.check).toArray() ?? []
  // A confirmed crash can return alongside a readable value, even if the original now fails too.
  const withReturned = (t: Trial) => ({ ...t, crashes: [...t.crashes, ...data.recurring.get(t.trace.id) ?? []] })
  const errors = fresh.map(withReturned).map(t => ({ ...t, crash: t.crashes.find(c => !c.accepted) ?? t.crashes[0] }))
  const own = primary.previous?.crashTitle
  const titles = errorTitles(errors, own, separate.map(p => p.crashTitle))
  if (titles.length) {
    // What the page shows still counts beside an error that came back, unless that error had the place of the check.
    const returned = data.recurring.values().some(crashes => crashes.some(c => separate.some(p => p.crashTitle === c.title)))
    if (!hasFailure && (!returned || titles.includes(own!))) studies.length = 0
    // The original shows it beside its readings, so it says nothing about another error.
    const before = data.before.map(withReturned)
    studies.push(...titles.map(title => study(first, { ...data, fresh: errors, before }, subject, title)))
  } else if (!primary.failed && primary.tried >= (together ? 5 : 1)) {
    // The same recording can test different builds or release orders. Failures seen together still need separate cases.
    for (const prior of separate.filter(intermittentCrash)) {
      if (!together && (prior.seen || prior.failing === primary.previous?.failing)) continue
      studies.push(study(first, data, subject, undefined, prior))
    }
  }
  const blocked = studies.every(s => s.issue) || data.before.some(t => t.problem?.reason === 'no way to try it')
  const pairs = !together ? nextPairs(studies, data) : blocked ? [] :
    nextTrial(recording, data, attempts, !!data.repeat || studies.some(s => s.failures.length))

  function result(item: Study): Case {
    const { source, check, crash, issue, incomplete, seen: discrepancy, original, failures } = item
    const { previous, failed, tried, restsOn } = source
    // Only one failure can have the place of the check.
    const proof = crash && (hasFailure || item !== studies[0])
      ? { ...source, check: undefined, previous: undefined, failing: undefined } : source
    function pending(action: Pending, ids = restsOn, extension = false): Extract<Case, { answer: 'could not check' }> {
      const plan = facts.stop ? {
        reason: facts.stop, details: interruptionDetails(facts.stop, attempts),
        remedy: 'Repeat the verification.', next: [],
        // One that never answers can use up the time, and another run would wait for it again.
        ...(extension && { details: action.details, remedy: action.remedy }),
      } : action
      return { ...proof, answer: 'could not check', ...plan, restsOn: ids }
    }

    const matchedTrials = paired(recording, item.valid, original)
    const dependent = !!failed && !crash && matchedTrials && dependsOnOrder(original.values()
      .filter(t => !t.absent && !t.crash)
      .map(t => ({ order: releaseOrder(t.trace), result: t.results.get(check.id)!.result })))
    // The old result can first depend on the order during a repair, even for a hand-written case.
    // What a partial fix showed only once can be new as well. Both need a confirmation of this very result.
    const known = item.repeated && (!!previous?.confirmation || !dependent && !previous?.established)
    const review = !known && (dependent || !crash && (!byHand(expectation, recording) || expectation.basis === 'idea'))
    if (pairs.length && !facts.stop) {
      return pending(unsettled(failed ? 'The failure needs another comparison.' : 'The comparison is unfinished.', pairs))
    }
    if (original.some(t => t.crash && !matched(recording, check, failures, t)) ||
      (failed && !matchedTrials && data.before.some(t => t.crash))) {
      return pending(unsettled('The original build stopped before a comparable result.', []))
    }
    if (dependent && expectation.basis !== 'current') {
      // These trials say nothing about the change. Leave the author free to submit an invariant.
      const { failed, tried, ...open } = pending(retry({
        reason: 'does not fit', details: 'On the old build this also depends on who is first.',
        remedy: 'Check what holds whoever is first, such as that one of the two is refused.',
      }))
      return { ...open, old: false }
    }
    if (failed >= 2 && matchedTrials) {
      if (!crash && !source.picture && readingKeys(check).some(key => onPage(recording.readings[key]!))) {
        return pending(retry(unreadable('No picture of the failure was kept.')))
      }
      return {
        ...proof, answer: 'broken', failing: facts.builds.after,
        ...(review && { next: [{ ask: 'second look' as const }] }),
      }
    }
    if (issue) {
      const id = incomplete && evidence(check, incomplete)
      const action = retry(issue)
      // The author can't replace a failure alone, also where the old build shows nothing to compare it with.
      if (failed && review) action.next = [{ ask: 'second look' }]
      return pending(action, id ? [...restsOn, id] : restsOn, incomplete?.trace.failures?.[0]?.kind === 'extension')
    }
    if (!tried && fresh.length && fresh.every(t => t.crash?.accepted)) {
      return pending(unsettled('An accepted crash prevented this check.', []), fresh.map(t => t.crash!.id))
    }
    if (!tried || failed && !matchedTrials) return pending(unsettled('The case still needs matched attempts on both builds.', []))
    if (failed) return pending(unsettled('The failure happened only once.', [{ ask: 'another recording' }],
      'Record all the conditions needed to reproduce it.'))
    if (together && (tried !== 5 || needsOrder(recording.steps) && !bothOrders(item.valid.map(t => t.trace)))) {
      const stops = fresh.flatMap(t => t.crash?.accepted ? t.crash.id : [])
      if (stops.length) return pending(unsettled('An accepted crash prevented this check.', []), [...restsOn, ...stops])
      return pending(unsettled('The case needs five complete trials with the requested timing.', []))
    }
    if (discrepancy) {
      const full = seen?.full
      return pending(unsettled(
        full ? 'The visit failed but all five complete replays passed.' : 'The visit failed but the shorter recording passed.',
        [{ ask: full ? 'second look' : 'full recording' }],
        full ? 'Have an independent reader explain the difference.' : 'Repeat the complete sequence from the visit.',
      ), [discrepancy.id, ...restsOn])
    }
    if (previous?.control || (hasFailure && !previous?.failing)) return { ...source, answer: 'works' }
    // The old build can have had the same crash all along.
    if (!together && intermittentCrash(previous) && !matchedTrials && !data.before.some(t => t.crash)) {
      return pending(unsettled('The case still needs matched attempts on both builds.', []))
    }
    const control = controlFor(recording, controls, check, previous)
    if ('reason' in control) return pending(control)
    return { ...source, answer: 'works', control: control.control, restsOn: [...restsOn, ...control.readings] }
  }

  const cases = studies.map(result)
  // A reproduced failure tests the whole recording. Only the check that failed
  // owns the saved build and can cite its control.
  if (cases.some(c => (c.control ?? c.previous?.control) === 'on the failing build')) {
    for (const [i, item] of cases.entries()) {
      if (item.answer === 'could not check' && item.reason === 'never failed' && !item.failing && !item.previous?.failed) {
        cases[i] = { ...studies[i]!.source, answer: 'works' }
      }
    }
  }
  const stopped = facts.stop || together && cases.some(c => c.answer === 'could not check' && c.reason === 'no way to try it')
  const next = stopped ? [] : pairs.length ? pairs : requests(cases)
  return { cases, next: together && next.some(n => 'purpose' in n) ? next.slice(0, 1) : next }
}
