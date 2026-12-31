import { constants, open } from 'node:fs/promises'
import { join } from 'node:path'
import { parseData } from '@vostride/protocol/cases'
import { Event, type Case, type Failure, type PlayedStep, type Reading, type Run, type Stop } from '@vostride/protocol/facts'
import { password, publicRecording, publicStep } from '../inputs.ts'
import { plain, redact } from '../plain.ts'
import { regular } from './files.ts'

export type Fact<E = Event> = E extends Event ? Omit<E, 'version' | 'sequence'> : never

const quoted = String.raw`"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?`
// SQLite quotes the invalid SQL here. A message about an unrecognized access_token still needs redaction.
const sqliteToken = String.raw`(?<=\bunrecognized )token: "`
// In JSON or a printed object the rest of the line can say what went wrong, so only the value goes.
const loggedField = new RegExp(
  String.raw`\b(?!${sqliteToken})((?i:(?:set-)?cookie|(?:proxy-)?authorization|\w*(?:token|${password.source})|pass|pwd?))(["']?)(\s*:\s*)(?:${quoted}|\[(?:${quoted}|[^\]"'])*\]?)`, 'g')

// Scrub diagnostics, leaving quoted promises and the bytes a check compared alone.
export function clean(data: Run | Event, environment: Record<string, string>) {
  const line = (text: string) => redact(plain(text), environment)
    .replaceAll(loggedField, '$1$2$3$2[redacted]$2')
    .replaceAll(/\b((?:set-cookie|cookie|authorization|proxy-authorization):)[^\n]*/gi, '$1 [redacted]')
  // Node can print the values of Set-Cookie on separate lines.
  const log = (lines: string[]) => lines.length ? line(lines.join('\n')).split('\n') : []
  function stop(item?: Stop) {
    if (!item) return
    item.command = item.command.map(line)
    item.lastLines = log(item.lastLines)
  }
  function failure(item: Failure) {
    item.details = line(item.details)
    if (item.kind === 'exit') item.lastLines = log(item.lastLines)
    if (item.kind === 'empty page') item.scriptErrors = item.scriptErrors.map(line)
  }
  function page(item?: { scriptErrors?: string[] }) {
    if (item?.scriptErrors) item.scriptErrors = item.scriptErrors.map(line)
  }
  function step(item: PlayedStep) {
    const { result } = item
    if (item.step) item.step = publicStep(item.step, result, environment)
    page(result.after)
    if (result.outcome !== 'done') result.because = line(result.because)
  }
  function reading(item: Reading) {
    page(item.after)
    if ('reason' in item && item.reason) item.reason = line(item.reason)
  }
  function outcome(item: Case) {
    if (item.answer === 'could not check') item.details = line(item.details)
  }
  if ('kind' in data) {
    if (data.kind === 'recording') data.recording = publicRecording(data.recording, [], environment)
    if (data.kind === 'probe') stop(data.probe.stop)
    if (data.kind === 'stop') stop(data.stop)
    if (data.kind === 'failure') failure(data.failure)
    if (data.kind === 'look') page(data.look.result)
    if (data.kind === 'step') step(data.step)
    if (data.kind === 'reading') reading(data.reading)
    if (data.kind === 'case') outcome(data.case)
    if (data.kind === 'gap') data.gap.details = line(data.gap.details)
    return
  }
  data.recordings = data.recordings.map(recording => publicRecording(recording, data.attempts, environment))
  for (const probe of data.probes ?? []) stop(probe.stop)
  for (const trace of data.attempts) {
    stop(trace.stop)
    trace.steps.forEach(step)
    trace.looks?.forEach(look => page(look.result))
    trace.failures?.forEach(failure)
    if (trace.details) trace.details = line(trace.details)
  }
  data.readings.forEach(reading)
  data.cases.forEach(outcome)
  data.oldBugs.forEach(outcome)
  for (const gap of data.gaps) gap.details = line(gap.details)
}

export function journal(folder: string, environment: Record<string, string>) {
  let sequence = 0
  return async (fact: Fact) => {
    const event: Event = { ...fact, version: 1, sequence: sequence + 1 }
    clean(event, environment)
    await using log = await open(join(folder, 'events.jsonl'), constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW)
    await log.writeFile(JSON.stringify(Event.parse(event)) + '\n')
    sequence++
  }
}

export async function checkEvents(folder: string, run: Run, signal?: AbortSignal) {
  await using log = await regular(join(folder, 'events.jsonl'))
  const files = new Map(run.files.map(file => [file.path, file.hash]))
  let sequence = 0
  let done = false
  for await (const line of log.readLines({ signal, autoClose: false })) {
    const event = Event.parse(parseData(line))
    if (done || event.sequence !== ++sequence) throw new Error('Unexpected event at line ' + sequence)
    if (event.kind === 'file') {
      if (files.get(event.file.path) !== event.file.hash) throw new Error('Unexpected file: ' + event.file.path)
      files.delete(event.file.path)
    }
    done = event.kind === 'progress' && event.progress.kind === 'done'
  }
  if (!done) throw new Error('The event log is incomplete')
  if (files.size) throw new Error('Missing file event for ' + files.keys().next().value)
}
