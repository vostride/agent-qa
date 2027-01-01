import { bindings, groups, stepsIn, type Recording } from '@vostride/protocol/cases'
import { citedFailure, type Case, type SavedExpectation, type Trace } from '@vostride/protocol/facts'
import type { Job } from '@vostride/protocol/session'
import { omittedStep } from '@vostride/protocol/timing'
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
      const job = await complete<JobFor<'challenge'>>({
        mode: 'challenge', seconds, expectation: promise(expectation), recording: neutral(recording), check: item.check!,
        attempts: attempts as JobFor<'challenge'>['attempts'], order: failure?.order,
      })
      // Attach one picture per build after redacting the text, leaving the image bytes intact.
      for (const id of [failure?.id ?? item.restsOn[0], item.before?.[0]]) {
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
      // Repeating a case shows nothing more. One complete attempt stands for it.
      const replays = new Map(saved.attempts.filter(t => t.build === 'after' && t.eligible && fresh(t)).map(t => [t.check, t]))
      const attempts = [...replays.values(), ...visits.filter(t => !t.reason && !t.stop)].map(shown)
      return complete<JobFor<'coverage'>>({ mode: 'coverage', seconds, attempts })
    },
  }
}
