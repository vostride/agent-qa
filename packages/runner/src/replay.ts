import { assess, type RecordedCase } from '@vostride/answers/attempts'
import { stepsIn, type Recording, type Step } from '@vostride/protocol/cases'
import type { Order, Run, StepResult, Trace } from '@vostride/protocol/facts'
import { simultaneous, when } from '@vostride/protocol/timing'
import { play } from './attempt.ts'
import { interruption } from './clock.ts'
import { playing } from './limit.ts'

type Setup = Pick<Parameters<typeof play>[0], 'run' | 'image' | 'seed' | 'worker'>
type Evidence = Pick<Run, 'attempts' | 'readings' | 'accepted'>
type Subject = RecordedCase & { signal: AbortSignal }

const tabOf = (step: Step) => 'as' in step ? JSON.stringify([step.as, step.tab ?? 'main']) : undefined

// The page that somebody had open when a step began.
function pageBefore({ steps, control }: Trace, recording: Recording, number: number) {
  const actions = stepsIn(recording, control)
  const tab = tabOf(actions[number - 1]!)
  return steps.findLast(s => s.number < number && s.result.after && tabOf(actions[s.number - 1]!) === tab)?.result.after!.path
}

// The assessor owns retries and controls. Each request, including repeated
// entries in a single batch, gets a fresh attempt on its own copy of the data.
async function trials(setup: Setup, saved: Evidence, subject: Subject, player: typeof play) {
  const { signal, recording, expectation } = subject
  const { attempts, readings, accepted } = saved
  const optionKeys = new Map<StepResult, string[]>()
  const chosen = new Map<string, Set<string>>()
  const requested = new Map<string, Order>()
  // Paths from the worker can guide a fresh attempt at this recording, but never belong in the saved evidence.
  const competing = new Map<string, Set<string>>()
  for (;;) {
    const absentBefore = new Set(attempts.values().filter(trace => {
      if (trace.build !== 'before' || trace.purpose === 'look' || !recording.checks.some(c => c.id === trace.check)) return false
      const changed = attempts.find(t => t.build === 'after' && t.purpose !== 'look' && t.control === trace.control && t.check === trace.check)
      return trace.steps.some(({ number, result }) => {
        if (result.outcome !== 'not sent' || !result.absentUnder) return false
        // Only the page names the place of this control, so the new build must have had the same one open.
        if (result.absentUnder === result.after?.path && (!changed || pageBefore(changed, recording, number) !== result.absentUnder)) return false
        // Either the label or the submitted value can identify the same option after a rename.
        const renamed = optionKeys.get(result)?.some(key => chosen.get(trace.control + ' ' + number)?.has(key))
        return !renamed || expectation.basis === 'current'
      })
    }).map(trace => trace.id))
    const { cases, next } = assess(subject, {
      attempts, readings, accepted, absentBefore, requested, builds: setup.run.builds, stop: interruption(signal),
    })
    const batch = next.filter(item => 'purpose' in item)
    if (!batch.length) return cases

    const results = await Promise.allSettled(batch.map(request => player({ ...setup, ...request, recording, signal, optionKeys, competing })))
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') continue
      const { trace } = result.value
      const order = batch[i]!.order
      if (order) requested.set(trace.id, order)
      if (trace.build === 'after') {
        for (const step of trace.steps) {
          const keys = optionKeys.get(step.result)
          if (!keys) continue
          const matches = chosen.getOrInsertComputed(trace.control + ' ' + step.number, () => new Set())
          for (const key of keys) matches.add(key)
        }
      }
      attempts.push(trace)
      readings.push(...result.value.readings)
    }
    // A rejected call cannot be retried in place. Wait for its siblings to
    // release their resources before returning the failure to the caller.
    const failed = results.find(r => r.status === 'rejected')
    if (failed && !signal.aborted) throw new Error('The attempt could not finish saving its evidence.', { cause: failed.reason })
  }
}

export async function replay(setup: Setup, saved: Evidence, subject: Subject, player = play) {
  const { signal, recording: { steps, control } } = subject
  const exclusive = simultaneous(steps) || !!control && 'step' in control && when(control.step) === 'at the same moment'
  try {
    return await playing(saved)(() => trials(setup, saved, subject, player), { exclusive, signal })
  } catch (error) {
    // A case cancelled in line has no attempt of its own, but still needs an interruption result.
    if (signal.aborted && error === signal.reason) {
      return assess(subject, { ...saved, builds: setup.run.builds, stop: interruption(signal) }).cases
    }
    throw error
  }
}
