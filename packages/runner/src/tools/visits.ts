import { join } from 'node:path'
import { groups, missingSignIn, ofExtension, onPage, type Read, type Step, when } from '@vostride/protocol/cases'
import type { Gap, PlayedStep, Trace } from '@vostride/protocol/facts'
import { Picture, type Job, type ToolCall, type ToolResult } from '@vostride/protocol/session'
import { downloadStarted } from '@vostride/protocol/worker'
import { openAttempt } from '../attempt.ts'
import { publicMiss } from '../inputs.ts'
import type { Page } from '../sources.ts'
import { regular } from '../store/files.ts'
import { quiet, sameAction } from './cases.ts'
import { lookPage, observation, readPage, Refusal, requireProof, type Facts, type Input, type Measured } from './evidence.ts'
import { looksAround, repeated } from './proof.ts'

type Attempt = Awaited<ReturnType<typeof openAttempt>>
type Inputs = Parameters<Attempt['group']>[0]
type Conditions = Extract<Job, { mode: 'challenge' }>['recording']
type Inspection = { after: number } & ({ look: Pick<Input<'look'>, 'as' | 'tab'> } | { read: Read })
export type VisitOptions = Pick<Parameters<typeof openAttempt>[0], 'run' | 'worker' | 'seed' | 'image' | 'signal'> & {
  job: Job
  saved: Facts
  // The conditions belong to a case that a second reader looks into. The last actions can include some that were never sent.
  assessVisit: (visit: {
    trace: Trace, last: Step[], conditions?: Conditions, originalRecords?: ReadonlySet<string>
    gap?: Gap, inspections: Inspection[], signal: AbortSignal
  }) => Promise<void>
}
type VisitCall = Extract<ToolCall, { name: 'begin' | 'act' | 'read' | 'look' | 'end' }>
export type Visits = ReturnType<typeof visits>

export async function picture(folder: string, id: string, names: string[] | undefined, signal?: AbortSignal) {
  const name = names?.find(n => /\.png$/i.test(n))
  requireProof(name, 'No picture was captured for this look.')
  await using file = await regular(join(folder, 'files', id, name))
  const data = (await file.readFile({ signal })).toBase64()
  const image = Picture.safeParse({ mimeType: 'image/png', data })
  requireProof(image.success, 'The captured picture could not be read.')
  return image.data
}

// Nobody knows what the last step did, although the app has not failed.
export const unsure = ({ reason, failures }: Trace) => reason === 'effect unknown' && !failures?.length

// What the app asked although the step did not say how to answer.
export function question({ step, result: { dialog } }: PlayedStep) {
  const answer = step && 'dialog' in step ? step.dialog : undefined
  return dialog?.answer === answer ? undefined : dialog
}

// What the visit did last, with everything that belongs to the same moment.
export const lastActions = ({ steps }: Trace) => steps.slice(steps.findLastIndex(s => !when(s.step)))

// Nothing can follow timed actions of which only some were sent.
function incomplete(trace: Trace) {
  const played = lastActions(trace)
  return played.length > 1 && played.some(s => s.result.outcome !== 'done')
}

function tabOpen(trace: Trace, { as, tab = 'main' }: { as: string, tab?: string }) {
  requireProof(trace.steps.some(({ result, step }) => result.outcome === 'done' &&
    step?.do === 'open' && step.as === as && (step.tab ?? 'main') === tab), 'Open tab “' + tab + '” as ' + as + ' first.')
}

// Keep the results already delivered by the worker, especially any completed writes.
function stopped(where: string, results: unknown, cause: unknown): never {
  if (!(cause instanceof Refusal)) throw cause
  throw new Refusal('Stopped at ' + where + '. ' + JSON.stringify(results) + '\n' + cause.message, { cause })
}

export function visits(options: VisitOptions, original?: Step[]) {
  const { job, run, saved, assessVisit } = options
  const setup = job.mode === 'challenge' ? job.recording : undefined
  const pages = new Map<string, Page>()
  const measured = new Map<string, Measured>()
  const inspections: Inspection[] = []
  const traces = new Map<string, Trace>()
  const shown = new Set<string>()
  const reported = new Map<string, string>()
  // What a pair sent in one visit lets the next one bring the right two requests together.
  const competing = new Map<string, Set<string>>()
  let current: Attempt | undefined
  let last: Step[] = []

  function person(as: string) {
    const remedy = missingSignIn(run.asked.recipe, as)
    if (remedy) throw new Refusal(remedy)
    requireProof(job.people.includes(as), 'Choose a person in this job. “' + as + '” is unavailable.')
  }

  async function close(signal: AbortSignal, interrupted = false) {
    if (!current) return
    const attempt = current
    current = undefined
    const { trace } = attempt
    await attempt.close()
    if (interrupted && !trace.reason) {
      trace.reason = 'not settled'
      trace.details = 'The session ended before closing the visit.'
    }
    // Whoever only goes to a page has changed nothing if the app asks something there or the page turns out to be a file.
    const looked = unsure(trace) && lastActions(trace).every(played => {
      const { step, result } = played
      return result.outcome !== 'unknown' || quiet.has(step!.do) &&
        (!!question(played) || step!.do === 'open' && result.observed === downloadStarted)
    })
    let gap: Gap | undefined
    if (trace.reason && !looked) {
      gap = {
        reason: trace.reason, details: trace.details ?? 'The visit ended early.',
        remedy: 'Repeat the visit on fresh data.', untried: [`the rest of a visit to the ${trace.build === 'before' ? 'old' : 'new'} build`],
      }
      saved.gaps.push(gap)
      await run.add({ kind: 'gap', gap })
    }
    await assessVisit({ trace, last, conditions: setup, originalRecords: attempt.originalRecords, gap, inspections: inspections.splice(0), signal })
  }

  async function look(visit: Attempt, { search, ...input }: Input<'look'>, signal: AbortSignal) {
    person(input.as)
    const { trace } = visit
    tabOpen(trace, input)
    const item = await visit.look(input, signal)
    requireProof(item, trace.details ?? 'The page was not read.')
    const { id, result, step } = item
    inspections.push({ after: trace.steps.length, look: { as: input.as, tab: input.tab } })
    const lines = search ? result.text.split('\n').filter(line => line.includes(search)).join('\n') : result.text
    const text = lines.length > 25_000 ? lines.slice(0, 24_900).toWellFormed() + '\n… Page shortened. Use search.' : lines
    const pictures = input.picture ? [await picture(run.folder, trace.id, result.kept, signal)] : undefined
    const page = lookPage(trace, item, text === result.text ? undefined : text)
    if (page) pages.set(id, page)
    shown.add(id)
    return { text: JSON.stringify({ observation: id, path: result.path, step, text, notLoaded: result.notLoaded }), pictures }
  }

  // A masked value is usable only at the original target, after the same actions and together with the same ones.
  // The reader may look around in between.
  function withInputs(steps: Step[], trace: Trace): Inputs {
    const inputs = steps.map(step => ({ step }))
    if (!setup || !original || !steps.some(s => s.do === 'type' || s.do === 'request')) return inputs
    // If a page was opened twice, either time can have been only a look.
    let reached = new Set([0])
    for (const { step: played, result } of trace.steps) {
      // Even a failed wait can have opened a different form in the same tab.
      if (!played || result.outcome !== 'done' && result.changed) return inputs
      if (result.outcome !== 'done') continue
      const next = new Set<number>()
      for (const index of reached) {
        const recorded = original[index]
        if (recorded && sameAction(repeated(played, recorded), recorded)) next.add(index + 1)
        if (looksAround(played, original.slice(index))) next.add(index)
      }
      reached = next
    }
    for (const index of reached) {
      const shown = setup.steps.slice(index, index + steps.length)
      if (when(setup.steps[index + steps.length]) ||
        !steps.every((step, i) => shown[i] && sameAction(repeated(step, shown[i]), shown[i]))) continue
      const restored = steps.map((step, i): Inputs[number] => {
        const saved = original[index + i]!
        if (sameAction(shown[i]!, saved)) return { step }
        if (step.do === 'type' && saved.do === 'type') return { step: { ...step, text: saved.text }, privateInput: 'withheld' }
        if (step.do === 'request' && saved.do === 'request') return { step: { ...step, body: saved.body }, privateInput: 'withheld' }
        return { step }
      })
      if (restored.some(input => input.privateInput)) return restored
    }
    return inputs
  }

  // The author is done once every promise holds, so only this reply can say that the run waits for a case here.
  function wantedCase(trace: Trace) {
    const open = lastActions(trace).filter(s => s.result.outcome === 'unknown' && !quiet.has(s.step!.do))
    if (job.mode !== 'discover' || !unsure(trace) || !open.length) return ''
    const which = last.length > 1 ? 'every page action of the timed group' : 'the last one'
    return '\nHand in a case that takes the same steps' + (last.length > 1 ? ' with the same timing' : '') +
      (open.some(question) ? `, ${which} with "dialog": "accept",` : '') + ' and checks what comes of it. Until then the result stays open.'
  }

  async function act(visit: Attempt, steps: Step[], signal: AbortSignal) {
    const { trace } = visit
    const results: object[] = []
    let updated = trace.steps.some(s => s.step?.do === 'update')
    for (const step of steps) {
      if ('as' in step) person(step.as)
      if (step.do === 'wait' && step.reading) person(step.reading.as)
      if (step.do === 'update') {
        requireProof(!updated && setup?.steps.some(s => s.do === 'update'),
          'Use update only once, in a recording that begins on the original build.')
        updated = true
      }
    }
    for (const group of groups(steps)) {
      signal.throwIfAborted()
      let number = trace.steps.length + 1
      try {
        const step = group[0]!
        const request = step.do === 'request' && (step.tab ?? 'main') === 'main'
        const wait = step.do === 'wait' && step.reading && ('result' in step.reading || step.reading.path)
        if (group.length > 1) {
          const problem = visit.checkGroup(group)
          if (problem) throw new Refusal(problem)
        } else if ('as' in step && step.do !== 'open' && !ofExtension(step) && !request && !wait) tabOpen(trace, step)
        const inputs = withInputs(group, trace)
        last = inputs.map(input => input.step)
        const played = await visit.group(inputs, signal, job.mode === 'challenge' ? job.order : undefined)
        requireProof(played, trace.details ?? 'The visit has stopped.')
        for (const { number, result: { kept, scan, ...result }, timing, missed } of played) {
          results.push({ number, ...result, timing, missed: missed && publicMiss(missed, run.asked.recipe.environment) })
        }
        const stop = played.find(s => s.result.outcome === 'unknown') ?? played.find(s => s.result.outcome !== 'done')
        if (!stop && !trace.reason) continue
        number = (stop ?? played.at(-1)!).number
        let page = ''
        if (!trace.reason && stop?.step && 'role' in stop.step) {
          const { as, tab } = stop.step
          page = (await look(visit, { as, tab }, signal)).text
        }
        if (!trace.reason && incomplete(trace)) page += '\nThe actions did not happen together, so end this visit and begin another.'
        throw new Refusal((trace.details ?? page) + wantedCase(trace))
      } catch (error) {
        stopped('step ' + number, results, error)
      }
    }
    return { text: JSON.stringify(results) }
  }

  async function read(visit: Attempt, readings: Record<string, Read>, signal: AbortSignal) {
    const { trace } = visit
    const results = new Map<string, ReturnType<typeof observation>>()
    for (const selector of Object.values(readings)) person(selector.as)
    for (const [name, selector] of Object.entries(readings)) {
      signal.throwIfAborted()
      try {
        const problem = visit.checkRead(selector)
        if (problem) throw new Refusal(problem)
        const at = trace.steps.length
        let input = selector
        if (onPage(selector)) {
          // A reading can be the first visit to a page. Keep that navigation for a later full replay.
          if (selector.path) {
            const { as, tab, path } = selector
            await act(visit, [{ do: 'open', as, tab, path }], signal)
            input = { ...selector, path: undefined }
          } else tabOpen(trace, selector)
        }
        const reading = await visit.read(input, signal)
        requireProof(reading, trace.details ?? 'The visit stopped while reading “' + name + '”.')
        saved.readings.push(reading)
        // A file reading can click a link and change the page before the next look.
        if (reading.scan) inspections.push({ after: trace.steps.length, read: input })
        measured.set(reading.id, { reading, selector, at })
        shown.add(reading.id)
        const page = readPage(trace, reading, selector)
        if (page) pages.set(reading.id, page)
        results.set(name, observation(reading))
        // An empty list on an incomplete page can still count beside another person's answer.
        if (trace.reason || reading.state === 'not read' && reading.notFound !== 'entries' || reading.state === 'more than one') {
          throw new Refusal(trace.details ?? 'Check the reading and try again.')
        }
      } catch (error) {
        stopped('“' + name + '”', Object.fromEntries(results), error)
      }
    }
    return { text: JSON.stringify(Object.fromEntries(results)) }
  }

  async function call({ name, input }: VisitCall, signal: AbortSignal): Promise<ToolResult> {
    if (name === 'begin') {
      requireProof(!current, 'End the current visit first.')
      last = []
      const { image, seed, worker } = options
      current = await openAttempt({ run, image, seed, worker, signal, build: input.build, purpose: 'look', setup, competing })
      const { trace } = current
      traces.set(trace.id, trace)
      saved.attempts.push(trace)
      if (trace.reason) {
        await close(signal)
        throw new Refusal(trace.details ?? 'The visit could not start.')
      }
      return { text: trace.id }
    }
    requireProof(current, 'Begin a visit first.')
    if (name === 'end') {
      requireProof(input.attempt === current.trace.id, 'End only the visit that is open.')
      await close(signal)
      return { text: 'Closed ' + input.attempt + '.' }
    }
    requireProof(!current.trace.reason && !incomplete(current.trace), 'The visit stopped. End it before starting again.')
    if (name === 'act') return act(current, input.steps, signal)
    if (name === 'look') return look(current, input, signal)
    return read(current, input.readings, signal)
  }

  return { pages, measured, traces, shown, reported, person, call, close }
}
