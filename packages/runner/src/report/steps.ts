import {
  bindings, groups, needsTiming, ofCommand, ofExtension, readInControl, readingStep, stepsIn, when, type Read, type Recording, type Step,
} from '@vostride/protocol/cases'
import type { PlayedStep, Trace } from '@vostride/protocol/facts'
import { groupKind, omittedStep } from '@vostride/protocol/timing'
import { publicInputs, publicStep } from '../inputs.ts'
import { literal } from '../plain.ts'

const quote = (text: string) => `“${text}”`
const who = ({ as, tab }: { as: string, tab?: string }) => tab && tab !== 'main' ? `${as} in tab ${quote(tab)}` : as

function scope(place?: { heading?: string, record?: string }) {
  return (place?.heading ? ' under ' + quote(place.heading) : '') + (place?.record ? ' in ' + quote(place.record) : '')
}

function part(name: string, input: Record<string, string> = {}) {
  const given = Object.entries(input).map(([key, value]) => key + ' ' + quote(value)).join(' and ')
  return quote(name) + (given && ' with ' + given)
}

function target(read: Read) {
  if ('read' in read) return (read.column ? [read.column].flat().map(quote).join(', ') + ' from ' : '') + part(read.read, read.with && publicInputs(read.with))
  if ('result' in read) return `${read.field}${'pointer' in read ? read.pointer ?? '' : ''} from ${quote(read.result)}`
  if ('header' in read) return 'the names of all columns'
  const where = scope(read.in) + (read.path ? ' on ' + read.path : '')
  if ('term' in read) return quote(read.term) + where
  if ('lines' in read) return 'the text' + where
  if ('column' in read) return [read.column].flat().map(quote).join(', ') + where
  const name = read.name === undefined ? '' : ' ' + quote(read.name)
  const element = read.role + name + where
  return read.field === 'clickable' ? `whether ${element} is clickable` : element
}

// Invitation links and codes come from a fresh reading on each attempt.
// Keep the reference even if the resulting page has a different address.
export function taken(step: Step, recording: Recording) {
  const token = step.do === 'open' ? step.path : step.do === 'type' ? step.text : ''
  if (!token.startsWith('{') || !token.endsWith('}')) return
  const read = recording.readings[token.slice(1, -1)]
  if (read && 'read' in read) return read
}

function action(step: Step, path?: string) {
  if (step.do === 'run') return `Run ${quote(step.command)} in the app’s container`
  if (!('as' in step)) return step.do === 'restart' ? 'Restart the app' : 'Update the app with its data'
  const person = who(step)
  if (ofExtension(step)) return `${person} uses ${part(step.do, step.with)}`
  switch (step.do) {
    case 'open': return `${person} opens ${step.path.includes('{') && path ? path : step.path}`
    case 'back': return `${person} goes back`
    case 'reload': return `${person} reloads the page`
    case 'scroll': return `${person} scrolls to ${step.y} px`
    case 'press': return `${person} presses ${quote(step.key)}`
    case 'request': {
      const body = step.body === undefined ? '' : (step.form ? ' as a form ' : ' ') + JSON.stringify(step.body)
      return `${person} sends ${step.method} ${step.path}${body}`
    }
    case 'wait': {
      const subject = step.reading ? target(step.reading) : `${quote(step.column!)} in row ${quote(step.row!)}`
      return `${person} waits for ${subject} to be ${quote(step.is)}`
    }
    default: {
      const element = `${step.role} ${quote(step.name)}${scope(step.in)}`
      if (step.do === 'type') return `${person} types ${quote(step.text)} into ${element}`
      if (step.do === 'choose') return `${person} chooses ${quote(step.option)} in ${element}`
      return `${person} ${step.do}s ${element}`
    }
  }
}

function outcome(steps: Step[], { timing, number }: PlayedStep) {
  const step = steps[number - (timing === 'forward' ? 2 : 1)]
  if (!step || !('as' in step)) return
  switch (timing) {
    case 'forward':
    case 'reverse': return step.as + '’s request went first.'
    case 'one request': return 'Only one request went out before the first answer.'
    case 'two requests': return 'Two requests went out together.'
    case 'late': return when(steps[number - 2]) ? 'The answer arrived after the later actions.' : 'The answer arrived after the next action.'
    case 'cancelled': return 'The page cancelled the request.'
    case 'waited': return `No answer could come late. The page made ${step.as} wait, loaded again or sent no request.`
  }
}

// A crash can end an attempt before its timing is known, so the case says how the people act.
function during(line: string, index: number, group: Step[], timing: PlayedStep['timing']) {
  if (!index || timing === 'waited') return line
  const kind = groupKind(group)
  if (kind !== 'late answer') return 'At the same moment ' + line + (kind === 'double click' ? ' again' : '')
  if (index > 1) return 'Then ' + line
  return (timing === 'cancelled' ? 'While the answer is pending, ' : 'Before the answer arrives, ') + line
}

export function timings(recording: Recording, attempt: Trace, passing = false) {
  const lines = new Set<string>()
  const actions = stepsIn(recording, attempt.control)
  for (const step of attempt.steps) {
    if (!step.timing || !needsTiming(actions, step.number)) continue
    if (passing && (step.timing === 'forward' || step.timing === 'reverse')) continue
    const line = outcome(actions, step)
    if (line) lines.add(line)
  }
  return [...lines].join(' ')
}

export function steps(recording: Recording, attempt: Trace, keys: string[], through?: number) {
  // The run keeps the names of seed values. The actual destination and newly made keys belong to this attempt.
  const seeds = Object.fromEntries(Object.entries(recording.values ?? {}).map(([key, value]) => [value.startData, '{' + key + '}']))
  const { control } = attempt
  const actions = stepsIn(recording, control)
  const omitted = omittedStep(actions, control)
  const values = bindings(recording, seeds)
  const lines: string[] = []
  if (recording.data === 'empty') lines.push('Start with an empty data folder')
  for (const [person, settings] of Object.entries(recording.people ?? {})) {
    if (!settings.javaScript) lines.push(`Turn off JavaScript for ${person}`)
  }
  function readAt(number?: number) {
    for (const key of keys) {
      if (readingStep(recording, key, control) !== number) continue
      const item = values.read(readInControl(recording.readings[key]!, recording.control, control))
      const verb = 'file' in item ? `downloads ${quote(item.link)} from row ${quote(item.file)} and reads` : 'reads'
      lines.push(ofCommand(item) ? `Read the output of ${quote(item.result)}` : `${who(item)} ${verb} ${target(item)}`)
    }
  }
  readAt(0)
  // A failure on the first action can still involve the rest of its group.
  let offset = 0
  for (const group of groups(actions, omitted)) {
    const played = attempt.steps.slice(offset, offset + group.length)
    if (!played.length || through && played[0]!.number > through) break
    offset += group.length
    const timing = played.at(-1)?.timing
    for (const [index, current] of played.entries()) {
      const { number, result } = current
      const original = group[index]!
      const from = taken(original, recording)
      const step = from ? original : values.step(original)
      const dialog = result.dialog ? ` and ${result.dialog.answer === 'accept' ? 'accepts' : 'dismisses'} the dialog` : ''
      const name = 'result' in step && step.result ? ` (result ${quote(step.result)})` : ''
      const line = from ? action(step) + ' from ' + target(from) :
        action(publicStep(step, result, {}, recording.values), result.after?.path)
      const note = current.timing && timing !== 'late' && outcome(actions, current)
      lines.push(during(line, index, group, timing) + dialog + name + (note ? '. ' + note : ''))
      if (current.timing === 'late') lines.push('Only now the answer arrives')
      values.record(step, result)
      readAt(number)
    }
  }
  const all = actions.length - (omitted ? 1 : 0)
  if (attempt.steps.length === all && attempt.steps.every(s => s.result.outcome === 'done')) readAt()
  for (const [key, value] of Object.entries(recording.values ?? {})) {
    if (lines.some(line => line.includes('{' + key + '}'))) lines.unshift(`Use ${quote(value.startData)} for {${key}}`)
  }
  return lines.map((line, index) => `${index + 1}. ${literal(line)}`)
}
