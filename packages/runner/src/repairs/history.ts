import { matchesPrevious } from '@vostride/answers/compare'
import { crashId, effectId, onPage, readingKey, readingKeys, type Expectation, type Recording } from '@vostride/protocol/cases'
import { crashControl, crashed, savedCrashTitle } from '@vostride/protocol/crashes'
import {
  casesByCheck, citedFailure, explainedFailure, failingBuild, knownFailure, retainedFailure, type Case, type Reading, type Run, type SavedSource,
} from '@vostride/protocol/facts'
import { parseValue } from '@vostride/protocol/json'
import { readingsFor } from '@vostride/protocol/measurements'
import { unchanged } from '@vostride/protocol/occasional'
import { pageText } from '../sources.ts'

type Previous = NonNullable<Case['previous']>

export function messages(earlier: Run | undefined, id: string, words: string): NonNullable<Run['messages']> {
  if (!earlier) return [{ run: id, from: 'message', words }]
  const prior = earlier.messages ?? [
    { run: earlier.earlier?.slice('runs/'.length) ?? earlier.id, from: 'message' as const, words: earlier.message },
    ...earlier.fix === undefined ? [] : [{ run: earlier.id, from: 'fix' as const, words: earlier.fix }],
  ]
  return [...prior, { run: id, from: 'fix', words }]
}

export function origins(earlier: Run, original: string) {
  function quote<S extends SavedSource>(source: S) {
    const first = source.from === 'before' || source.from === 'message' || source.from === 'request'
    return { ...source, run: source.run ?? (first ? original : earlier.id) }
  }
  return {
    expectations: earlier.expectations.map(e => ({ ...e, sources: e.sources.map(quote) })),
    exclusions: (earlier.exclusions ?? []).map(e => ({ ...e, sources: e.sources.map(quote) })),
    missed: earlier.coverage?.gaps.map(quote) ?? [],
  }
}

export function citedPages(earlier: Run, entries: Expectation[]) {
  const cited = new Set(entries.flatMap(e => e.sources.flatMap(s => s.from === 'page' ? [s.observation] : [])))
  if (!cited.size) return
  const run = earlier.id
  const pages = new Map<string, { run: string, build: 'before' | 'after', as: string, text: string }>()
  for (const { build, looks } of earlier.attempts) {
    if (build === 'failing') continue
    for (const { id, as, result } of looks ?? []) {
      if (cited.has(id)) pages.set(id, { run, build, as, text: pageText(result.text) })
    }
  }
  for (const r of earlier.readings) {
    if (!cited.has(r.id) || r.build === 'failing' || r.state !== 'read') continue
    // A download can share a page's path and column names. A visit has no recording.
    const recording = earlier.recordings.find(entry => entry.checks.some(c => c.id === r.check))
    const check = recording?.checks.find(c => c.id === r.check)
    const key = recording && check && readingKey(recording, check, r.person, r.attempt.control)
    const read = key && recording?.readings[key]
    if (read ? 'file' in read || !onPage(read) :
      !r.place.startsWith('/') || r.kept?.some(name => !/\.(?:png|jpe?g|webp)$/i.test(name))) continue
    const value: unknown = JSON.parse(r.value)
    const lines = Array.isArray(value) ? value : [value]
    if (lines.every(line => typeof line === 'string')) {
      pages.set(r.id, { run, build: r.build, as: r.person, text: lines.join('\n') })
    }
  }
  return pages
}

const passes = ({ failed = 0, tried = 0 }: Pick<Previous, 'failed' | 'tried'>) => tried - failed

// Playing the case itself never showed an error that came only in its control, so it says nothing about that one.
export function controlsOf({ attempts }: Pick<Run, 'attempts'>, { checks }: Recording, { crashedIn }: Previous) {
  return attempts.filter(t => t.build === 'after' && t.control === crashedIn && checks.some(c => c.id === t.check))
}
export const finished = (controls: Run['attempts']) => controls.filter(t => t.eligible !== false).length

// A visit supporting the earlier reader stays with that reader. Adding its readings
// to the new run's trials could confirm a different failure or count towards coverage.
function history(run: Run, readings: Map<string, Reading>, item: Case, check: string): Previous {
  const { answer, previous } = item
  const build = failingBuild(run, item)
  const same = unchanged(run, previous)
  const recording = run.recordings.find(r => r.checks.some(c => c.id === effectId(check)))!
  const prior: Previous = {
    run: run.id, answer, failing: build?.hash, recipe: build?.recipe,
    // Whatever has failed since, even once, has to show again what its check is worth.
    control: answer === 'works' ? item.control ?? previous?.control : undefined,
  }
  // Keep the successful control. A later wrong value must not reopen the crash it already settled.
  if (previous?.crash && prior.control === 'on the failing build') return prior
  const retained = retainedFailure(run, item, build)
  // One build that fails and passes has an occasional failure, in whichever run it did so. What is settled stays settled.
  if (retained) {
    const passed = retained.crashedIn && !item.failed ? finished(controlsOf(run, recording, retained)) : passes(item)
    return { ...retained, ...prior, ...(same && (retained.failed ? { tried: retained.tried! + passed } : { control: retained.control })) }
  }
  // Without its build a failure between passing tries could never be shown again.
  if (!item.failed || (!build && item.failed < item.tried!)) return prior
  prior.failed = item.failed
  prior.tried = item.tried! + (same && build ? passes(previous!) : 0)
  prior.seen = item.seen
  const cited = citedFailure(run, item)
  if (cited?.order) prior.order = cited.order
  const reading = cited && readings.get(cited.id)
  let repeated = false
  if (cited && reading?.state === 'read') {
    const rule = recording.checks.find(c => c.id === check)!
    const values = readingsFor(recording, rule, cited.trace, readings)
    // Only the failures cited for this check can show that a time or receipt code varies.
    const failed = new Set(item.restsOn.slice(0, item.failed))
    const replays = run.attempts.filter(t => (t.purpose === 'first' || t.purpose === 'again') && t.readings.some(id => failed.has(id)))
    repeated = matchesPrevious(rule, previous, values, replays.map(t => readingsFor(recording, rule, t, readings)))
    if (rule.or) {
      const other = values.get(rule.or)
      if (other?.state === 'read') prior.actual = [parseValue(reading.value), parseValue(other.value)]
    } else prior.actual = parseValue(reading.value)
  }
  // A counted failure without a reading or a failed command is a crash, even when it happened only once.
  if (!reading && item.restsOn.length && crashed(run, item)) {
    prior.crash = true
    prior.crashTitle = savedCrashTitle(run, item, build)
    prior.crashedIn = crashControl(run, item, build)
  }
  if (answer !== 'broken') {
    // A partial fix that fails differently does not settle the earlier bug, but nobody has confirmed the new result.
    // After a complete one only the same value is that bug again.
    if (previous && previous.crash === prior.crash && knownFailure(previous) && (repeated || previous.answer !== 'works')) {
      return { ...prior, established: true, confirmation: repeated ? previous.confirmation : undefined }
    }
    return { ...prior, unconfirmed: true }
  }
  if (prior.crash) return prior
  const proof = run.validations?.find(v => v.word === 'real' && v.build === 'after' &&
    v.expectation === item.expectation && v.check === check)
  if (proof?.word === 'real') {
    prior.confirmation = { ...proof, run: run.id, readings: proof.proof.readings!.map(id => readings.get(id)!) }
  } else if (repeated && previous?.confirmation) prior.confirmation = previous.confirmation
  return prior
}

export function previousChecks(earlier?: Run, accepted?: Run['accepted']) {
  const previous = { checks: new Map<string, Map<string, Previous>>(), crashes: new Map<string, Previous[]>() }
  if (!earlier) return previous
  const readings = new Map(earlier.readings.map(r => [r.id, r]))
  const { checks, crashes } = casesByCheck(earlier, accepted)
  for (const [check, item] of checks) {
    previous.checks.getOrInsertComputed(item.expectation, () => new Map()).set(check, history(earlier, readings, item, check))
  }
  for (const [id, item] of crashes) {
    const check = effectId(id)
    previous.crashes.getOrInsertComputed(check, () => []).push({ ...history(earlier, readings, item, check), check })
  }
  return previous
}

export function previousFor(
  recording: Recording, all: ReturnType<typeof previousChecks>, recordings: Recording[], validations?: Run['validations'],
) {
  const previous = new Map<string, Previous>()
  const history = all.checks.get(recording.expectation)
  if (!history) return previous
  const first = recording.checks.find(c => !c.given)!.id
  for (const crash of all.crashes.get(first) ?? []) previous.set(crashId(first, crash.crashTitle!), crash)
  const checks = new Map(recordings.flatMap(r => r.checks.map(c => [c.id, { rule: c, readings: r.readings }] as const)))
  for (const rule of recording.checks) {
    const { id, given, replaces } = rule
    if (given) continue
    const same = history.get(id)
    if (same) previous.set(id, same)
    else if (replaces) {
      // One correction can follow another. All of them go on with the check of the earlier run.
      let origin: string | undefined = replaces
      let comparable = true
      while (origin) {
        const replaced = checks.get(origin)
        if (!replaced?.rule.or !== !rule.or) comparable = false
        if (history.has(origin)) break
        origin = replaced?.rule.replaces
      }
      if (!origin) continue
      const prior = history.get(origin)
      if (!prior) continue
      // A revised check must prove itself again, on the same saved build. Its own steps have to show a crash of a control.
      const { confirmation, established, control, crashedIn, check, ...comparison } = prior
      // Once a second reader finds that the check was wrong, a right one has nothing of it to show. What another reader
      // had confirmed stays open all the same.
      if (explainedFailure({ validations }, { expectation: recording.expectation, check: origin })) {
        delete comparison.failed
        delete comparison.tried
        delete comparison.seen
        delete comparison.order
      }
      if (!comparable) delete comparison.actual
      else if (rule.or && Array.isArray(comparison.actual)) {
        // The report names each person in the corrected order. Keep the earlier values with their owners.
        const source = checks.get(origin)!
        const people = readingKeys(source.rule).map(key => source.readings[key]!.as)
        const current = readingKeys(rule).map(key => recording.readings[key]!.as)
        if (!current.every(person => people.includes(person))) delete comparison.actual
        else if (current[0] !== people[0]) comparison.actual = comparison.actual.toReversed()
      }
      previous.set(id, { ...comparison, inherited: true })
    }
  }
  return previous
}
