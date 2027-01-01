import { bindings, ofCommand, ofExtension, type Read, type Recording, type Step } from '@vostride/protocol/cases'
import type { Trace } from '@vostride/protocol/facts'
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

export function steps(recording: Recording, attempt: Trace, keys: string[], through?: number) {
  // The run keeps the names of seed values. The actual destination and newly made keys belong to this attempt.
  const seeds = Object.fromEntries(Object.entries(recording.values ?? {}).map(([key, value]) => [value.startData, '{' + key + '}']))
  const values = bindings(recording, seeds)
  const lines: string[] = []
  if (recording.data === 'empty') lines.push('Start with an empty data folder')
  for (const [person, settings] of Object.entries(recording.people ?? {})) {
    if (!settings.javaScript) lines.push(`Turn off JavaScript for ${person}`)
  }
  function readAt(number?: number) {
    for (const key of keys) {
      if (recording.readAfter?.[key] !== number) continue
      const item = values.read(recording.readings[key]!)
      const verb = 'file' in item ? `downloads ${quote(item.link)} from row ${quote(item.file)} and reads` : 'reads'
      lines.push(ofCommand(item) ? `Read the output of ${quote(item.result)}` : `${who(item)} ${verb} ${target(item)}`)
    }
  }
  readAt(0)
  for (const { number, result } of attempt.steps) {
    if (through && number > through) break
    const step = values.step(recording.steps[number - 1]!)
    const dialog = result.dialog ? ` and ${result.dialog.answer === 'accept' ? 'accepts' : 'dismisses'} the dialog` : ''
    const name = 'result' in step && step.result ? ` (result ${quote(step.result)})` : ''
    lines.push(action(publicStep(step, result, {}, recording.values), result.after?.path) + dialog + name)
    values.record(step, result)
    readAt(number)
  }
  if (attempt.steps.length === recording.steps.length && attempt.steps.every(s => s.result.outcome === 'done')) readAt()
  for (const [key, value] of Object.entries(recording.values ?? {})) {
    if (lines.some(line => line.includes('{' + key + '}'))) lines.unshift(`Use ${quote(value.startData)} for {${key}}`)
  }
  return lines.map((line, index) => `${index + 1}. ${literal(line)}`)
}
