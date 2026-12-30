import type { Check, Recording } from '@vostride/protocol/cases'
import type { Failure, Gap, Reading, Run, Trace } from '@vostride/protocol/facts'
import type { ToolCall } from '@vostride/protocol/session'
import { matchesBuild } from '@vostride/protocol/worker'
import { compare, underTest, type Comparison } from '../compare.ts'

export type Seen = NonNullable<Extract<ToolCall, { name: 'expect' }>['input']['seen']> & { full?: boolean }
export type Facts = Pick<Run, 'attempts' | 'readings' | 'builds' | 'stop'> & {
  // The runner has established that this action or page was added by the change.
  absentBefore?: ReadonlySet<string>
}
export type Problem = Pick<Gap, 'reason' | 'details' | 'remedy'>
type Crash = Pick<Failure, 'id' | 'kept' | 'step'> & { kind: Failure['kind'] | 'start' }
type Sample = { trace: Trace, readings: Map<string, Reading> }
export type Trial = Sample & {
  results: Map<string, Comparison>
  crash?: Crash
  problem?: Problem
  absent?: boolean
  refused: number[]
}

export function unreadable(details: string): Problem {
  return { reason: 'cannot be read', details, remedy: 'Choose a single result on a page that can be read.' }
}

function crash(trace: Trace, update: number): Crash | undefined {
  const { stop, build } = trace
  if (stop?.cause === 'app' && stop.build === build) return { id: stop.id, kind: 'start' }
  return trace.failures?.find(f => f.kind !== 'worker' && f.kind !== 'network' && f.kind !== 'host' &&
    (build === 'before' || (f.step ?? trace.steps.at(-1)?.number ?? 0) >= update))
}

function interrupted(trace: Trace, recording: Recording): Problem | undefined {
  const { build, stop, reason, details, steps } = trace
  const failure = trace.failures?.[0]
  if (reason === 'needs internet' || stop?.cause === 'network' || failure?.kind === 'network') {
    return {
      reason: 'needs internet', details: details ?? failure?.details ?? 'The app needs a connection outside this build.',
      remedy: 'Make the app work offline and repeat the case.',
    }
  }
  if (stop) return {
    reason: 'does not start', details: details ?? `The ${stop.build} build could not start (${stop.cause}).`,
    remedy: 'Check the startup logs and try again.',
  }
  const last = steps.at(-1)?.result
  // Playing it once more would end the same way, unless the browser failed or the run was stopped.
  if (last && last.outcome !== 'done' && !failure && reason !== 'stopped' && reason !== 'out of time') return {
    reason: last.outcome === 'unknown' ? 'effect unknown' : 'does not fit',
    // Only a case that was played to the end gets a control, so its own steps are right.
    ...(trace.control ? {
      details: `The case could not be played ${trace.control}. ${last.because}`,
      remedy: 'Choose another deciding step, or give a control that can be played to the end.',
    } : { details: last.because, remedy: 'Record the action again on fresh data.' }),
  }
  if (reason) return { reason, details: details ?? `The attempt ended early (${reason}).`, remedy: 'Repeat the case on fresh data.' }
  if (failure) return {
    reason: 'effect unknown', details: failure.details, remedy: 'Check the failed step and repeat the case on fresh data.',
  }
  for (const { number, result } of steps) {
    const status = result.after?.status ?? 0
    const refused = 'form' in result && result.form?.outcome === 'refused'
    if (status >= 500 || (status >= 400 && !refused && !underTest(trace)) || (result.status ?? 0) >= 500 ||
      result.after?.empty && result.after.scriptErrors?.length) {
      const where = trace.purpose === 'control' ? 'In the control, step ' : build === 'before' ? 'On the old build, step ' : 'Step '
      return unreadable(where + number + ' ended on an error page.')
    }
  }
  const omit = trace.control === 'without the deciding step'
  const numbers = recording.steps.flatMap((step, i) => omit && 'deciding' in step && step.deciding ? [] : [i + 1])
  if (trace.eligible === false || numbers.length !== steps.length || steps.some((s, i) => s.number !== numbers[i])) {
    return { reason: 'does not fit', details: details ?? 'The sequence was incomplete.', remedy: 'Record all the steps again.' }
  }
}

function measurement(trace: Trace, all: Map<string, Reading>, recording: Recording, seen?: Seen) {
  const available = new Set(trace.readings)
  const readings = new Map<string, Reading>()
  for (const check of recording.checks) {
    const expected = recording.readings[check.reading]!.as
    const substitute = trace.control === 'as another person' && recording.control && 'as' in recording.control
      ? recording.control.as : undefined
    const actor = substitute && Object.hasOwn(substitute, expected) ? substitute[expected] : expected
    const matches = available.values().map(id => all.get(id)).filter(r =>
      r && r.attempt.id === trace.id && r.attempt.purpose === trace.purpose && r.attempt.control === trace.control &&
      r.build === trace.build && r.person === actor && (seen ? r.id === seen.readings[check.reading] &&
        (!r.check || r.check === check.id && r.expectation === recording.expectation)
        : r.check === check.id && r.expectation === recording.expectation)).toArray()
    if (matches.length === 1) readings.set(check.id, matches[0]!)
  }
  return { trace, readings }
}

function inspect(sample: Sample, recording: Recording, originals: Map<string, Reading>, facts: Facts): Trial {
  const { trace, readings } = sample
  const results = new Map(recording.checks.map(c => [c.id, compare(c, readings.get(c.id), originals.get(c.id))]))
  const refused = trace.steps.flatMap(({ number, result }) => result.outcome === 'done' &&
    (result.form?.outcome === 'refused' || result.status && result.status >= 400 && result.status < 500) ? [number] : [])
  const trial: Trial = { ...sample, results, refused }
  if (trace.purpose !== 'look') {
    const update = recording.steps.findIndex(s => s.do === 'update') + 1
    trial.crash = crash(trace, update)
    if (trial.crash) return trial
    const missing = trace.purpose === 'before' && facts.absentBefore?.has(trace.id)
    if (missing && !trace.stop && !trace.failures?.length && trace.steps.at(-1)?.result.outcome === 'not sent') {
      return { ...trial, absent: true }
    }
    trial.problem = interrupted(trace, recording)
    if (trial.problem) return trial
    if (missing) return { ...trial, absent: true }
  }
  const prerequisite = results.values().find(r => r.given && r.result !== 'pass')
  if (prerequisite) {
    if (trace.purpose === 'before' && refused.length && prerequisite.result === 'fail') return { ...trial, absent: true }
    trial.problem = prerequisite.reason ? unreadable(prerequisite.reason) : {
      reason: 'does not fit', details: `The setup check “${prerequisite.check}” failed.`,
      remedy: 'Establish the required state before checking the result.',
    }
  }
  return trial
}

export function problem(trial: Trial, check: Check) {
  if (trial.problem) return trial.problem
  if (trial.absent || trial.crash) return
  const comparison = trial.results.get(check.id)!
  if (comparison.result === 'unknown') return unreadable(comparison.reason!)
}

export function picture(trial: Trial, check: Check) {
  const { trace, readings, crash } = trial
  const image = (names?: string[]) => names?.find(name => /\.(?:png|jpe?g|webp)$/i.test(name))
  const name = image(crash ? crash.kept : readings.get(check.id)?.kept) ??
    trace.steps.values().map(s => image(s.result.kept)).find(Boolean)
  return name && 'files/' + trace.id + '/' + name
}

export function trials(recording: Recording, facts: Facts, seen?: Seen) {
  const checks = new Set(recording.checks.map(c => c.id))
  const readings = new Map(facts.readings.map(r => [r.id, r]))
  const attempts = new Map(facts.attempts.map(t => [t.id, t]))
  const visit = seen && attempts.get(seen.attempt)
  const samples = attempts.values().filter(t => t.purpose !== 'look' && t.expectation === recording.expectation &&
    matchesBuild(t, t.build) && (t.check ? checks.has(t.check) :
      t.readings.every(id => !readings.get(id)?.check || checks.has(readings.get(id)!.check!))))
    .map(t => measurement(t, readings, recording)).toArray()
    .toSorted((a, b) => Number(b.trace.purpose === 'first') - Number(a.trace.purpose === 'first') ||
      (a.trace.id < b.trace.id ? -1 : 1))
  const originals = new Map<string, Reading>()
  const before = samples.filter(s => s.trace.purpose === 'before').map(s => inspect(s, recording, originals, facts))
  for (const t of before) {
    if (t.crash || t.problem || t.absent) continue
    for (const [id, reading] of t.readings) if (reading.state === 'read') originals.getOrInsert(id, reading)
  }
  const other = samples.filter(s => s.trace.purpose !== 'before').map(s => inspect(s, recording, originals, facts))
  return {
    before, fresh: other.filter(t => t.trace.purpose !== 'control'), controls: other.filter(t => t.trace.purpose === 'control'),
    visit: visit?.purpose === 'look' && visit.build === 'after' && (!visit.expectation || visit.expectation === recording.expectation)
      ? inspect(measurement(visit, readings, recording, seen), recording, originals, facts) : undefined,
  }
}
