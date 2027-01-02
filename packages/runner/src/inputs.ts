import type { Example, Recording, Step } from '@vostride/protocol/cases'
import type { PlayedStep, StepResult, Trace } from '@vostride/protocol/facts'
import { parseValue } from '@vostride/protocol/json'
import { maskAround, maskValue, plain, redact, type Mask } from './plain.ts'

const hidden = '[private]'
const password = /pass[-_ ]?(?:word|wd|phrase|code)/i
const credential = /(?:^|[^a-z])(?:pass|pwd?|pin|otp)(?:$|[^a-z])|one[-_ ]?time[-_ ]?code|secret|token|api[-_ ]?key|authorization/i
export const sensitive = (name: string) => password.test(name) || credential.test(name)
export const readable = (result?: StepResult) => result?.outcome === 'done' && result.visibleInput

const quoted = String.raw`"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?`
// SQLite quotes the invalid SQL here. A message about an unrecognized access_token still needs redaction.
const sqliteToken = String.raw`(?<=\bunrecognized )token: "`
// In JSON or a printed object the rest of the line can say what went wrong, so only the value goes.
const loggedField = new RegExp(
  String.raw`\b(?!${sqliteToken})((?i:(?:set-)?cookie|(?:proxy-)?authorization|\w*(?:token|${password.source})|pass|pwd?))(["']?)(\s*:\s*)(?:${quoted}|\[(?:${quoted}|[^\]"'])*\]?)`, 'g')

export function hidePrivate(text: string, values: ReadonlySet<string>, phrases?: string[]) {
  for (const value of values) {
    // A short PIN can also be a digit of an unrelated price or line number.
    const match = /^\d+$/.test(value) ? new RegExp(`(?<![\\d.])${value}(?!\\d|\\.\\d)`, 'g') : value
    text = maskValue(text, match, hidden, phrases)
  }
  return text
}

// A live tool reply can show an error before it reaches the journal.
export function diagnostic(text: string, environment: Record<string, string>) {
  return hideSecrets(plain(text), environment)
}

// A reading can return an app log. Keep literal characters that checks can distinguish.
export function hideSecrets(text: string, environment: Record<string, string>, phrases?: string[] | Mask) {
  text = redact(text, environment, phrases)
  const field = maskAround(text, phrases)
  text = text.replaceAll(loggedField, (match, name, quote, separator, at) => {
    const prefix = name + quote + separator
    return prefix + field(match.slice(prefix.length), at + prefix.length, quote + '[redacted]' + quote)
  })
  const header = maskAround(text, phrases)
  return text.replaceAll(/\b((?:set-cookie|cookie|authorization|proxy-authorization):)([^\n]*)/gi, (_, name, value, at) =>
    name + header(value, at + name.length, ' [redacted]'))
}

export function publicMiss({ details, remedy }: NonNullable<PlayedStep['missed']>, environment: Record<string, string>) {
  return { details: diagnostic(details, environment), remedy: diagnostic(remedy, environment) }
}

// A binding names the test input without revealing its value.
function reference(text: string, values: Recording['values']) {
  return values && text.startsWith('{') && text.endsWith('}') && Object.hasOwn(values, text.slice(1, -1))
}

export function publicInputs(input: Record<string, string>, environment: Record<string, string> = {}) {
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, sensitive(key) ? hidden : redact(value, environment)]))
}

// structuredClone cannot copy raw JSON numbers. They are already immutable.
export function copyData<T>(value: T): T {
  if (!value || typeof value !== 'object' || JSON.isRawJSON(value)) return value
  if (Array.isArray(value)) return value.map(copyData) as T
  return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, copyData(part)])) as T
}

export function publicStep(step: Step, result?: StepResult, environment: Record<string, string> = {}, values?: Recording['values']): Step {
  if (step.do === 'run') return { ...step, command: diagnostic(step.command, environment) }
  if ('with' in step && step.with) {
    return { ...step, with: publicInputs(step.with, environment) }
  }
  if (step.do === 'type') {
    if (reference(step.text, values)) return step
    return { ...step, text: readable(result) && !sensitive(step.name) ? redact(step.text, environment) : hidden }
  }
  if (step.do !== 'request' || step.body === undefined) return step
  const body = JSON.stringify(step.body, (key, value: unknown) => {
    if (typeof value === 'string' && reference(value, values)) return value
    if (sensitive(key) || /^(?:set-)?cookie$/i.test(key) || !key && typeof value === 'string') return hidden
    return typeof value === 'string' ? redact(value, environment) : value
  })
  return { ...step, body: parseValue(body) }
}

// The live recording precedes the first browser visit. Show typed text only once
// the browser has confirmed a readable field on every attempt that may have typed it.
export function publicRecording<T extends Example & Pick<Recording, 'values'>>(recording: T, attempts: Trace[], environment: Record<string, string>): T {
  const { steps, control, values } = recording
  const observed = new Map<Step, StepResult>()
  const alternate = control && 'step' in control ? control : undefined
  for (const trace of attempts) {
    if (trace.purpose === 'look' || !recording.checks.some(c => c.id === trace.check)) continue
    for (const { number, result } of trace.steps) {
      if (result.outcome === 'not sent') continue
      const step = trace.control === 'with another step' && alternate?.number === number ? alternate.step : steps[number - 1]
      if (step?.do === 'type' && (!observed.has(step) || !readable(result))) observed.set(step, result)
    }
  }
  const show = (step: Step) => publicStep(step, observed.get(step), environment, values)
  const readings = Object.fromEntries(Object.entries(recording.readings).map(([name, read]) => [
    name, 'read' in read && read.with ? { ...read, with: publicInputs(read.with, environment) } : read,
  ]))
  return {
    ...recording, steps: steps.map(show), readings,
    ...(alternate && { control: { ...alternate, step: show(alternate.step) } }),
  }
}
