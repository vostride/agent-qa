import type { Stats } from 'node:fs'
import { constants, open } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Lookup } from '@vostride/protocol/base'
import { parseData, type Recording, when } from '@vostride/protocol/cases'
import {
  Event, type Case, type Command, type Failure, type PlayedStep, type Reading, type Run, type SavedExtension, type SavedSearch,
  type SavedSkill, type Sentence, type Stop, type Trace,
} from '@vostride/protocol/facts'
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
    if (item.log) item.log = log(item.log)
  }
  function command(item: Command) {
    item.command = line(item.command)
    item.lastLines = line(item.lastLines)
  }
  function lookup(item: Lookup) {
    item.name = line(item.name)
  }
  function problem(item: SavedExtension | SavedSkill | SavedSearch) {
    if (item.problem) item.problem = line(item.problem)
  }
  function skill(item: SavedSkill) {
    problem(item)
    for (const use of item.uses ?? []) if (use.reason) use.reason = line(use.reason)
  }
  function search(item: SavedSearch) {
    problem(item)
    if (item.tried) item.tried = line(item.tried)
    if (item.refused) item.refused = item.refused.map(line)
    if (item.unseen) item.unseen = item.unseen.map(line)
  }
  function sentence(item: Sentence) {
    if ('example' in item) item.example = publicRecording(item.example, [], environment)
  }
  function outcome(item: Case) {
    if (item.answer === 'could not check') {
      item.details = line(item.details)
      if (item.remedy) item.remedy = line(item.remedy)
    }
  }
  if ('kind' in data) {
    if (data.kind === 'recording') data.recording = publicRecording(data.recording, [], environment)
    if (data.kind === 'probe') {
      stop(data.probe.stop)
      data.probe.lookups?.forEach(lookup)
    }
    if (data.kind === 'stop') stop(data.stop)
    if (data.kind === 'failure') failure(data.failure)
    if (data.kind === 'command') command(data.command)
    if (data.kind === 'lookup') lookup(data.lookup)
    if (data.kind === 'look') page(data.look.result)
    if (data.kind === 'step') step(data.step)
    if (data.kind === 'reading') reading(data.reading)
    if (data.kind === 'notice') data.notice = line(data.notice)
    if (data.kind === 'extension') problem(data.extension)
    if (data.kind === 'skill') skill(data.skill)
    if (data.kind === 'search') search(data.search)
    if (data.kind === 'sentence') sentence(data.sentence)
    if (data.kind === 'case') outcome(data.case)
    if (data.kind === 'gap') {
      data.gap.details = line(data.gap.details)
      data.gap.remedy = line(data.gap.remedy)
    }
    return
  }
  data.recordings = data.recordings.map(recording => publicRecording(recording, data.attempts, environment))
  if (data.startup?.answer === 'could not check') data.startup.details = line(data.startup.details)
  for (const probe of data.probes ?? []) {
    stop(probe.stop)
    probe.lookups?.forEach(lookup)
  }
  if (data.notices) data.notices = data.notices.map(line)
  data.extensions?.forEach(problem)
  data.skills?.forEach(skill)
  data.searches?.forEach(search)
  data.sentences?.forEach(sentence)
  for (const trace of data.attempts) {
    stop(trace.stop)
    trace.steps.forEach(step)
    trace.looks?.forEach(look => page(look.result))
    trace.failures?.forEach(failure)
    trace.commands?.forEach(command)
    trace.lookups?.forEach(lookup)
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
  const path = join(folder, 'events.jsonl')
  const writer = () => open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW)
  let sequence = 0
  let bytes = 0
  async function append(fact: Fact, publish?: () => Promise<void>) {
    const event: Event = { ...fact, version: 1, sequence: sequence + 1 }
    clean(event, environment)
    // readLines treats these separators as line breaks even inside JSON strings.
    const line = JSON.stringify(Event.parse(event)).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029') + '\n'
    let before: Stats | undefined
    try {
      {
        await using log = await writer()
        const current = await log.stat()
        // A failed rollback must never let the next fact complete a partial line.
        if (current.size !== bytes) throw new Error('The event log has changed')
        before = current
        await log.writeFile(line)
      }
      if (publish) await publish()
    } catch (error) {
      if (before) {
        await using log = await writer()
        const current = await log.stat()
        if (current.dev === before.dev && current.ino === before.ino && current.size > bytes) await log.truncate(bytes)
      }
      throw error
    }
    bytes += Buffer.byteLength(line)
    sequence++
  }
  async function complete(run: Run, publish: () => Promise<void>) {
    await checkEvents(folder, run, undefined, sequence)
    // A live reader can see this line while the closed result is being linked into place.
    await append({ kind: 'progress', progress: { kind: 'done', elapsedMs: run.elapsedMs, requires: 'run.json' } }, publish)
  }
  return { append, complete }
}

const extensionKey = (e: SavedExtension) => 'extension ' + JSON.stringify([e.side, e.name, e.origin])
const skillKey = (s: SavedSkill) => 'skill ' + s.side + ' ' + s.file
const searchKey = (s: SavedSearch) => 'search ' + s.extension + ' ' + s.search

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

export async function checkEvents(folder: string, run: Run, signal?: AbortSignal, beforeDone?: number) {
  await using log = await regular(join(folder, 'events.jsonl'))
  const files = new Map(run.files.map(file => [file.path, file.hash]))
  // Attempts can interleave. Each one keeps its own commands and missing names in order.
  const ordered = new Map<string, Iterator<unknown>>()
  if (run.notices) ordered.set('notice', run.notices.values())
  if (run.sentences) ordered.set('sentence', run.sentences.values())
  for (const trace of run.attempts) {
    if (trace.commands) ordered.set('command ' + trace.id, trace.commands.values())
    if (trace.lookups) ordered.set('lookup ' + trace.id, trace.lookups.values())
  }
  // A skill can be opened and a search can find more. Only the last event for each must match.
  const updates = new Map<string, { saved: unknown, mismatch?: number }>()
  for (const entry of run.extensions ?? []) updates.set(extensionKey(entry), { saved: entry })
  for (const entry of run.skills ?? []) updates.set(skillKey(entry), { saved: entry })
  for (const entry of run.searches ?? []) updates.set(searchKey(entry), { saved: entry })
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
    for (const command of trace.commands ?? []) evidence.add(command.id)
    if (trace.stop) evidence.add(trace.stop.id)
  }
  const proofs = new Set(Iterator.concat(run.cases, run.oldBugs)
    .filter(item => item.previous?.order || item.restsOn.some(id => evidence.has(id))).map(cited))
  let sequence = 0
  let done = false
  function match(key: string, value: unknown) {
    const update = updates.get(key)
    if (update) update.mismatch = isDeepStrictEqual(update.saved, value) ? 0 : sequence
    else if (!isDeepStrictEqual(ordered.get(key)?.next().value, value)) throw new Error('Unexpected event at line ' + sequence)
  }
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
    if (event.kind === 'command') match('command ' + event.attempt, event.command)
    if (event.kind === 'lookup') match('lookup ' + event.attempt, event.lookup)
    if (event.kind === 'notice') match('notice', event.notice)
    if (event.kind === 'sentence') match('sentence', event.sentence)
    if (event.kind === 'extension') match(extensionKey(event.extension), event.extension)
    if (event.kind === 'skill') match(skillKey(event.skill), event.skill)
    if (event.kind === 'search') match(searchKey(event.search), event.search)
    done = event.kind === 'progress' && event.progress.kind === 'done'
  }
  if (beforeDone === undefined ? !done : done || sequence !== beforeDone) throw new Error('The event log is incomplete')
  if (timings.size) throw new Error('Missing timing in the event log')
  if (proofs.size) throw new Error('The event log cites different timed attempts')
  if (files.size) throw new Error('Missing file event for ' + files.keys().next().value)
  for (const [key, events] of ordered) if (!events.next().done) throw new Error('Missing ' + key + ' event')
  for (const [key, { mismatch }] of updates) {
    if (mismatch === undefined) throw new Error('Missing ' + key + ' event')
    if (mismatch) throw new Error('Unexpected event at line ' + mismatch)
  }
}
