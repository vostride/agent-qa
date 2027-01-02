import { checksIn, groups, readingKeys, Recording, shiftReadings, type Check } from '@vostride/protocol/cases'
import { matchesCrash } from '@vostride/protocol/crashes'
import type { Case, Control, Next } from '@vostride/protocol/facts'
import { reproduceFailure } from '@vostride/protocol/occasional'
import { controlCount, releaseOrder, simultaneous, twoPeopleIn } from '@vostride/protocol/timing'
import { wantsValue } from '../compare.ts'
import { nextOrder, retryMisses } from './rounds.ts'
import { problem, unreadable, type Problem, type Trial } from './trials.ts'

export type Pending = Problem & { next: Next }
type Proof = { control: Control, readings: string[] }

export function retry(issue: Problem): Pending {
  const record = issue.reason === 'does not fit' || issue.reason === 'effect unknown' || issue.reason === 'cannot be read'
  return { ...issue, next: record ? [{ ask: 'another recording' }] : [] }
}

function weak(details: string): Pending {
  return {
    reason: 'never failed', details, remedy: 'Record a check that distinguishes the expected effect from its absence.',
    next: [{ ask: 'another recording' }],
  }
}

export function controlOn(build: 'before' | 'after', recording: Recording, control: Exclude<Control, 'on an empty reading'>): Next[number] {
  const ordered = twoPeopleIn(recording, control)
  return { purpose: 'control', build, control, ...(ordered && { order: 'forward' }) }
}

export function alternative(recording: Recording) {
  const { steps, control } = recording
  if (control) return 'as' in control ? 'as another person' : 'with another step'
  const index = steps.findIndex(s => 'deciding' in s && s.deciding)
  if (index < 0) {
    // Absence and an empty list each have to fail at least one effect.
    if (recording.checks.some(c => !c.given && (c.or || wantsValue(c)))) return 'on an empty reading'
    return
  }
  // Removing the action also removes its result, and maybe the key of a row that another check reads.
  const checks = checksIn(recording, 'without the deciding step')
  const omitted = {
    ...recording, checks, steps: groups(steps, index + 1).toArray().flat(), readAfter: shiftReadings(recording, index + 1, -1),
    readings: Object.fromEntries(checks.flatMap(readingKeys).map(key => [key, recording.readings[key]!])),
  }
  if (Recording.safeParse(omitted).success) return 'without the deciding step'
}

function invalid(trial: Trial) {
  if (trial.crash) return unreadable('The control stopped before the result could be checked.')
  if (trial.problem) return trial.problem
  const unknown = trial.results.values().find(r => r.result === 'unknown')
  if (unknown) return unreadable(unknown.reason!)
}

export function controlFor(recording: Recording, all: Trial[], check: Check, previous?: Case['previous']): Proof | Pending {
  // Only interruptions of this control on this build count towards its retry limit.
  function controls(control: Control, failing?: string) {
    const matching = all.filter(t => t.trace.control === control && t.trace.failing === failing)
    if (failing && simultaneous(recording.steps)) return matching
    const readable = matching.filter(t => !t.crash?.accepted)
    return matching.length - readable.length < 5 ? readable : matching
  }
  const required = controlCount(recording.steps, previous)
  const intermittent = required > 1
  const kind = intermittent ? undefined : alternative(recording)
  if (kind === 'on an empty reading') return { control: kind, readings: [] }
  if (kind) {
    const played = controls(kind)
    const trial = played.find(t => !t.crash) ?? played[0]
    if (!trial) {
      return {
        reason: 'not settled', details: 'The passing case still needs a control.',
        remedy: 'Check whether the result changes ' + kind + '.', next: [controlOn('after', recording, kind)],
      }
    }
    const result = trial.results.get(check.id)
    const reading = result?.reading
    // One effect that fails there shows the difference, even if another one can't be read without the step.
    const differs = !trial.crash && !trial.problem && trial.results.values().some(r => !r.given && r.result === 'fail')
    if (differs && (reading || !result)) return { control: kind, readings: reading ? [reading] : [] }
    const issue = invalid(trial)
    if (issue) return retry(issue)
  }

  const failing = previous?.failing
  if (!failing) return weak(kind ? 'No passing check failed in the control.' : 'There is no way to show that this check can fail.')
  const control = 'on the failing build'
  const ordered = twoPeopleIn(recording)
  if (previous.order && !ordered) return weak('The recording no longer plays the actions together.')
  // An app that stopped can leave the release unknown. Then either order can show it again.
  const order = previous.order ?? (ordered && required !== 2 ? 'forward' : undefined)
  const attempts = retryMisses(controls(control, failing))
  const stopped = attempts.find(t => t.problem?.reason === 'no way to try it')
  const saved = attempts.filter(t => {
    if (t.problem?.reason === 'no way to try it') return false
    const direction = releaseOrder(t.trace) ?? t.requested
    return !direction || !order || direction === order
  })
  const release = order ?? (ordered ? nextOrder(saved) : undefined)
  const request = { purpose: 'control', build: 'failing', control, failing, ...(release && { order: release }) } as const
  const crash = intermittent && previous?.crash
  const readings: string[] = []
  for (const trial of saved) {
    if (previous.order && releaseOrder(trial.trace) !== previous.order) {
      if (required === 2) continue
      return retry(trial.problem ?? unreadable('The control did not establish the release order.'))
    }
    if (crash) {
      // The crash itself is the expected result. A different crash or a wrong value proves nothing about it.
      // It often ends the attempt before a setup check is read, so only one that failed speaks against it.
      const error = trial.crashes.find(c => c.title === previous.crashTitle)
      if (!error || !matchesCrash(trial.trace, error.id, error.title) ||
        trial.results.values().some(r => r.given && r.result === 'fail')) {
        if (required === 2) continue
        return {
          reason: 'not settled', details: 'The control did not reproduce the same crash on every attempt.',
          remedy: reproduceFailure(previous, recording), next: [{ ask: 'another recording' }],
        }
      }
      readings.push(error.id)
    } else {
      const issue = required === 2 ? problem(trial, check) : invalid(trial)
      if (issue) return retry(issue)
      if (trial.crash || trial.results.get(check.id)!.result !== 'fail') {
        if (required === 2) continue
        const issue = weak('The check also passed on the build that had the bug.')
        return intermittent ? { ...issue, remedy: reproduceFailure(previous, recording) } : issue
      }
      readings.push(trial.results.get(check.id)!.reading!)
    }
    if (readings.length === required && simultaneous(recording.steps)) return { control, readings }
  }
  if (readings.length >= required) return { control, readings }
  if (stopped?.problem) return retry(stopped.problem)
  if (required === 2 && saved.length - readings.length >= 4) {
    return {
      reason: 'not settled', details: `The saved failure happened ${readings.length} of ${saved.length} times. It must happen twice in five tries.`,
      remedy: reproduceFailure(previous, recording),
      next: [{ ask: 'another recording' }],
    }
  }
  return {
    reason: 'not settled', details: 'The test must reproduce the saved failure' + (required === 2 ? ' twice.' : intermittent ? ' five times.' : '.'),
    remedy: 'Run this case on fresh copies of the failing build.',
    next: Array.from({ length: required === 2 ? 1 : required - saved.length }, () => request),
  }
}
