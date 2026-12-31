import type { Recording, Step } from '@vostride/protocol/cases'
import type { StepResult, Trace } from '@vostride/protocol/facts'
import { redact } from './plain.ts'

const hidden = '[private]'
export const password = /pass[-_ ]?(?:word|wd|phrase|code)/i
const credential = /(?:^|[^a-z])(?:pass|pwd?|pin|otp)(?:$|[^a-z])|one[-_ ]?time[-_ ]?code|secret|token|api[-_ ]?key|authorization/i
export const sensitive = (name: string) => password.test(name) || credential.test(name)
const readable = (result?: StepResult) => result?.outcome === 'done' && result.visibleInput

// A binding names the test input without revealing its value.
function reference(text: string, values: Recording['values']) {
  return values && text.startsWith('{') && text.endsWith('}') && Object.hasOwn(values, text.slice(1, -1))
}

export function publicStep(step: Step, result?: StepResult, environment: Record<string, string> = {}, values?: Recording['values']): Step {
  if (step.do === 'type') {
    if (reference(step.text, values)) return step
    return { ...step, text: readable(result) && !sensitive(step.name) ? redact(step.text, environment) : hidden }
  }
  if (step.do !== 'request' || step.body === undefined) return step
  const body = JSON.stringify(step.body, (key, value: unknown) => {
    if (typeof value === 'string' && reference(value, values)) return value
    if (sensitive(key) || !key && typeof value === 'string') return hidden
    return typeof value === 'string' ? redact(value, environment) : value
  })
  return { ...step, body: JSON.parse(body) }
}

// The live recording precedes the first browser visit. Only show typed text once
// the browser has identified a readable field on every attempt that reached it.
export function publicRecording(recording: Recording, attempts: Trace[], environment: Record<string, string>): Recording {
  const { steps, control, values } = recording
  const observed = new Map<Step, StepResult>()
  const alternate = control && 'step' in control ? control : undefined
  for (const trace of attempts) {
    if (trace.purpose === 'look' || !recording.checks.some(c => c.id === trace.check)) continue
    for (const { number, result } of trace.steps) {
      const step = trace.control === 'with another step' && alternate?.number === number ? alternate.step : steps[number - 1]
      if (step?.do === 'type' && (!observed.has(step) || !readable(result))) observed.set(step, result)
    }
  }
  const show = (step: Step) => publicStep(step, observed.get(step), environment, values)
  return {
    ...recording, steps: steps.map(show),
    ...(alternate && { control: { ...alternate, step: show(alternate.step) } }),
  }
}
