import { type Check, literalButtonName, readingKeys, type Recording, sameTab, shiftReadings, type Step, when } from '@vostride/protocol/cases'
import type { Reading, Trace } from '@vostride/protocol/facts'
import { readingsFor } from '@vostride/protocol/measurements'
import { isFormRefusal } from '@vostride/protocol/worker'

type Look = { recording: Recording, purpose: 'look', build: 'after', signal: AbortSignal }
type Options = {
  recording: Recording
  trace: Trace
  tried: Set<string>
  play: (look: Look) => Promise<{ trace: Trace, readings: Reading[] }>
  compare: (check: Check, readings: Map<string, Reading>) => 'pass' | 'fail' | 'unknown'
  signal: AbortSignal
}

export type Lead = { afterStep: number, added: Step[], check: Check, reading: Reading, other?: Reading }

function complete(trace: Trace, recording: Recording) {
  return !trace.stop && !trace.reason && trace.build === 'after' && trace.expectation === recording.expectation &&
    trace.steps.length === recording.steps.length &&
    trace.steps.every(({ number, result }, i) => number === i + 1 && result.outcome === 'done')
}

function* variants({ recording, trace, tried }: Options) {
  if (recording.steps.some(when) || recording.control && 'step' in recording.control && when(recording.control.step)) return
  if (trace.purpose !== 'first' && trace.purpose !== 'again') return
  if (trace.eligible === false || !complete(trace, recording)) return

  // Controls belong to the original replay. Their step numbers may change here.
  const { control, ...original } = recording
  for (const { number, result: effect } of trace.steps) {
    if (effect.outcome !== 'done' || !effect.form) continue
    const step = original.steps[number - 1]!
    if (step.do !== 'click' && step.do !== 'press') continue
    const { path, button, outcome } = effect.form
    const key = JSON.stringify([path, button, outcome])
    if (tried.has(key)) continue
    tried.add(key)

    // Back can restore the fields without restoring keyboard focus.
    const { as, tab, dialog } = step
    const target = step.do === 'click'
      ? { role: step.role, name: step.name, in: step.in }
      : { role: 'button', name: literalButtonName(button) }
    const submit: Step = { as, tab, do: 'click', ...target, dialog }
    const choices: Step[][] = [[{ as, tab, do: 'back' }, submit], [{ as, tab, do: 'reload' }], [submit]]
    for (const added of choices) {
      const steps = original.steps.toSpliced(number, 0, ...added)
      const variant = { ...original, steps, readAfter: shiftReadings(original, number, added.length) }
      yield { recording: variant, afterStep: number, added, accepted: outcome === 'accepted' ? step : undefined }
    }
  }
}

// Share tried across the passing cases of one run, including concurrent sessions.
export async function followUps(options: Options): Promise<Lead[]> {
  const { play, compare, signal } = options
  signal.throwIfAborted()
  const results = await Promise.allSettled(variants(options).map(async ({ recording, afterStep, added, accepted }) => {
    signal.throwIfAborted()
    const { trace, readings } = await play({ recording, build: 'after', purpose: 'look', signal })
    if (trace.purpose !== 'look' || !complete(trace, recording)) return []

    const reply = trace.steps[afterStep + added.length - 1]!.result.after
    const byId = new Map(readings.map(r => [r.id, r]))
    const leads: Lead[] = []
    for (const check of recording.checks) {
      const found = readingsFor(recording, check, trace, byId)
      if (found.size !== readingKeys(check).length) continue
      if (found.entries().some(([key, reading]) => {
        if (reading.state === 'not there' && reading.reason) return true
        if ((reading.after?.status ?? 0) < 400) return false
        if (!isFormRefusal(reading.after)) return true
        // Refusing a duplicate is normal. A later form can still reveal what the repeat changed.
        return !!accepted && sameTab(accepted, recording.readings[key]!) && reply?.documentNumber === reading.after?.documentNumber
      })) continue
      if (compare(check, found) === 'fail') leads.push({
        afterStep, added, check, reading: found.get(check.reading)!, ...(check.or && { other: found.get(check.or) }),
      })
    }
    return leads
  }))
  // Let every attempt close its browser and build before returning to the session.
  signal.throwIfAborted()
  return results.flatMap(result => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
}
