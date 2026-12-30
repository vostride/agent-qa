import { assess, type RecordedCase } from '@vostride/answers/attempts'
import type { Run, StepResult } from '@vostride/protocol/facts'
import { play } from './attempt.ts'
import { interruption } from './clock.ts'
import { playing } from './limit.ts'

type Setup = Pick<Parameters<typeof play>[0], 'run' | 'image' | 'seed' | 'worker'>
type Evidence = Pick<Run, 'attempts' | 'readings'>

// The assessor owns retries and controls. Each request, including repeated
// entries in a single batch, gets a fresh attempt on its own copy of the data.
async function trials(setup: Setup, saved: Evidence, subject: RecordedCase & { signal: AbortSignal }) {
  const { signal, recording, expectation } = subject
  const { attempts, readings } = saved
  const optionKeys = new Map<StepResult, string[]>()
  const chosen = new Map<number, Set<string>>()
  for (;;) {
    const absentBefore = new Set(attempts.values().filter(trace => {
      const last = trace.steps.at(-1)
      if (trace.purpose !== 'before' || last?.result.outcome !== 'not sent' || !last.result.absentUnder) return false
      // Either the label or the submitted value can identify the same option after a rename.
      const renamed = optionKeys.get(last.result)?.some(key => chosen.get(last.number)?.has(key))
      // The old build may then have the same fault. What the change itself promises counts either way.
      return !renamed || expectation.basis === 'current'
    }).map(trace => trace.id))
    const { cases, next } = assess(subject, { attempts, readings, absentBefore, builds: setup.run.builds, stop: interruption(signal) })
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
