import { isDeepStrictEqual } from 'node:util'
import { compare, sameReading } from '@vostride/answers/compare'
import { bindings, type Check, type Source } from '@vostride/protocol/cases'
import type { coverageProof } from '@vostride/protocol/coverage'
import { knownFailure, SecondLook, type PlayedStep, type Reading, type SavedExpectation, type Trace } from '@vostride/protocol/facts'
import type { Job } from '@vostride/protocol/session'
import { announcement, type Page, type Sources } from '../sources.ts'
import { sameAction, sameSelector } from './cases.ts'
import { fromSource, lookPage, readPage, Refusal, refused, requireProof, type Facts, type Input, type Measured } from './evidence.ts'
import type { Visits, VisitOptions } from './visits.ts'

type Challenge = Extract<Job, { mode: 'challenge' }>
type Review = Extract<Job, { mode: 'coverage' }>
type Proof = NonNullable<Input<'validate'>['proof']>

function ownReading(visit: Visits, id: string) {
  const item = visit.measured.get(id)
  requireProof(item, 'Cite only IDs returned by read in your own visits.')
  return item
}

function refusal(step: PlayedStep) {
  return refused(step) ? step.result.status ?? step.result.after?.status ?? true : false
}

// The author can mark a step as deciding. That mark, unlike its actor, record and payload, is not an action.
function exercised(job: Challenge, trace: Trace, at: number, options: VisitOptions, items: Measured[], prior?: Measured) {
  const { recording } = job
  // A read can open a page and change the app. Only the recorded measurements
  // can account for those extra visits, even if the reader cites another one.
  const opened = new Set(items.filter(m => 'path' in m.selector && m.selector.path &&
    recording.checks.some(c => sameSelector(recording.readings[c.reading]!, m.selector)))
    .map(m => m.at + 1))
  // An early effect can precede the last action. Check the complete sequence
  // and any actions through the last cited reading.
  const played: PlayedStep[] = []
  for (const step of trace.steps) {
    if (step.number > at && played.length >= recording.steps.length) break
    if (step.result.outcome !== 'done') continue
    // Only proof of a saved value can add a page before the recorded actions finish.
    if (opened.has(step.number) && (played.length === recording.steps.length || step.number === prior?.reading.step)) continue
    played.push(step)
  }
  if (played.length !== recording.steps.length || trace.reason) return
  const params = bindings(recording, options.run.asked.recipe.startData)
  for (const [i, step] of recording.steps.entries()) {
    const actual = played[i]!
    if (!actual.step || !sameAction(params.step(step), params.step(actual.step))) return
    params.record(step, actual.result)
  }
  const refusals = played.map(refusal)
  const examples = job.attempts.filter(a => a.purpose === 'first' || a.purpose === 'again')
  if (examples.length ? !examples.some(a => isDeepStrictEqual(a.steps.map(refusal), refusals)) : refusals.some(Boolean)) return
  return played
}

function effectOf(job: Challenge, visit: Visits, options: VisitOptions, items: Measured[], check: Check, loss: boolean) {
  const first = items[0]?.reading
  requireProof(first && items.every(({ reading }) => reading.attempt.id === first.attempt.id),
    'Show the setup and result together in one visit per build.')
  const trace = visit.traces.get(first.attempt.id)!
  const { recording } = job
  const observations = visit.measured.values().filter(m => m.reading.attempt.id === trace.id).toArray()
  const prior = loss ? items.find(m => sameSelector(recording.readings[check.reading]!, m.selector) &&
    m.reading.state === 'read' && compare(check, m.reading).result === 'pass') : undefined
  requireProof(!loss || prior, 'Cite the saved value from before the action.')
  // A later setup reading must not rely on another action after the effect was measured.
  const played = exercised(job, trace, items.at(-1)!.at, options, observations, prior)
  requireProof(played, 'Complete the recorded actions in order as the same people, without extra actions before the readings.')
  const times = new Map(Object.entries(recording.readAfter ?? {}))
  const measured = new Map<string, Measured>()
  const required = new Set(recording.checks.filter(c => c.given || c.id === check.id).map(c => c.reading))
  const lastAction = played.at(-1)?.number ?? 0
  let page: number | undefined = lastAction
  for (const reading of new Set(recording.checks.map(c => c.reading))) {
    const selector = recording.readings[reading]!
    const opens = 'path' in selector && selector.path
    const cited = required.has(reading)
    if (!cited && !opens) continue
    const step = times.get(reading)
    const item = (cited ? items : observations).findLast(m => {
      if (!sameSelector(selector, m.selector)) return false
      if ('result' in selector) return reading !== check.reading || m.at >= lastAction
      const at = trace.steps.findLast(s => s.number <= m.at && s.result.outcome === 'done')?.number ?? 0
      return at === (step ? played[step - 1]?.number : page)
    })
    // Another check can open the page that this one reads, even if its
    // result is not part of the proof. A missing navigation breaks the chain.
    if (opens) page = item?.reading.step
    if (!cited) continue
    requireProof(item, 'Read “' + reading + '” with its recorded selector at the recorded step, in page order.')
    measured.set(reading, item)
  }
  const effect = measured.get(check.reading)!
  const update = played.find(p => p.step?.do === 'update')
  requireProof(!update || (effect.reading.step ?? 0) >= update.number, 'Read an effect from after the update.')
  for (const given of recording.checks.filter(c => c.given)) {
    const found = measured.get(given.reading)!
    requireProof(compare(given, found.reading).result === 'pass',
      'Show a passing reading for the setup “' + given.reading + '”.')
  }
  if (loss) {
    const step = played[recording.steps.findIndex(s => 'deciding' in s && s.deciding)] ?? played.at(-1)
    requireProof(step && prior && prior.at < step.number, 'Show the saved value before the action and its loss afterwards.')
  }
  return { reading: effect.reading, refusals: played.map(refusal) }
}

function validationReadings(visit: Visits, proof: Proof | undefined, old: boolean) {
  const ids = new Set(proof?.readings)
  for (const id of ids) {
    const { reading } = ownReading(visit, id)
    requireProof(reading.state === 'read' || reading.state === 'not there', 'An inconclusive reading is not proof.')
    requireProof(reading.build === 'after' || old && reading.build === 'before', 'Cite the new build unless reporting an old failure.')
  }
  // The order of the IDs in the reply cannot change when the observations were made.
  return visit.measured.values().filter(m => ids.has(m.reading.id)).toArray()
}

export async function validate(
  job: Challenge, options: VisitOptions, visit: Visits, registry: Sources, input: Input<'validate'>,
) {
  const { saved, run } = options
  const expectation = saved.expectations.find(e => e.id === job.expectation.id)
  const check = job.recording.checks.find(c => c.id === job.check && !c.given)
  requireProof(expectation && check, 'Challenge an effect of a saved promise.')
  const { word, old, proof } = input
  const shown = new Set(job.attempts.flatMap(a => [...a.readings, ...a.looks ?? []].map(item => item.id)))
  const known = saved.cases.some(c => c.check === check.id && knownFailure(c.previous)) ||
    run.earlier?.cases.some(c => c.check === check.id && c.answer === 'broken') ||
    saved.validations?.some(v => v.check === check.id && v.word === 'real') || false
  const items = validationReadings(visit, proof, old)
  requireProof(word !== 'open' || expectation.basis === 'idea' && !expectation.loss,
    'A promised result or lost work cannot be left as an unpromised question.')
  requireProof(word !== 'real' || expectation.basis !== 'idea' || expectation.loss, 'Nobody promised this outcome. Report the open question.')
  requireProof(!proof?.decision || word === 'explained' && saved.decisions.some(d => d.title === proof.decision),
    'For an accepted bug answer explained and give its exact title from decisions.')
  const sources = []
  let announced = !!proof?.decision
  for (const source of proof?.sources ?? []) {
    if (word === 'explained' && ['request', 'message', 'fix'].includes(source.from)) {
      sources.push(await fromSource(() => announcement(registry, expectation, source, known)))
      announced = true
    } else sources.push(await quote(registry, source, visit.pages))
  }
  if (announced && !items.length) {
    requireProof(visit.traces.values().some(t => t.build === 'after' && exercised(job, t, t.steps.length, options,
      visit.measured.values().filter(m => m.reading.attempt.id === t.id).toArray()) &&
      (job.recording.steps.length || t.readings.length)), 'Try the action on the new build before citing an announcement or a decision.')
  } else if (word !== 'unsure' || old) {
    const effect = (build: Reading['build']) => effectOf(job, visit, options, items.filter(m => m.reading.build === build),
      check, word === 'real' && !!expectation.loss)
    const after = effect('after')
    const before = old ? effect('before') : undefined
    const original = saved.readings.find(r => r.check === check.id && r.build === 'before' && r.state === 'read')
    if (word === 'real' || word === 'open' || old) {
      requireProof(compare(check, after.reading, original).result === 'fail', 'The reading must show the challenged failure.')
      const failures = saved.readings.filter(r => r.check === check.id && shown.has(r.id) &&
        (r.attempt.purpose === 'first' || r.attempt.purpose === 'again') && compare(check, r, original).result === 'fail')
      requireProof(!failures.length || failures.some(r => sameReading(check, r, after.reading)),
        'The observed result differs from the failure under review.')
    }
    if (before) {
      requireProof(isDeepStrictEqual(before.refusals, after.refusals) && compare(check, before.reading).result === 'fail' &&
        sameReading(check, before.reading, after.reading), 'Show the same failure with equivalent setup on both builds.')
    }
  }
  return SecondLook.parse({
    ...input, version: 1, expectation: expectation.id, check: check.id, build: 'after', shown: [...shown.union(visit.shown)],
    proof: proof && { ...proof, sources: proof.sources && sources },
  })
}

async function quote(registry: Sources, source: Source, observations: Map<string, Page>, as?: string) {
  return (await fromSource(() => registry.verify(source, { observations, as }))).source
}

export async function inabilityProof(visit: Visits, entry: SavedExpectation, registry: Sources, proof?: Proof) {
  if (!proof) return
  for (const id of proof.readings ?? []) {
    requireProof(visit.measured.has(id) || visit.reported.get(id) === entry.id,
      'Cite a reading from your visit or a case for this promise in this session.')
  }
  const sources = []
  for (const source of proof.sources ?? []) sources.push(await quote(registry, source, visit.pages, entry.as))
  return { ...proof, sources: proof.sources && sources }
}

export async function review(job: Review, saved: Facts, registry: Sources, input: Input<'review'>, proof: ReturnType<typeof coverageProof>) {
  const pages = new Map<string, Page>()
  const setup = new Set<string>()
  const trials = new Map(saved.attempts.map(t => [t.id, t]))
  const readings = new Map(saved.readings.map(r => [r.id, r]))
  for (const attempt of job.attempts) {
    const trial = trials.get(attempt.id)
    const incomplete = !trial || trial.stop || trial.reason || trial.purpose === 'control'
    for (const look of attempt.looks ?? []) {
      if (incomplete) setup.add(look.id)
      const page = lookPage(attempt, look)
      if (page) pages.set(look.id, page)
    }
    for (const item of attempt.readings) {
      const actual = readings.get(item.id)
      const recording = saved.recordings.find(r => r.checks.some(c => c.id === actual?.check))
      const check = recording?.checks.find(c => c.id === actual?.check)
      if (incomplete || !actual || check?.given) setup.add(item.id)
      if (actual?.kept?.some(name => !/\.(?:png|jpe?g|webp)$/i.test(name))) continue
      const page = readPage(attempt, item, check && recording?.readings[check.reading])
      if (page) pages.set(item.id, page)
    }
  }
  const problem = proof.check(input, setup)
  if (problem) throw new Refusal(problem)
  const covered = new Set(input.covered?.map(c => c.expectation))
  for (const id of covered) {
    requireProof(saved.expectations.some(e => e.id === id), 'Use an expectation from this run.')
  }
  const uncovered = new Set(job.attempts.flatMap(a => a.expectation ?? [])).difference(covered)
  requireProof(!uncovered.size, 'Say in covered what was observed for each expectation. Missing: ' + [...uncovered].join(', '))
  const gaps = []
  for (const source of input.gaps) {
    const verified = await fromSource(() => registry.verify(source, { observations: pages }))
    requireProof(verified.basis !== 'idea', 'Cite a promise or an observed ability. Code and ideas alone do not count.')
    gaps.push(verified.source)
  }
  return { ...input, gaps }
}
