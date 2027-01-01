import { compareCheck } from '@vostride/answers/compare'
import { bindings, groups, needsTiming, stepsIn, when, type Recording } from '@vostride/protocol/cases'
import { citedFailure, type Case, type SavedExpectation, type Trace } from '@vostride/protocol/facts'
import { originalsFor, readingsFor } from '@vostride/protocol/measurements'
import { challengeExample, type Job } from '@vostride/protocol/session'
import { missedTiming, omittedStep, releaseOrder } from '@vostride/protocol/timing'
import { publicMiss, publicRecording, publicStep } from '../inputs.ts'
import { redact, redactJson } from '../plain.ts'
import type { Sources } from '../sources.ts'
import type { startRun } from '../store.ts'
import type { Facts } from '../tools/evidence.ts'
import { picture } from '../tools/visits.ts'

type JobFor<Mode extends Job['mode']> = Extract<Job, { mode: Mode }>
type Options = { run: Awaited<ReturnType<typeof startRun>>, registry: Sources, saved: Facts }
export type Doubt = { expectation: SavedExpectation, recording: Recording, item: Case }
export type Visit = Trace & Pick<Recording, 'values'>

// A page can be as long as a book, and the readings hold what was compared.
const longest = 6000

const plays = ({ checks }: Recording, { check }: Trace) => checks.some(c => c.id === check)
const fresh = ({ purpose }: Trace) => purpose === 'first' || purpose === 'again'

function promise({ writtenBy, basis, loss, ...expectation }: SavedExpectation) {
  return expectation
}

// Compare the check, not who saw which of two permissible replies.
function oldTiming(recording: Recording, item: Case, traces: Trace[], saved: Facts) {
  const before = traces.filter(t => t.purpose === 'before')
  if (before.some(t => t.steps.some(s => s.result.outcome === 'not sent' && s.result.absentUnder))) return 'missing control'
  const check = recording.checks.find(c => c.id === item.check)!
  const readings = new Map(saved.readings.map(r => [r.id, r]))
  const original = originalsFor(recording, check, readings.values())
  const results = { forward: new Set<string>(), reverse: new Set<string>() }
  for (const trace of before) {
    const order = releaseOrder(trace)
    if (!order || !trace.readings.some(id => item.before?.includes(id)) || missedTiming(recording.steps, trace)) continue
    results[order].add(compareCheck(check, readingsFor(recording, check, trace, readings), original).result)
  }
  const { forward, reverse } = results
  if (forward.size === 1 && reverse.size === 1 && (forward.has('pass') && reverse.has('fail') ||
    forward.has('fail') && reverse.has('pass'))) return 'depends on order'
}

function timedTrials(recording: Recording, item: Case, traces: Trace[], saved: Facts, repeat: Trace): JobFor<'challenge'>['trials'] {
  const first = new Set<string>()
  const failures = new Set(item.restsOn.slice(0, item.failed))
  for (const trace of traces) {
    if (!fresh(trace) || !trace.readings.some(id => failures.has(id))) continue
    for (const { number, timing } of trace.steps) {
      if (timing !== 'forward' && timing !== 'reverse' || !needsTiming(recording.steps, number)) continue
      const step = recording.steps[number - (timing === 'forward' ? 2 : 1)]!
      if ('as' in step) first.add(step.as)
    }
  }
  return {
    repeat: repeat.id, failed: item.failed!, tried: item.tried!, first: [...first],
    before: first.size ? oldTiming(recording, item, traces, saved) : undefined,
  }
}

export function sessionJobs({ run, registry, saved }: Options) {
  const { recipe } = run.asked
  const people = [...Object.keys(recipe.people), 'visitor']
  const encoded = new WeakSet<object>()
  let words: ReturnType<typeof registry.initial> | undefined

  // The first reader's interpretation and private inputs stay with the runner.
  function neutral({ values, ...original }: Recording) {
    // Mask private references too, before shown() expands the public ones.
    const { ifBroken, madeWith, ...recording } = publicRecording(original, saved.attempts, recipe.environment)
    return { ...recording, values }
  }

  // Show the values that public placeholders had in this attempt.
  function shown(trace: Visit): JobFor<'coverage'>['attempts'][number] {
    const { id, build, expectation } = trace
    const recording = saved.recordings.find(r => plays(r, trace))
    const template = recording && neutral(recording)
    const replay = template && groups(stepsIn(template, trace.control), omittedStep(template.steps, trace.control)).toArray().flat()
    const actions = trace.steps.map(({ step }, i) => step ?? replay![i]!)
    const params = bindings({ values: recording?.values ?? trace.values, steps: actions }, recipe.startData)
    const steps = trace.steps.map(({ number, result, timing, missed }, i) => {
      const { kept, scan, ...seen } = result
      let step = actions[i]!
      if (result.outcome === 'done') {
        step = params.step(step)
        params.record(step, result)
      }
      return { number, step: publicStep(step, result), result: seen, timing, missed: missed && publicMiss(missed, recipe.environment) }
    })
    const readings = saved.readings.filter(r => trace.readings.includes(r.id))
      .map(({ kept, scan, attempt, build, expectation, check, expected, ...reading }) => {
        if (reading.state === 'read') encoded.add(reading)
        return reading
      })
    const looks = trace.looks?.map(({ result: { kept, scan, text, ...page }, ...look }) => ({
      ...look, result: { ...page, text: text.length > longest ? text.slice(0, longest).toWellFormed() + '\n…' : text },
    }))
    return { id, build, expectation, steps, readings, looks }
  }

  function hide(this: object, key: string, value: unknown) {
    if (typeof value !== 'string') return value
    // The value of a reading is already encoded. An ordinary request body can have the same field names.
    return key === 'value' && encoded.has(this) ? redactJson(value, recipe.environment) : redact(value, recipe.environment)
  }

  async function complete<J extends Job>(part: Omit<J, 'people' | 'request' | 'messages' | 'readme' | 'diff' | 'decisions'>): Promise<J> {
    const origin = part.mode === 'replacement' ? undefined : await (words ??= registry.initial())
    const decisions = origin && saved.decisions.length ? saved.decisions : undefined
    return JSON.parse(JSON.stringify({ people, ...origin, decisions, ...part }, hide))
  }

  return {
    discover: (part: Pick<JobFor<'discover'>, 'seconds' | 'brief' | 'remaining'>) =>
      complete<JobFor<'discover'>>({ mode: 'discover', ...part }),

    async challenge({ expectation, recording, item }: Doubt, seconds: number) {
      const cited = new Set(item.restsOn).union(new Set(item.before))
      const traces = saved.attempts.filter(t => t.readings.some(id => cited.has(id)) ||
        t.purpose !== 'look' && t.purpose !== 'control' && plays(recording, t))
      const attempts = traces.map(trace => ({ ...shown(trace), purpose: trace.purpose, control: trace.control }))
      const failure = citedFailure(saved, item)
      // When only the visit failed, the five passing replays have no failure to repeat.
      const repeat = recording.steps.some(when) && (failure?.trace ??
        traces.find(t => t.purpose === 'look' && t.readings.includes(item.restsOn[0]!)))
      const order = repeat ? releaseOrder(challengeExample(recording, repeat)) : undefined
      const job = await complete<JobFor<'challenge'>>({
        mode: 'challenge', seconds, expectation: promise(expectation), recording: neutral(recording), check: item.check!,
        attempts: attempts as JobFor<'challenge'>['attempts'], order,
        trials: repeat ? timedTrials(recording, item, traces, saved, repeat) : undefined,
      })
      // Attach one picture per build after redacting the text, leaving the image bytes intact.
      const before = order && item.before?.find(id => traces.some(t => t.purpose === 'before' && t.readings.includes(id) && releaseOrder(t) === order))
      for (const id of [failure?.id ?? item.restsOn[0], before ?? item.before?.[0]]) {
        const reading = saved.readings.find(r => r.id === id)
        if (!reading) continue
        const stepPicture = id === failure?.id && failure?.trace.steps.flatMap(s => s.result.kept ?? [])
          .find(name => /\.png$/i.test(name) && item.picture === 'files/' + reading.attempt.id + '/' + name)
        const kept = stepPicture ? [stepPicture] : reading.kept?.some(name => name.endsWith('.png')) ? reading.kept :
          reading.check && saved.readings.find(r => r.attempt.id === reading.attempt.id && r.check === reading.check &&
            r.kept?.some(name => name.endsWith('.png')))?.kept
        if (!kept) continue
        const attempt = job.attempts.find(a => a.id === reading.attempt.id)!
        attempt.pictures = [await picture(run.folder, attempt.id, kept)]
      }
      return job
    },

    replacement: (expectation: SavedExpectation, original: Recording, replacement: Recording, seconds: number) =>
      complete<JobFor<'replacement'>>({
        mode: 'replacement', seconds, expectation: promise(expectation), original: neutral(original), replacement: neutral(replacement),
      }),

    coverage(visits: Visit[], seconds: number) {
      // One complete replay per release order. A missed pair can still have both readings.
      const replays = new Map<string, Trace>()
      for (const trace of saved.attempts) {
        if (trace.build !== 'after' || !trace.eligible || !fresh(trace)) continue
        const recording = saved.recordings.find(r => plays(r, trace))
        if (recording && missedTiming(recording.steps, trace)) continue
        replays.set(JSON.stringify([trace.check, releaseOrder(trace)]), trace)
      }
      const attempts = [...replays.values(), ...visits.filter(t => !t.reason && !t.stop)].map(shown)
      return complete<JobFor<'coverage'>>({ mode: 'coverage', seconds, attempts })
    },
  }
}
