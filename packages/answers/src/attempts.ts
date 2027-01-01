import { onPage, readingKeys, type Check, type Recording, when } from '@vostride/protocol/cases'
import { intermittentCrash } from '@vostride/protocol/crashes'
import { knownFailure, type Case, type Next, type SavedExpectation } from '@vostride/protocol/facts'
import { controlFor, retry, type Pending } from './attempts/controls.ts'
import { picture, problem, trials, unreadable, type Facts, type Seen, type Trial } from './attempts/trials.ts'
import { sameReadings, sameRefusals } from './compare.ts'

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
    if (failed.crash) return old.crash?.kind === failed.crash.kind && old.crash.step === failed.crash.step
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

function study(check: Check, data: ReturnType<typeof trials>, subject: RecordedCase, crash: boolean) {
  const { fresh, before, visit } = data
  function obstacle(t: Trial) {
    // A completed search can show the app responded even if the value is ambiguous.
    const readings = t.readings.get(check.id)
    return crash && readings?.size === readingKeys(check).length && readings.values().every(r => r.state !== 'not read')
      ? t.problem : problem(t, check)
  }
  const eligible = (t: Trial) => t.crash ? crash : !obstacle(t)
  const valid = fresh.filter(eligible)
  const failures = valid.filter(t => crash ? t.crash && !t.crash.accepted : t.results.get(check.id)!.result === 'fail')
  const seen = !crash && subject.seen?.readings[check.reading] && visit && !problem(visit, check) &&
    visit.results.get(check.id)!.result === 'fail' ? visit.readings.get(check.id)?.get(check.reading) : undefined
  const original = before.filter(eligible)
    .toSorted((a, b) => Number(!!a.absent) - Number(!!b.absent))
  const old = original.some(t => !t.crash?.accepted && matched(subject.recording, check, failures, t))
  const first = failures.length ? failures : valid
  const example = first.find(t => picture(t, check)) ?? first[0]
  // The first cited failure supplies both the picture and the order for an independent replay.
  const cited = example && failures.length && example !== first[0] && subject.recording.steps.some(when)
    ? [example, ...first.filter(t => t !== example)] : first
  const image = example && picture(example, check)
  const comparison = !crash && example?.results.get(check.id)
  const previous = subject.previous?.get(check.id)
  const hash = previous?.failing
  const source = {
    expectation: subject.expectation.id, check: check.id, title: subject.recording.ifBroken,
    restsOn: cited.map(t => evidence(check, t)!), before: original.flatMap(t => evidence(check, t) ?? []),
    failed: failures.length, tried: valid.length, old,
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
  const need = full || intermittentCrash || inconsistent(valid) || inconsistent(original) ? 5 : failures.length ? 2 : 1
  const incomplete = fresh.find(obstacle)
  // What holds needs no comparison. Whether a failure is new does.
  const issue = incomplete ? obstacle(incomplete) : failures.length ? before.values().map(obstacle).find(Boolean) : undefined
  return { source, check, crash, issue, incomplete, seen, need, original, failures }
}

type Study = ReturnType<typeof study>

// A check can ask for too much without anybody noticing while the bug lasts. After the fix it then fails with another
// value. Where it still finds nothing, the fix may show the result elsewhere on the page.
function unchanged({ check, failures, source: { previous } }: Study) {
  if (previous?.actual === undefined) return false
  const values = check.or ? previous.actual : [previous.actual]
  if (!Array.isArray(values) || values.length !== readingKeys(check).length) return false
  const before = new Map(readingKeys(check).map((key, i) => [key, { state: 'read' as const, value: JSON.stringify(values[i]) }]))
  const shown = failures.map(t => t.readings.get(check.id)!)
  return shown.some(reading => sameReadings(check, reading, before, shown))
}

function nextPairs(studies: Study[], data: ReturnType<typeof trials>): Next {
  const eligible = studies.filter(s => !s.issue)
  if (!eligible.length) return []
  const { fresh, before } = data
  // An accepted crash still interrupted the reading, so it could have hidden a wrong value.
  const retry = fresh.some(t => t.crash?.accepted) ? 5 : 0
  const size = Math.max(fresh.length, before.length, retry, ...eligible.map(s => s.need))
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
  const data = trials(recording, facts, seen)
  const { fresh, controls } = data
  const effects = recording.checks.filter(c => !c.given)
  const studies = effects.map(check => study(check, data, subject, false))
  const hasFailure = studies.some(s => s.failures.length)
  if (fresh.some(t => t.crash && !t.crash.accepted)) {
    const crash = study(effects[0]!, data, subject, true)
    if (!hasFailure) studies.length = 0
    studies.push(crash)
  }
  const pairs = nextPairs(studies, data)

  function result(item: Study): Case {
    const { source, check, crash, issue, incomplete, seen: discrepancy, original, failures } = item
    const { previous, failed, tried, restsOn } = source
    const proof = crash && hasFailure ? { ...source, check: undefined, previous: undefined, failing: undefined } : source
    function pending(action: Pending, ids = restsOn, extension = false): Case {
      const plan = facts.stop ? {
        reason: facts.stop, details: interruptionDetails(facts.stop, data),
        remedy: 'Repeat the verification.', next: [],
        // One that never answers can use up the time, and another run would wait for it again.
        ...(extension && { details: action.details, remedy: action.remedy }),
      } : action
      return { ...proof, answer: 'could not check', ...plan, restsOn: ids }
    }

    const paired = tried > 0 && original.length >= tried
    // Neither a lone failure nor a crash that prevented this reading confirmed the effect.
    const known = knownFailure(previous) && !previous?.crash && !check.replaces && !crash && unchanged(item)
    const review = !crash && !known && (expectation.writtenBy === 'session' || expectation.basis === 'idea' || !!check.replaces)
    if (pairs.length && !facts.stop) {
      return pending(unsettled(failed ? 'The failure needs another comparison.' : 'The comparison is unfinished.', pairs))
    }
    if (original.some(t => t.crash && !matched(recording, check, failures, t)) ||
      (failed && !paired && data.before.some(t => t.crash))) {
      return pending(unsettled('The original build stopped before a comparable result.', []))
    }
    if (failed >= 2 && paired) {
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
    if (!tried || failed && !paired) return pending(unsettled('The case still needs matched attempts on both builds.', []))
    if (failed) return pending(unsettled('The failure happened only once.', [{ ask: 'another recording' }],
      'Record all the conditions needed to reproduce it.'))
    if (discrepancy) {
      const full = seen?.full
      return pending(unsettled(
        full ? 'The visit failed but all five complete replays passed.' : 'The visit failed but the shorter recording passed.',
        [{ ask: full ? 'second look' : 'full recording' }],
        full ? 'Have an independent reader explain the difference.' : 'Repeat the complete sequence from the visit.',
      ), [discrepancy.id, ...restsOn])
    }
    if (previous?.control || (hasFailure && !previous?.failing)) return { ...source, answer: 'works' }
    if (intermittentCrash(previous) && !paired) {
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
  return { cases, next: facts.stop ? [] : pairs.length ? pairs : requests(cases) }
}
