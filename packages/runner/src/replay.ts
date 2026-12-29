import { assess, type RecordedCase } from '@vostride/answers/attempts'
import type { Run } from '@vostride/protocol/facts'
import { play } from './attempt.ts'
import { interruption } from './clock.ts'

type Setup = Pick<Parameters<typeof play>[0], 'run' | 'image' | 'seed' | 'worker'>
type Evidence = Pick<Run, 'attempts' | 'readings'>

// The assessor owns retries and controls. Each request, including repeated
// entries in a single batch, gets a fresh attempt on its own copy of the data.
export async function replay(setup: Setup, saved: Evidence, subject: RecordedCase & { signal: AbortSignal }) {
  const { signal, recording } = subject
  const { attempts, readings } = saved
  for (;;) {
    const absentBefore = new Set(attempts.values().filter(trace => {
      const last = trace.steps.at(-1)?.result
      return trace.purpose === 'before' && last?.outcome === 'not sent' && last.absentUnder
    }).map(trace => trace.id))
    const { cases, next } = assess(subject, { attempts, readings, absentBefore, builds: setup.run.builds, stop: interruption(signal) })
    const batch = next.filter(item => 'purpose' in item)
    if (!batch.length) return cases

    const results = await Promise.allSettled(batch.map(request => play({ ...setup, ...request, recording, signal })))
    for (const result of results) {
      if (result.status === 'rejected') continue
      attempts.push(result.value.trace)
      readings.push(...result.value.readings)
    }
    // A rejected call cannot be retried in place. Wait for its siblings to
    // release their resources before returning the failure to the caller.
    const failed = results.find(r => r.status === 'rejected')
    if (failed && !signal.aborted) throw new Error('The attempt could not finish saving its evidence.', { cause: failed.reason })
  }
}
