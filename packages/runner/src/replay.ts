import { assess, type RecordedCase } from '@vostride/answers/attempts'
import type { Recording, Step } from '@vostride/protocol/cases'
import type { Run, StepResult, Trace } from '@vostride/protocol/facts'
import { play } from './attempt.ts'
import { interruption } from './clock.ts'
import { playing } from './limit.ts'

type Setup = Pick<Parameters<typeof play>[0], 'run' | 'image' | 'seed' | 'worker'>
type Evidence = Pick<Run, 'attempts' | 'readings' | 'accepted'>

const tabOf = (step: Step) => 'as' in step ? JSON.stringify([step.as, step.tab ?? 'main']) : undefined

// The page that somebody had open when a step began.
function pageBefore({ steps }: Trace, recording: Recording, number: number) {
  const tab = tabOf(recording.steps[number - 1]!)
  return steps.findLast(s => s.number < number && s.result.after && tabOf(recording.steps[s.number - 1]!) === tab)?.result.after!.path
}

// The assessor owns retries and controls. Each request, including repeated
// entries in a single batch, gets a fresh attempt on its own copy of the data.
async function trials(setup: Setup, saved: Evidence, subject: RecordedCase & { signal: AbortSignal }) {
  const { signal, recording, expectation } = subject
  const { attempts, readings, accepted } = saved
  const optionKeys = new Map<StepResult, string[]>()
  const chosen = new Map<number, Set<string>>()
  for (;;) {
    const absentBefore = new Set(attempts.values().filter(trace => {
      const last = trace.steps.at(-1)
      if (!recording.checks.some(c => c.id === trace.check)) return false
      if (trace.purpose !== 'before' || last?.result.outcome !== 'not sent' || !last.result.absentUnder) return false
      const { absentUnder, after } = last.result
      const changed = attempts.find(t => t.purpose === 'first' && t.check === trace.check)
      // Only the page names the place of this control, so the new build must have had the same one open.
      if (absentUnder === after?.path && (!changed || pageBefore(changed, recording, last.number) !== absentUnder)) return false
      // Either the label or the submitted value can identify the same option after a rename.
      const renamed = optionKeys.get(last.result)?.some(key => chosen.get(last.number)?.has(key))
      // The old build may then have the same fault. What the change itself promises counts either way.
      return !renamed || expectation.basis === 'current'
    }).map(trace => trace.id))
    const { cases, next } = assess(subject, { attempts, readings, accepted, absentBefore, builds: setup.run.builds, stop: interruption(signal) })
    const batch = next.filter(item => 'purpose' in item)
    if (!batch.length) return cases

    const results = await Promise.allSettled(batch.map(request => play({ ...setup, ...request, recording, signal, optionKeys })))
    for (const result of results) {
      if (result.status === 'rejected') continue
      const { trace } = result.value
      if (trace.purpose === 'first' || trace.purpose === 'again') {
        for (const step of trace.steps) {
          const keys = optionKeys.get(step.result)
          if (!keys) continue
          const matches = chosen.getOrInsertComputed(step.number, () => new Set())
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

export const replay = (...input: Parameters<typeof trials>) => playing(() => trials(...input))
