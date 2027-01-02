import { checksIn, stepsIn, type Check, type Recording, when } from '@vostride/protocol/cases'
import { acceptedCrashes, crashTitle, failedStart } from '@vostride/protocol/crashes'
import { ownFailure, type Failure, type Gap, type Order, type Reading, type Run, type Trace } from '@vostride/protocol/facts'
import { readingsFor } from '@vostride/protocol/measurements'
import { intermittentCrash } from '@vostride/protocol/occasional'
import type { ToolCall } from '@vostride/protocol/session'
import { missedTiming, needsOrder, omittedStep, releaseOrder, traceProblem, updateIn } from '@vostride/protocol/timing'
import { failedOn, hasFailedResource, isFormRefusal, matchesBuild } from '@vostride/protocol/worker'
import type { RecordedCase } from '../attempts.ts'
import { compareCheck, underTest, type Comparison } from '../compare.ts'

export type Seen = NonNullable<Extract<ToolCall, { name: 'expect' }>['input']['seen']> & { full?: boolean }
export type Facts = Pick<Run, 'attempts' | 'readings' | 'builds' | 'stop' | 'accepted'> & {
  // The runner has established that this action or page was added by the change.
  absentBefore?: ReadonlySet<string>
  // This can identify a missed attempt, never prove that the requests actually left in this order.
  requested?: ReadonlyMap<string, Order>
}
export type Problem = Pick<Gap, 'reason' | 'details' | 'remedy'>
type Accepted = ReturnType<typeof acceptedCrashes>
type Crash = Pick<Failure, 'id' | 'kept' | 'step'> & {
  title: string, background: boolean, accepted?: 'always' | 'sometimes'
}
type Measurements = Map<string, Map<string, Reading>>
type Sample = { trace: Trace, readings: Measurements, crashes: Crash[] }
export type Trial = Sample & {
  // The one that counts for the attempt as a whole.
  crash?: Crash
  requested?: Order
  results: Map<string, Comparison>
  problem?: Problem
  absent?: boolean
  refused: (boolean | number)[]
  failed: Set<string>
}

const omission = 'without the deciding step'

export function unreadable(details: string): Problem {
  return { reason: 'cannot be read', details, remedy: 'Choose a single result on a page that can be read.' }
}

// Each of two people can get an error of their own, and requests in the background can fail beside it.
function crashes({ stop, build, steps, failures = [] }: Trace, update: number, accepted: Accepted): Crash[] {
  const found = failures.flatMap(failure => {
    if (build !== 'before' && (failure.step ?? steps.at(-1)?.number ?? 0) < update) return []
    const title = crashTitle(failure)
    return title ? [{ ...failure, title, background: background(failure), accepted: accepted.get(title) }] : []
  })
  if (stop?.cause !== 'app' || stop.build !== build) return found
  return [{ id: stop.id, title: failedStart, background: false, accepted: accepted.get(failedStart) }, ...found]
}

function interrupted(trace: Trace, recording: Recording): Problem | undefined {
  const { build, stop, reason, details, steps } = trace
  const failure = trace.failures?.[0]
  if (stop?.cause === 'extension' || failure?.kind === 'extension') return {
    reason: stop ? 'does not start' : 'effect unknown',
    details: details ?? failure?.details ?? stop!.lastLines.join('\n'),
    remedy: 'Check the extension and the case, and run this again.',
  }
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
  const last = steps.find(s => s.result.outcome !== 'done')?.result
  if (last && last.outcome !== 'done' && !failure && reason !== 'stopped' && reason !== 'out of time') {
    if (last.outcome === 'unknown' && !last.mismatch) return {
      reason: 'effect unknown', details: details ?? last.because, remedy: trace.remedy ?? 'Repeat the case on fresh data.',
    }
    const problem = last.outcome === 'unknown' ? 'effect unknown' : 'does not fit'
    // Only a case that was played to the end gets a control, so its own steps are right.
    if (trace.control) return {
      reason: problem, details: `The case could not be played ${trace.control}. ${last.because}`,
      remedy: 'Choose another deciding step, or give a control that can be played to the end.',
    }
    return { reason: problem, details: last.because, remedy: 'Record the action again on fresh data.' }
  }
  if (reason) return {
    reason, details: details ?? `The attempt ended early (${reason}).`, remedy: trace.remedy ?? 'Repeat the case on fresh data.',
  }
  if (failure) return {
    reason: 'effect unknown', details: failure.details, remedy: 'Check the failed step and repeat the case on fresh data.',
  }
  for (const { number, result } of steps) {
    const status = result.after?.status ?? 0
    const refused = isFormRefusal(result.after) || ('form' in result && result.form?.outcome === 'refused')
    if (status >= 500 || (status >= 400 && !refused && !underTest(trace)) || (result.status ?? 0) >= 500 ||
      result.after?.empty && result.after.scriptErrors?.length) {
      const where = trace.purpose === 'control' ? 'In the control, step ' : build === 'before' ? 'On the old build, step ' : 'Step '
      return unreadable(where + number + ' ended on an error page.')
    }
  }
  const omit = trace.control === omission
  const actions = stepsIn(recording, trace.control)
  if (actions.some(when) || steps.some(s => s.timing || s.missed)) {
    const issue = traceProblem(actions, trace, omittedStep(actions, trace.control))
    if (issue) return { reason: 'does not fit', details: issue.message, remedy: 'Repeat the timed actions on fresh data.' }
    const missed = missedTiming(actions, trace)
    if (missed) return { reason: 'no way to try it', ...missed }
  }
  const numbers = recording.steps.flatMap((step, i) => omit && 'deciding' in step && step.deciding ? [] : [i + 1])
  if (trace.eligible === false || numbers.length !== steps.length || steps.some((s, i) => s.number !== numbers[i])) {
    return { reason: 'does not fit', details: details ?? 'The sequence was incomplete.', remedy: 'Record all the steps again.' }
  }
}

function measurement(trace: Trace, all: Map<string, Reading>, recording: Recording, seen?: Seen) {
  const readings = new Map(checksIn(recording, trace.control).map(c =>
    [c.id, readingsFor(recording, c, trace, all, seen?.readings)]))
  return { trace, readings, crashes: [] }
}

function inspect(sample: Sample, recording: Recording, originals: Measurements, facts: Facts, fresh?: Trial[]): Trial {
  const { trace, readings, crashes } = sample
  const results = new Map<string, Comparison>()
  for (const c of checksIn(recording, trace.control)) {
    const found = readings.get(c.id)!
    const passing = fresh?.filter(t => !t.crash && !t.problem && t.results.get(c.id)?.result === 'pass')
    // An effect that never passed cannot prove or block another effect in a control.
    if (!c.given && passing?.length === 0) continue
    // A different action or person can explain the missing item only on the same build.
    const incomplete = new Map(found.entries().map(([key, reading]) => {
      const same = passing?.some(t => t.trace.build === trace.build && failedOn(reading.after).isSubsetOf(t.failed))
      return [key, hasFailedResource(reading.after) && !same]
    }))
    results.set(c.id, compareCheck(c, found, originals.get(c.id), incomplete))
  }
  const pages = [...trace.steps.map(s => s.result.after), ...readings.values().flatMap(m => m.values().map(r => r.after))]
  const refused: Trial['refused'] = recording.steps.map(() => false)
  for (const { number, result } of trace.steps) if (result.outcome === 'done') {
    if (result.form?.outcome === 'refused' || result.status && result.status >= 400 && result.status < 500) {
      // A refusal can change hands in a race, but a 403 cannot account for a 409.
      const paired = when(recording.steps[number - 1]) === 'at the same moment' || when(recording.steps[number]) === 'at the same moment'
      refused[number - 1] = paired ? result.status ?? result.after?.status ?? true : true
    }
  }
  const crash = crashes.find(c => !c.accepted) ?? crashes[0]
  const trial: Trial = { ...sample, crash, results, refused, failed: new Set(pages.flatMap(page => [...failedOn(page)])) }
  if (trace.purpose !== 'look') {
    const missing = facts.absentBefore?.has(trace.id)
    if (missing && !trace.stop && !trace.failures?.length && trace.steps.some(s => s.result.outcome === 'not sent')) {
      return { ...trial, absent: true }
    }
    // An independent crash still counts. Only controls on the saved build have to repeat the timing.
    if (trace.build === 'failing') {
      const missed = missedTiming(recording.steps, trace)
      if (missed) return { ...trial, problem: { reason: 'no way to try it', ...missed } }
      trial.requested = facts.requested?.get(trace.id)
    } else if (!trace.control && !trial.crash && needsOrder(recording.steps)) {
      trial.requested = facts.requested?.get(trace.id)
    }
    const order = trial.requested && releaseOrder(trace)
    if (order && trial.requested !== order) {
      return { ...trial, problem: {
        reason: 'no way to try it', details: 'The requests left in the other order.',
        remedy: 'Repeat the two actions on fresh data in the requested order.',
      } }
    }
    if (trial.crash) return trial
    trial.problem = interrupted(trace, recording)
    if (trial.problem) return trial
    if (missing) return { ...trial, absent: true }
  }
  const prerequisite = results.values().find(r => r.given && r.result !== 'pass')
  if (prerequisite) {
    if (trace.purpose === 'before' && refused.some(Boolean) && prerequisite.result === 'fail') return { ...trial, absent: true }
    const where = trace.control ? ` in the control ${trace.control}` : ''
    trial.problem = prerequisite.reason ? unreadable(prerequisite.reason) : {
      reason: 'does not fit', details: `The setup check “${prerequisite.check}” failed${where}.`,
      remedy: trace.control ? 'Choose another deciding step, or give a control that preserves the setup.'
        : 'Establish the required state before checking the result.',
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
  const name = (crash ? image(crash.kept) : readings.get(check.id)?.values().map(r => image(r.kept)).find(Boolean)) ??
    trace.steps.values().map(s => image(s.result.kept)).find(Boolean)
  return name && 'files/' + trace.id + '/' + name
}

const background = (f: Failure) => f.kind === 'response' && !!f.background

// A response in the background can be compared even when the check is about something else.
export function backgroundRequests(attempts: Trace[]) {
  const responses = attempts.flatMap(trace => (trace.failures ?? []).flatMap(failure =>
    failure.kind === 'response' && failure.background ? [{ trace, failure, offline: failure.background.noRoute }] : []))
  const request = ({ trace, failure }: typeof responses[number]) =>
    JSON.stringify([trace.expectation, trace.check, failure.place, failure.status])
  const groups = Map.groupBy(responses, r => r.failure.step + ' ' + request(r))
  const controls = Map.groupBy(responses.filter(r => r.trace.control && r.trace.build !== 'failing'), request)
  // Two tabs in a single attempt cannot confirm one another.
  const once = (items: typeof responses) => Map.groupBy(items, r => r.trace.id).values().map(group => group[0]!).toArray()
  const shared = new Set<string>()
  const old = []
  const gaps = new Map<string, Gap>()
  for (const group of groups.values()) {
    // A container-wide network error alone cannot explain a particular response.
    const offline = ['before', 'after'].every(build => group.some(r => r.offline && r.trace.build === build))
    // Any other error in a control is judged with that control.
    const compared = offline ? group : group.filter(r => !r.trace.control)
    const before = compared.filter(r => r.trace.build === 'before')
    if (!before.length) continue
    // The repair may have removed the failing request along with the wrong value.
    for (const { trace, failure } of group) if (trace.build === 'failing') shared.add(failure.id)
    const fresh = compared.filter(r => r.trace.build === 'after')
    if (!fresh.length) continue
    for (const { failure } of group) shared.add(failure.id)
    // Changing the action or person can move the same request to another step.
    for (const r of controls.get(request(fresh[0]!)) ?? []) shared.add(r.failure.id)
    if (!offline) {
      old.push({ before: once(before), fresh: once(fresh) })
      continue
    }
    const { status, place } = fresh[0]!.failure
    const [path, query] = place.split('?')
    // Show a masked timestamp without printing other query values.
    const address = query && /^[\w.-]+=…$/.test(query) ? `${path}?${query}` : path
    const details = `Both builds returned HTTP ${status} at ${address} and tried to reach the internet while offline.`
    gaps.set(status + ' ' + path, {
      reason: 'needs internet', details, untried: ['The background request'],
      remedy: 'Provide an offline response for the external service and repeat the case.',
    })
  }
  return { shared, old, gaps: gaps.values().toArray() }
}

export function trials(recording: Recording, facts: Facts, seen?: Seen, previous?: RecordedCase['previous']) {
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
  const originals: Measurements = new Map()
  const { shared, old } = backgroundRequests(samples.map(s => s.trace))
  const acceptedIn = (control?: Trace['control']) => acceptedCrashes(facts, recording.checks.find(c => !c.given)?.id, control)
  function assessSample(sample: Sample, fresh?: Trial[]) {
    let { trace } = sample
    const accepted = acceptedIn(trace.control)
    if (trace.failures?.length) {
      // A background response leaves the readings available. The page still records what failed to load.
      const failures = trace.failures.filter(f => {
        if (!background(f)) return true
        const title = crashTitle(f)!
        if (trace.purpose === 'before' || accepted.has(title)) return false
        // Only a control for an occasional crash needs to reproduce that response. Any other reads the value beside it.
        if (trace.build === 'failing' && previous?.values().some(p => p.failing === trace.failing && intermittentCrash(p) === title)) return true
        return !shared.has(f.id)
      })
      // A crash that stopped the attempt takes precedence over an earlier background response.
      trace = { ...trace, failures: failures.toSorted((a, b) => Number(background(a)) - Number(background(b))) }
    }
    return inspect({ ...sample, trace, crashes: crashes(trace, updateIn(recording, trace.control), accepted) }, recording, originals, facts, fresh)
  }
  const before = samples.filter(s => s.trace.purpose === 'before').map(s => assessSample(s))
  for (const t of before) {
    if (t.crash || t.problem || t.absent) continue
    for (const [id, measured] of t.readings) {
      const values = originals.getOrInsertComputed(id, () => new Map())
      for (const [key, reading] of measured) if (reading.state === 'read') values.getOrInsert(key, reading)
    }
  }
  const fresh = samples.filter(s => s.trace.purpose !== 'before' && s.trace.purpose !== 'control').map(s => assessSample(s))
  const controls = samples.filter(s => s.trace.purpose === 'control').map(s => assessSample(s, fresh))
  // Keep the ordinary confirmation and retry counts for an old error, independently of the readings.
  let repeat = 0
  const recurring = new Map<string, Crash[]>()
  for (const group of old) {
    const { failure } = group.fresh[0]!
    const title = crashTitle(failure)!
    if ((failure.step ?? 0) < updateIn(recording) || acceptedIn().has(title)) continue
    if (previous?.values().some(p => ownFailure(p) && p.crashTitle === title)) {
      for (const r of Iterator.concat(group.before, group.fresh)) {
        recurring.getOrInsertComputed(r.trace.id, () => []).push({ ...r.failure, title, background: true })
      }
    }
    repeat = Math.max(repeat, group.fresh.length === fresh.length && group.before.length === before.length ? 2 : 5)
  }
  return {
    before, fresh, repeat, recurring,
    // Background errors leave the original readings usable but can still explain a crash in the control.
    withBackground(t: Trial) {
      const trace = attempts.get(t.trace.id)!
      return trace.failures?.some(background) ? { ...t, crashes: crashes(trace, 0, acceptedIn()) } : t
    },
    controls: controls.filter(t => t.trace.build !== 'before'), oldControls: controls.filter(t => t.trace.build === 'before'),
    visit: visit?.purpose === 'look' && visit.build === 'after' && (!visit.expectation || visit.expectation === recording.expectation)
      ? inspect(measurement(visit, readings, recording, seen), recording, originals, facts) : undefined,
  }
}
