import { constants, open } from 'node:fs/promises'
import { join } from 'node:path'
import { parseData, type Recording, when } from '@vostride/protocol/cases'
import { Event, type Case, type Failure, type PlayedStep, type Reading, type Run, type Stop, type Trace } from '@vostride/protocol/facts'
import { diagnostic, publicMiss, publicRecording, publicStep } from '../inputs.ts'
import { regular } from './files.ts'

export type Fact<E = Event> = E extends Event ? Omit<E, 'version' | 'sequence'> : never

// Scrub diagnostics, leaving quoted promises and the bytes a check compared alone.
export function clean(data: Run | Event, environment: Record<string, string>) {
  const line = (text: string) => diagnostic(text, environment)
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
    if (item.missed) item.missed = publicMiss(item.missed, environment)
    page(result.after)
    if (result.outcome !== 'done') result.because = line(result.because)
  }
  function reading(item: Reading) {
    page(item.after)
    if ('reason' in item && item.reason) item.reason = line(item.reason)
  }
  function outcome(item: Case) {
    if (item.answer === 'could not check') {
      item.details = line(item.details)
      if (item.remedy) item.remedy = line(item.remedy)
    }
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
    if (data.kind === 'gap') {
      data.gap.details = line(data.gap.details)
      data.gap.remedy = line(data.gap.remedy)
    }
    return
  }
  data.recordings = data.recordings.map(recording => publicRecording(recording, data.attempts, environment))
  if (data.startup?.answer === 'could not check') data.startup.details = line(data.startup.details)
  for (const probe of data.probes ?? []) stop(probe.stop)
  for (const trace of data.attempts) {
    stop(trace.stop)
    trace.steps.forEach(step)
    trace.looks?.forEach(look => page(look.result))
    trace.failures?.forEach(failure)
    if (trace.details) trace.details = line(trace.details)
    if (trace.remedy) trace.remedy = line(trace.remedy)
  }
  data.readings.forEach(reading)
  data.cases.forEach(outcome)
  data.oldBugs.forEach(outcome)
  for (const gap of data.gaps) {
    gap.details = line(gap.details)
    gap.remedy = line(gap.remedy)
  }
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

// Typed inputs can be masked differently in the live journal. The timing must agree exactly.
function requested({ steps, checks, control }: Recording) {
  const replacement = control && 'step' in control ? control : undefined
  if (!when(replacement?.step) && !steps.some(when)) return
  return JSON.stringify([checks.map(c => [c.id, c.or]), steps.map(when), replacement?.number, when(replacement?.step)])
}

const timed = (s: PlayedStep) => when(s.step) || s.timing || s.missed

function trial({ id, purpose, control, build }: Pick<Trace, 'id' | 'purpose' | 'control' | 'build'>) {
  return JSON.stringify([id, purpose, control, build])
}

function observed(attempt: string, { number, step, result, timing, missed }: PlayedStep) {
  return JSON.stringify([attempt, number, result.outcome, when(step), timing, missed?.details, missed?.remedy])
}

function cited(item: Case) {
  return JSON.stringify([item.expectation, item.check, item.restsOn, item.before, item.picture, item.failed, item.tried, item.previous?.order])
}

export async function checkEvents(folder: string, run: Run, signal?: AbortSignal) {
  await using log = await regular(join(folder, 'events.jsonl'))
  const files = new Map(run.files.map(file => [file.path, file.hash]))
  const timings = new Set(run.recordings.map(requested).filter(Boolean))
  const attempts = new Set<string>()
  const evidence = new Set<string>()
  for (const trace of run.attempts) if (trace.steps.some(timed)) {
    // Include the unmarked partner. The last step alone cannot prove a completed group.
    attempts.add(trace.id)
    timings.add(trial(trace))
    for (const step of trace.steps) timings.add(observed(trace.id, step))
    for (const id of trace.readings) evidence.add(id)
    for (const failure of trace.failures ?? []) evidence.add(failure.id)
    if (trace.stop) evidence.add(trace.stop.id)
  }
  const proofs = new Set(Iterator.concat(run.cases, run.oldBugs)
    .filter(item => item.previous?.order || item.restsOn.some(id => evidence.has(id))).map(cited))
  let sequence = 0
  let done = false
  for await (const line of log.readLines({ signal, autoClose: false })) {
    const event = Event.parse(parseData(line))
    if (done || event.sequence !== ++sequence) throw new Error('Unexpected event at line ' + sequence)
    let key: string | undefined
    if (event.kind === 'recording') key = requested(event.recording)
    if (event.kind === 'attempt' && attempts.has(event.attempt.id)) key = trial({ ...event.attempt, build: event.build })
    if (event.kind === 'step' && (attempts.has(event.attempt) || timed(event.step))) key = observed(event.attempt, event.step)
    // An initial assessment and the final case can both be in the journal.
    if (event.kind === 'case') proofs.delete(cited(event.case))
    if (key && !timings.delete(key)) throw new Error('Unexpected timing at line ' + sequence)
    if (event.kind === 'file') {
      if (files.get(event.file.path) !== event.file.hash) throw new Error('Unexpected file: ' + event.file.path)
      files.delete(event.file.path)
    }
    done = event.kind === 'progress' && event.progress.kind === 'done'
  }
  if (!done) throw new Error('The event log is incomplete')
  if (timings.size) throw new Error('Missing timing in the event log')
  if (proofs.size) throw new Error('The event log cites different timed attempts')
  if (files.size) throw new Error('Missing file event for ' + files.keys().next().value)
}
