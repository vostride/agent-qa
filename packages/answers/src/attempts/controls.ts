import { checksIn, groups, readingKeys, Recording, shiftReadings, type Check } from '@vostride/protocol/cases'
import { matchesCrash, reproduceCrash } from '@vostride/protocol/crashes'
import type { Case, Control, Next } from '@vostride/protocol/facts'
import { wantsValue } from '../compare.ts'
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

function alternative(recording: Recording) {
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

function invalid(trial: Trial, effects: Check[]) {
  if (trial.crash) return unreadable('The control stopped before the result could be checked.')
  return effects.values().map(c => problem(trial, c)).find(Boolean)
}

export function controlFor(recording: Recording, all: Trial[], check: Check, previous?: Case['previous']): Proof | Pending {
  // Only interruptions of this control on this build count towards its retry limit.
  function controls(control: Control, failing?: string) {
    const matching = all.filter(t => t.trace.control === control && t.trace.failing === failing)
    const readable = matching.filter(t => !t.crash?.accepted)
    return matching.length - readable.length < 5 ? readable : matching
  }
  const intermittent = !!previous?.failed && previous.failed < previous.tried!
  const kind = intermittent ? undefined : alternative(recording)
  if (kind === 'on an empty reading') return { control: kind, readings: [] }
  const effectsIn = (control: Control) => checksIn(recording, control).filter(c => !c.given)
  if (kind) {
    const effects = effectsIn(kind)
    const trial = controls(kind)[0]
    if (!trial) return {
      reason: 'not settled', details: 'The passing case still needs a control.',
      remedy: 'Check whether the result changes ' + kind + '.', next: [{ purpose: 'control', build: 'after', control: kind }],
    }
    const reading = trial.results.get(check.id)?.reading
    const rule = effects.find(c => c.id === check.id)
    // One effect that fails there shows the difference, even if another one can't be read without the step.
    const differs = !trial.crash && !trial.problem && effects.some(c => trial.results.get(c.id)!.result === 'fail')
    if (differs && (reading || !rule)) return { control: kind, readings: reading ? [reading] : [] }
    const issue = invalid(trial, effects)
    if (issue) return retry(issue)
  }

  const failing = previous?.failing
  if (!failing) return weak(kind ? 'Every effect held in the control too.' : 'There is no way to show that this check can fail.')
  const control = 'on the failing build'
  const saved = controls(control, failing)
  const required = intermittent ? 5 : 1
  const crash = intermittent && previous?.crash
  const readings: string[] = []
  for (const trial of saved) {
    if (crash) {
      // The crash itself is the expected result. A different crash or a wrong value proves nothing about it.
      // It often ends the attempt before a setup check is read, so only one that failed speaks against it.
      const title = previous.crashTitle
      if (!title || !trial.crash || !matchesCrash(trial.trace, trial.crash.id, title) ||
        trial.results.values().some(r => r.given && r.result === 'fail')) {
        return {
          reason: 'not settled', details: 'The control did not reproduce the same crash on every attempt.',
          remedy: reproduceCrash(title), next: [{ ask: 'another recording' }],
        }
      }
      readings.push(trial.crash.id)
      continue
    }
    const issue = invalid(trial, effectsIn(control))
    if (issue) return retry(issue)
    if (trial.results.get(check.id)!.result !== 'fail') return weak('The check also passed on the build that had the bug.')
    readings.push(trial.results.get(check.id)!.reading!)
  }
  if (saved.length < required) return {
    reason: 'not settled', details: 'The test must reproduce the saved failure' + (intermittent ? ' five times.' : '.'),
    remedy: 'Run this case on fresh copies of the failing build.',
    next: Array.from({ length: required - saved.length }, () => ({ purpose: 'control', build: 'failing', control, failing })),
  }
  return { control, readings }
}
