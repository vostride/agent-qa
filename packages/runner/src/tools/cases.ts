import { isDeepStrictEqual } from 'node:util'
import { compareCheck } from '@vostride/answers/compare'
import { explain } from '@vostride/protocol/base'
import {
  declaredNames, groups, needsTiming, readingKeys, Recording, recordingFor, wantsSaved, type Check, type Read, type Step,
} from '@vostride/protocol/cases'
import { acceptedValues, byHand, ownFailure, type Case, type Reading, type SavedExpectation, type Trace } from '@vostride/protocol/facts'
import { openFailure, reproduces } from '@vostride/protocol/occasional'
import { untimed } from '@vostride/protocol/timing'
import { needsCommand, noCommands } from '../attempt/sequence.ts'
import type { Lead } from '../follow-ups.ts'
import { copyData } from '../inputs.ts'
import { observation, Refusal, requireProof, surface, type Facts, type Input } from './evidence.ts'
import type { VisitOptions, Visits } from './visits.ts'

type Seen = NonNullable<Input<'expect'>['seen']>
export type Assessment = {
  expectation: SavedExpectation
  recording: Recording
  seen?: Seen & { trace: Trace, observations: Reading[], recording: Recording }
  known?: Case[] // The same case has been played before.
  signal: AbortSignal
}
// A visit that showed more than its recording is played again as a case of its own.
export type AssessCase = (input: Assessment) => Promise<{ cases: Case[], visit?: Recording, leads?: Lead[] }>

export function sameSelector(a: Read, b: Read) {
  return isDeepStrictEqual({ ...a, tab: a.tab ?? 'main' }, { ...b, tab: b.tab ?? 'main' })
}

function action(step: Step) {
  return 'as' in step ? { ...step, tab: step.tab ?? 'main', deciding: undefined } : { ...step, deciding: undefined }
}

export function sameAction(a: Step, b: Step) {
  return isDeepStrictEqual(action(a), action(b))
}

const inGroups = (steps: Step[]) => groups(steps).flatMap(group => group.map(step => ({ step, group }))).toArray()

// The control can replace a different action from the one marked as deciding.
function alignControl(original: Recording, full: Recording) {
  const control = full.control && 'number' in full.control ? full.control : undefined
  const deciding = original.steps.findIndex(s => 'deciding' in s && s.deciding)
  if (!control && deciding < 0) return
  const recorded = inGroups(original.steps)
  const visited = inGroups(full.steps)
  function locate(index: number) {
    const target = recorded[index]!
    function find(matches: (item: typeof target) => boolean) {
      const candidates = visited.filter(matches)
      if (index === deciding || deciding < 0) {
        const marked = candidates.filter(({ step }) => 'deciding' in step && step.deciding)
        if (marked.length === 1) return marked[0]
      }
      if (candidates.length === recorded.filter(matches).length) return candidates[recorded.slice(0, index).filter(matches).length]
    }
    // The same click can also have come earlier, on its own. And a recording can leave out the timing that the visit had.
    const timed = target.group.length > 1 && find(({ step, group }) => sameAction(step, target.step) &&
      group.length === target.group.length && group.every((s, i) => sameAction(s, target.group[i]!)))
    const chosen = timed || find(({ step }) => sameAction(untimed(step), untimed(target.step)))
    requireProof(chosen, 'Identify the same deciding action in the recording and the visit.')
    return chosen.step
  }
  if (control) control.number = full.steps.indexOf(locate(control.number - 1)) + 1
  const marked = deciding >= 0 && locate(deciding)
  for (const step of full.steps) if ('deciding' in step) delete step.deciding
  if (marked) Object.assign(marked, { deciding: true })
}

function observed(visit: Visits, recording: Recording, seen: Seen, submitted: Check[]) {
  const trace = visit.traces.get(seen.attempt)
  requireProof(trace?.build === 'after', 'Use a visit of your own on the new build.')
  const names = declaredNames(recording)
  requireProof(!recording.checks.some(c => wantsSaved(c, names)), 'Each attempt saves a value of its own for these checks.')
  const measured = new Map<string, Reading>()
  let at = 0
  const pages = new Map<string, number>()
  for (const [name, id] of Object.entries(seen.readings)) {
    if (!Object.hasOwn(recording.readings, name)) {
      const check = submitted.find(c => c.id === name)
      if (check) {
        const keys = readingKeys(check).map(key => '“' + key + '”').join(' and ')
        throw new Refusal('In seen.readings, use the reading ' + (check.or ? 'names ' : 'name ') + keys + ' for the check “' + name + '”.')
      }
    }
    const found = visit.measured.get(id)
    requireProof(found?.reading.attempt.id === trace.id && recording.checks.some(c => readingKeys(c).includes(name)) &&
      sameSelector(recording.readings[name]!, found.selector), 'Use the ID for “' + name + '” read in that visit with the same selector.')
    if ('result' in found.selector) {
      const result = found.selector.result
      const source = trace.steps.find(s => s.number === found.reading.step)?.step
      const expected = recording.steps.find(s => 'result' in s && s.result === result)
      requireProof(source && expected && sameAction(untimed(source), untimed(expected)),
        'The result for “' + name + '” came from a different action.')
    } else pages.set(name, found.reading.step ?? 0)
    at = Math.max(at, found.at, found.reading.step ?? 0)
    measured.set(name, found.reading)
  }
  const visited = trace.steps.slice(0, at)
  const missed = visited.find(s => s.missed && needsTiming(visited.map(v => v.step!), s.number))
  requireProof(!missed, 'Step ' + missed?.number + ' missed its timing there.')
  for (const [name, reading] of measured) {
    if (reading.state === 'read' || reading.state === 'not there') continue
    requireProof(reading.state === 'not read' && reading.notFound === 'entries' && recording.checks.some(c =>
      c.or && readingKeys(c).includes(name) && compareCheck(c, measured).result === 'pass'), '“' + name + '” was inconclusive.')
  }
  for (const check of recording.checks) {
    if (check.or && (check.given || readingKeys(check).some(key => measured.has(key)))) {
      requireProof(measured.has(check.reading) && measured.has(check.or),
        `Include both “${check.reading}” and “${check.or}” from that visit.`)
    }
    if (check.given) requireProof(compareCheck(check, measured).result === 'pass',
      'Show a passing setup reading for “' + check.reading + '” in that visit.')
  }
  requireProof(recording.checks.some(c => !c.given && Object.hasOwn(seen.readings, c.reading)), 'Include an effect from the visit.')
  // A page opened by read is already a step. Measure it there, before later
  // actions can change it, and skip corrections which were never sent.
  const played = visited.filter(s => s.result.outcome === 'done')
  const steps = played.map(s => ({ ...s.step! }))
  const full = copyData({ ...seen, trace, observations: measured.values().toArray(), recording: { ...recording, steps } })
  alignControl(recording, full.recording)
  for (const [name, number] of pages) {
    const selector = full.recording.readings[name]!
    if ('path' in selector) delete selector.path
    // Even the last observation must precede any extra check that opens another page.
    const step = played.findLastIndex(s => s.number <= number) + 1
    ;(full.recording.readAfter ??= {})[name] = step
  }
  const checked = Recording.safeParse(full.recording)
  requireProof(checked.success, checked.success ? '' : 'The complete visit does not fit. ' + explain(checked.error))
  return full
}

export function protectedFailure(saved: Facts, item: Case) {
  const reviews = saved.validations?.filter(v => v.expectation === item.expectation && v.check === item.check)
  const pending = item.next?.some(n => 'ask' in n && n.ask !== 'another recording')
  if (openFailure(item) || ownFailure(item.previous) && !pending ||
    reviews?.some(v => v.word === 'real') || acceptedValues(saved).some(a => a.check === item.check)) return true
  return (item.answer === 'broken' || !!item.failed || pending) && !reviews?.some(v => v.word === 'explained')
}

const content = ({ ifBroken, madeWith, checks, ...rest }: Recording) => ({ ...rest, checks: checks.map(({ id, ...check }) => check) })
export const sameCase = (a: Recording, b: Recording) => isDeepStrictEqual(content(a), content(b))

// Playing the same case again shows nothing new, but its promise may have a source by now.
function playedBefore(saved: Facts, recording: Recording) {
  const same = saved.recordings.findLast(r => sameCase(r, recording))
  if (!same) return
  // Handing in the same case again must not give accepted values new check IDs.
  const intended = new Set(acceptedValues(saved).map(a => a.check))
  const effects = same.checks.filter(c => !c.given && !intended.has(c.id))
  const cases = effects.flatMap(c => saved.cases.find(item => item.check === c.id) ?? [])
  if (cases.length < effects.length || cases.some(c => c.answer === 'could not check')) return
  // It may have worked after a later failing build or without a review. An open failure still needs it on the build that had it.
  const open = saved.cases.filter(item => effects.some(c => c.replaces && c.replaces === openFailure(item)))
  if (cases.every(c => c.answer === 'works') && !open.every(item => cases.some(c => reproduces(c, item)))) return
  return { recording: same, cases }
}

function checkIds(saved: Facts, recording: Recording, issued: Set<string>) {
  const used = new Set(saved.recordings.flatMap(r => r.checks.map(c => c.id)))
  const ids = new Map<string, string>()
  let n = 0
  for (const check of recording.checks) {
    if (check.replaces) {
      const prior = saved.cases.find(c => c.expectation === recording.expectation && (c.check ?? openFailure(c)) === check.replaces)
      requireProof(!check.given && prior && issued.has(check.replaces), 'Replace only an earlier effect check of this promise.')
      requireProof(openFailure(prior) || !protectedFailure(saved, prior), 'An observed failure needs an independent explanation before a replacement.')
    }
    let id = 'c' + ++n
    while (used.has(id)) id = 'c' + ++n
    ids.set(check.id, id)
    check.id = id
  }
  return ids
}

// These only lead to a page.
export const quiet: ReadonlySet<Step['do']> = new Set(['open', 'back', 'reload', 'scroll', 'wait'])

function checkSubject(entry: SavedExpectation, recording: Recording, visit: Visits) {
  const { steps, readings, checks, control } = recording
  requireProof(!needsCommand(recording), noCommands)
  requireProof(!byHand(entry, recording), 'Somebody wrote this case by hand. Name in “replaces” the check that yours goes on with.')
  for (const as of Object.keys(recording.people ?? {})) visit.person(as)
  for (const step of control && 'step' in control ? [...steps, control.step] : steps) {
    if ('as' in step) visit.person(step.as)
  }
  if (control && 'as' in control) for (const as of Object.values(control.as)) visit.person(as)
  for (const read of Object.values(readings)) visit.person(read.as)

  const effects = checks.filter(c => !c.given).flatMap(readingKeys).map(key => readings[key]!)
  requireProof(steps.some(s => 'as' in s && s.as === entry.as && !quiet.has(s.do)) || effects.some(r => r.as === entry.as),
    'Try the promised action or read an effect as ' + entry.as + '.')
  const made = new Set(steps.flatMap(s => s.do === 'click' && s.as === entry.as && s.makes ? ['{' + s.makes.name + '}'] : []))
  const forms = new Set(steps.flatMap(s => s.do === 'request' && s.form ? [s.result] : []))
  // A page also shows the row of a file and the reply to its form.
  const onPage = (r: Read) => 'file' in r && made.has(r.file) || 'result' in r && forms.has(r.result)
  requireProof(effects.some(r => surface(r) === entry.surface || entry.surface === 'page' && onPage(r)),
    'Check an effect on the promised surface (' + entry.surface + ').')
  for (const read of effects) {
    if ('role' in read && (read.field === 'clickable' || read.all && ['button', 'link'].includes(read.role))) {
      requireProof(read.in, 'Scope the control to its heading or record.')
    }
  }
}

const unpromised = 'Nobody promised this, so it can only become a question. If a page of the old build says so, ' +
  'read that page there, and hand in the same entry again with this source.'

function summary(item: Case, saved: Facts, { basis, loss }: SavedExpectation) {
  const { check, answer, failed, tried, old, missing, tooMuch, next } = item
  const review = saved.validations?.find(v => v.check === check && v.expectation === item.expectation)
  const replacement = saved.replacements?.find(r => r.check === check)
  const pending = next?.some(n => 'ask' in n && n.ask === 'second look') && review?.word !== 'real'
  const question = pending && basis === 'idea' && !loss
  return {
    check, answer: pending ? 'could not check' : answer, failed, tried, old, missing, tooMuch,
    next: question ? undefined : next, question: question ? unpromised : undefined,
    secondLook: review?.word, because: review?.because,
    replacement: replacement && { answer: replacement.answer, why: replacement.why },
    ...(item.answer === 'could not check' && { reason: item.reason, details: item.details, remedy: item.remedy }),
  }
}

function unfinished({ recording, seen, signal }: Assessment, check: Check): Case {
  const id = seen?.readings[check.reading]
  return {
    expectation: recording.expectation, check: check.id, restsOn: id ? [id] : [], answer: 'could not check',
    reason: !signal.aborted ? 'not settled' : signal.reason?.name === 'TimeoutError' ? 'out of time' : 'stopped',
    details: 'The recording did not finish.', remedy: 'Repeat the verification.',
  }
}

export async function submitCase(
  options: VisitOptions & { assessCase: AssessCase }, visit: Visits, entry: SavedExpectation,
  issued: Set<string>, input: Input<'expect'>, signal: AbortSignal,
) {
  const { saved, run, assessCase } = options

  function reply(ids: Map<string, string>, cases: Case[], leads: Lead[] = [], visited?: string) {
    const checks = new Set(ids.values())
    for (const id of checks) issued.add(id)
    const readings = saved.readings.filter(r => r.attempt.purpose !== 'look' && r.check && checks.has(r.check))
      .map(r => ({ ...observation(r), purpose: r.attempt.purpose, control: r.attempt.control }))
    for (const reading of readings) visit.reported.set(reading.id, entry.id)
    for (const { reading, other } of leads) {
      visit.reported.set(reading.id, entry.id)
      if (other) visit.reported.set(other.id, entry.id)
    }
    const intended = acceptedValues(saved).filter(a => checks.has(a.check)).map(({ check }) => ({ check, answer: 'intended' }))
    return { text: JSON.stringify({
      visit: visited, ids: Object.fromEntries(ids), cases: [...cases.map(item => summary(item, saved, entry)), ...intended], readings,
      leads: leads.map(({ afterStep, added, check, reading, other }) => ({
        afterStep, added, check: check.id, reading: observation(reading), other: other && observation(other),
      })),
    }) }
  }

  const parsed = recordingFor(run.asked.recipe).safeParse(input.recording)
  requireProof(parsed.success, parsed.success ? '' : explain(parsed.error))
  const recording = parsed.data
  checkSubject(entry, recording, visit)
  const before = input.seen ? undefined : playedBefore(saved, recording)
  if (before) {
    const { leads } = before.cases.length
      ? await assessCase({ expectation: entry, recording: before.recording, known: before.cases, signal }) : {}
    return reply(new Map(recording.checks.map((c, i) => [c.id, before.recording.checks[i]!.id])), before.cases, leads)
  }
  const ids = checkIds(saved, recording, issued)
  let seen: Assessment['seen']
  let visited: string | undefined
  try {
    seen = input.seen && observed(visit, recording, input.seen, input.recording.checks)
  } catch (error) {
    // The recording can be played all the same, and its author hears what the visit was missing.
    if (!(error instanceof Refusal)) throw error
    visited = 'Your visit does not fit, so only the recording was played. ' + error.message
  }
  const assessment = { expectation: entry, recording, seen, signal }
  saved.recordings.push(recording)
  await run.add({ kind: 'recording', recording })
  let results: Case[] = []
  let leads: Lead[] | undefined
  try {
    signal.throwIfAborted()
    const assessed = await assessCase(assessment)
    results = assessed.cases
    leads = assessed.leads
    const names = ids.keys().toArray()
    for (const [i, { id }] of assessed.visit?.checks.entries() ?? []) ids.set(names[i] + ' in the whole visit', id)
  } finally {
    for (const check of recording.checks) {
      if (!check.given && !results.some(c => c.check === check.id)) results.push(unfinished(assessment, check))
    }
    saved.cases.push(...results)
    for (const item of results) await run.add({ kind: 'case', case: item })
  }
  return reply(ids, results, leads, visited)
}
