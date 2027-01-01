import { compare, compareCheck, sameReadings, sameRefusals } from '@vostride/answers/compare'
import { bindings, needsTiming, readingKey, readingKeys, sameTab, when, type Check, type Read, type Source, type Step } from '@vostride/protocol/cases'
import type { coverageProof } from '@vostride/protocol/coverage'
import { knownFailure, SecondLook, type PlayedStep, type Reading, type SavedExpectation, type Trace } from '@vostride/protocol/facts'
import { listFor, originalsFor, readingsFor } from '@vostride/protocol/measurements'
import { valueDecision } from '@vostride/protocol/references'
import { challengeExample, type Job } from '@vostride/protocol/session'
import { missedTiming } from '@vostride/protocol/timing'
import { publicStep } from '../inputs.ts'
import { announcement, cited, type Page, type Sources } from '../sources.ts'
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

type Tab = Pick<Read, 'as' | 'tab'>

// Whether a step counts if only one tab has to go through what is recorded. What happens to the app itself always does.
function counts(step: Step | undefined, tab: Tab | undefined) {
  return !tab || !step || !('as' in step) || sameTab(step, tab)
}

// The old build can lack only what somebody else does first, or the same person in another tab. That can come about
// there in another way, as long as the tab of the deciding step goes through exactly what is recorded.
function decidingTab({ recording, attempts }: Challenge, check: Check): Tab | undefined {
  if (recording.steps.some(when)) return
  const deciding = recording.steps.find(s => 'deciding' in s && s.deciding)
  if (!deciding || !('as' in deciding)) return
  const played = attempts.find(a => a.purpose === 'first' || a.purpose === 'again')?.steps ?? []
  const lacking = attempts.filter(a => a.purpose === 'before').map(a => {
    if (check.or && a.steps.every(s => s.result.outcome === 'done') &&
      sameRefusals(recording, check, a.steps.map(refusal), played.map(refusal))) return
    return a.steps.find((s, i) => s.result.outcome !== 'done' || !!refusal(s) && !(played[i] && refusal(played[i])))?.step
  })
  if (lacking.length && lacking.every(step => step && !counts(step, deciding))) return deciding
}

// What the check wants, read before the action took it away. An earlier reply to the same request has a name of its own.
function savedValue({ recording }: Challenge, trace: Trace, check: Check, key: string, items: Measured[]) {
  const selector = recording.readings[key]!
  const matches = items.filter(({ selector: earlier, reading }) => {
    if (listFor(check, reading).state !== 'read') return false
    if (!('result' in selector && 'result' in earlier)) return sameSelector(selector, earlier)
    const { result } = selector
    const wanted = recording.steps.find(s => 'result' in s && s.result === result)
    const sent = trace.steps.find(s => s.number === reading.step)?.step
    return result !== earlier.result && wanted?.do === 'request' && wanted.method === 'GET' && sent?.do === 'request' &&
      sameAction(wanted, { ...sent, result }) && sameSelector(selector, { ...earlier, result })
  })
  // A pair can only be judged together. Values from the actions are expanded once those actions have been verified.
  if (!check.or) return matches.find(m => compare(check, m.reading).result === 'pass') ?? matches[0]
  return matches[0]
}

// A name that only the reader gave to a reply makes no other action of it.
export function repeated(step: Step, recorded: Step) {
  if (!('result' in step) || 'result' in recorded) return step
  const { result, ...rest } = step
  return rest
}

// Whether a step can change what a tab shows. A request can't, and a wait only if it opens a page.
function moves(step: Step | undefined, tab: Pick<Read, 'as' | 'tab'>) {
  if (!step || !('as' in step) || step.do === 'request' || !sameTab(step, tab)) return false
  return step.do !== 'wait' || !!step.reading && 'path' in step.reading && !!step.reading.path
}

function lastMove(steps: PlayedStep[], tab: Pick<Read, 'as' | 'tab'>, until: number) {
  return steps.findLast(({ number, step, result }) => number <= until && result.outcome === 'done' && moves(step, tab))?.number
}

// Looking around changes nothing for the recorded actions, as long as the tab they go on in stays as it is.
export function looksAround(step: Step, rest: Step[]) {
  if (step.do === 'request') return step.method === 'GET' || step.method === 'HEAD'
  if (step.do !== 'open' && step.do !== 'wait') return false
  const next = rest.find(s => moves(s, step))
  return !next || next.do === 'open' || !moves(step, step)
}

// The author can mark a step as deciding. That mark, unlike its actor, record and payload, is not an action.
function exercised(
  job: Challenge, trace: Trace, at: number, options: VisitOptions, items: Measured[], freely: boolean, prior: Measured[] = [], tab?: Tab,
): { played: PlayedStep[], params: ReturnType<typeof bindings> } | { problem: string } {
  const { recording } = job
  const steps = recording.steps.filter(s => counts(s, tab))
  const timed = steps.some(when)
  const example = timed && job.attempts.find(t => t.id === job.trials?.repeat)
  const repeat = example && challengeExample(recording, example)
  // The reader has seen private inputs only masked, so a refusal quotes every step like that.
  const known = (options.job.mode === 'challenge' ? options.job.recording.steps : recording.steps).filter(s => counts(s, tab))
  // A read can open a page and change the app. Only the recorded measurements
  // can account for those extra visits, even if the reader cites another one.
  const keys = recording.checks.flatMap(readingKeys)
  const extra = new Set(items.filter(m => 'path' in m.selector && m.selector.path &&
    keys.some(key => sameSelector(recording.readings[key]!, m.selector)))
    .map(m => m.at + 1))
  for (const item of prior) if ('result' in item.selector) {
    const { result } = item.selector
    if (!recording.steps.some(s => 'result' in s && s.result === result)) extra.add(item.reading.step!)
  }
  // An early effect can precede the last action. Check the complete sequence
  // and any actions through the last cited reading.
  const played: PlayedStep[] = []
  const params = bindings(recording, options.run.asked.recipe.startData)
  const problem = (why: string) =>
    ({ problem: 'Complete the recorded actions in order as the same people, without extra actions before the readings. ' + why })
  if (timed && !repeat) return problem('There is no timed attempt to repeat.')
  for (const step of trace.steps.filter(s => counts(s.step, tab))) {
    const next = steps[played.length]
    if (step.number > at && !next) break
    if (step.result.outcome !== 'done') {
      if (timed) return problem('A step did not finish.')
      continue
    }
    // Only proof of a saved value can add a page or a request before the recorded actions finish.
    if (extra.has(step.number) && (!next || prior.some(p => p.reading.step === step.number))) continue
    if (next && step.step && sameAction(params.step(next), params.step(repeated(step.step, next)))) {
      const number = played.length + 1
      if (repeat && when(next)) {
        if (played.at(-1)?.number !== step.number - 1) return problem('Keep timed actions together in one act call.')
        if (!when(steps[number]) && needsTiming(steps, number)) {
          const expected = repeat.steps[number - 1]?.timing
          if (!expected || step.missed || step.timing !== expected) {
            return problem('Step ' + number + ' needs the same observed timing' + (expected ? ' (“' + expected + '”)' : '') + '. Try a fresh visit.')
          }
        }
      }
      params.record(next, step.result)
      played.push(step)
    } else if (timed || !freely || !step.step || !looksAround(step.step, steps.slice(played.length))) {
      const wanted = next ? 'Step ' + (played.length + 1) + ' is ' + JSON.stringify(known[played.length]) + '. ' : ''
      return problem(wanted + 'This visit went on with ' + JSON.stringify(step.step && publicStep(step.step, step.result)) + '.')
    }
  }
  const missing = known[played.length]
  if (missing) return problem('This visit has no step ' + (played.length + 1) + ', ' + JSON.stringify(missing) + '.')
  if (trace.reason || timed && trace.stop) return problem('This visit ended early.')
  const refusals = played.map(refusal)
  const examples = repeat ? [repeat] : job.attempts.filter(a => a.purpose === 'first' || a.purpose === 'again')
  const recorded = examples.map(a => a.steps.filter(s => counts(s.step, tab)).map(refusal))
  const check = !tab ? recording.checks.find(c => c.id === job.check) : undefined
  if (recorded.length ? !recorded.some(r => sameRefusals(recording, check, r, refusals)) : refusals.some(Boolean)) {
    return problem('The app refused other steps than in the recorded attempts.')
  }
  return { played, params }
}

type Wanted = { check: Check, loss: boolean, freely: boolean, tab?: Tab }

function effectIn(job: Challenge, visit: Visits, options: VisitOptions, items: Measured[], trace: Trace, { check, loss, freely, tab: only }: Wanted) {
  const { recording } = job
  const selectors = Object.values(recording.readings)
  // The reader can cite more, also from after the effect.
  const recorded = items.filter(m => selectors.some(selector => sameSelector(selector, m.selector)))
  const observations = visit.measured.values().filter(m => m.reading.attempt.id === trace.id).toArray()
  const keys = readingKeys(check)
  const earlier = 'Nobody promised this, so show what was lost. Read ' + keys.map(k => '“' + k + '”').join(' and ') +
    ' before the action too, as recorded or from another reply to the same GET request, and cite both. ' +
    'If it cannot hold a saved value, the check is wrong.'
  const prior = new Map<string, Measured>()
  if (loss) for (const key of keys) {
    const item = savedValue(job, trace, check, key, items)
    requireProof(item, earlier)
    prior.set(key, item)
  }
  // A later setup reading must not rely on another action after the effect was measured.
  const result = exercised(job, trace, recorded.at(-1)?.at ?? 0, options, observations, freely, prior.values().toArray(), only)
  if ('problem' in result) throw new Refusal(result.problem)
  const { played, params } = result
  const filled = (c: Check, found: Map<string, Measured>) => new Map(readingKeys(c).map(key =>
    [key, { ...found.get(key)!.reading, expected: params.expected(c) }]))
  const original = (c: Check) => originalsFor(recording, c, options.saved.readings)
  const times = new Map(Object.entries(recording.readAfter ?? {}))
  const measured = new Map<string, Measured>()
  const required = new Set(recording.checks.filter(c => c.given || c.id === check.id).flatMap(readingKeys))
  const lastAction = played.at(-1)?.number ?? 0
  const opened = new Map<string, { by: string, step: number | undefined }>()
  for (const reading of new Set(recording.checks.flatMap(readingKeys))) {
    const selector = recording.readings[reading]!
    const opens = 'path' in selector && selector.path
    const proves = required.has(reading)
    if (!proves && !opens) continue
    const tab = JSON.stringify([selector.as, selector.tab ?? 'main'])
    const page = opened.get(tab)
    const step = times.get(reading)
    const done = recording.steps.slice(0, step).filter(s => counts(s, only)).length
    const from = step === undefined ? lastAction : played[done - 1]?.number ?? 0
    const until = step === undefined ? Infinity : played[done]?.number ?? Infinity
    const item = (proves ? items : observations).findLast(m => {
      if (!sameSelector(selector, m.selector)) return false
      if ('result' in selector) return !keys.includes(reading) || m.at >= lastAction
      if (m.at < from || m.at >= until) return false
      return opens || lastMove(trace.steps, selector, m.at) === (page ? page.step : lastMove(played, selector, from))
    })
    // Another check can open the page that this one reads, even if its
    // result is not part of the proof. A missing navigation breaks the chain.
    if (opens) opened.set(tab, { by: reading, step: item?.reading.step })
    if (!proves) continue
    requireProof(item, 'Read “' + reading + '” with its recorded selector at the recorded step, ' + (page && !opens
      ? 'after “' + page.by + '” has opened its page in that tab.' : 'before ' + selector.as + ' opens another page in that tab.'))
    measured.set(reading, item)
  }
  const readings = filled(check, measured)
  const update = played.find(p => p.step?.do === 'update')
  requireProof(!update || readings.values().every(r => (r.step ?? 0) >= update.number), 'Read an effect from after the update.')
  for (const given of recording.checks.filter(c => c.given)) {
    requireProof(compareCheck(given, filled(given, measured), original(given)).result === 'pass',
      'Show a passing reading for the setup “' + given.reading + '”.')
  }
  // Even an explanation needs the other person’s match to make an incomplete list usable.
  if (readings.values().some(r => r.state === 'not read')) {
    requireProof(compareCheck(check, readings, original(check)).result === 'pass', 'An inconclusive reading is not proof.')
  }
  if (loss) requireProof(compareCheck(check, filled(check, prior), original(check)).result === 'pass', earlier)
  let action = recording.steps.findLastIndex(s => !!when(s))
  while (action > 0 && when(recording.steps[action])) action--
  for (const [key, item] of prior) {
    // A reply says what was saved when it arrived, however late somebody reads it.
    const at = 'result' in item.selector ? item.reading.step! : item.at
    requireProof(at < (played[action]?.number ?? lastAction) && readings.get(key)!.id !== item.reading.id,
      'Show the saved value before the action and its loss afterwards.')
    requireProof(trace.steps.every(({ number, step }) => number <= at || counts(step, only) || step && looksAround(step, [])),
      'Nothing else may happen after the saved value was read.')
  }
  return { readings, played }
}

// The reader can cite several visits. One of them has to hold the whole proof.
function effectOf(job: Challenge, visit: Visits, options: VisitOptions, cited: Measured[], wanted: Wanted) {
  let problem = new Refusal('Show the setup and result together in one visit per build.')
  for (const [id, items] of Map.groupBy(cited, m => m.reading.attempt.id)) {
    try {
      return effectIn(job, visit, options, items, visit.traces.get(id)!, wanted)
    } catch (error) {
      if (!(error instanceof Refusal)) throw error
      problem = error
    }
  }
  throw problem
}

function validationReadings(visit: Visits, proof: Proof | undefined, old: boolean, { recording, check }: Challenge) {
  const ids = new Set(proof?.readings)
  for (const id of ids) {
    const { reading, selector } = ownReading(visit, id)
    requireProof(reading.state === 'read' || reading.state === 'not there' || recording.checks.some(c =>
      (c.given || c.id === check) && listFor(c, reading).state === 'read' &&
      readingKeys(c).some(key => sameSelector(recording.readings[key]!, selector))), 'An inconclusive reading is not proof.')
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
  const items = validationReadings(visit, proof, old, job)
  requireProof(word !== 'open' || expectation.basis === 'idea' && !expectation.loss,
    'A promised result or lost work cannot be left as an unpromised question.')
  requireProof(word !== 'real' || expectation.basis !== 'idea' || expectation.loss, 'Nobody promised this outcome. Report the open question.')
  requireProof(!proof?.decision || word === 'explained' && valueDecision(saved, proof.decision),
    'For an accepted bug answer explained and give its exact title from decisions. An accepted crash cannot explain a wrong value.')
  const sources = []
  let announced = !!proof?.decision
  for (const source of proof?.sources ?? []) {
    if (word === 'explained' && ['request', 'message', 'fix'].includes(source.from)) {
      sources.push(await fromSource(() => announcement(registry, expectation, source, known)))
      announced = true
    } else sources.push(await quote(registry, source, visit.pages))
  }
  if (announced && !items.length) {
    requireProof(visit.traces.values().some(t => t.build === 'after' && 'played' in exercised(job, t, t.steps.length, options,
      visit.measured.values().filter(m => m.reading.attempt.id === t.id).toArray(), true) &&
      (job.recording.steps.length || t.readings.length)), 'Try the action on the new build before citing an announcement or a decision.')
  } else if (word !== 'unsure' || old) {
    // A broken promise is reason enough. Only a loss that nobody ruled out has to show what was saved.
    const loss = word === 'real' && (expectation.basis === 'idea' || expectation.basis === 'loss')
    const original = originalsFor(job.recording, check, saved.readings)
    const byId = new Map(saved.readings.filter(r => shown.has(r.id)).map(r => [r.id, r]))
    const failures = saved.attempts.filter(t => (t.purpose === 'first' || t.purpose === 'again') &&
      (!job.trials || t.eligible && !missedTiming(job.recording.steps, t)))
      .map(t => readingsFor(job.recording, check, t, byId)).filter(found => compareCheck(check, found, original).result === 'fail')
    const effect = (build: Reading['build'], wanted?: Partial<Wanted>) =>
      effectOf(job, visit, options, items.filter(m => m.reading.build === build), { check, loss, freely: false, ...wanted })
    // The replays have failed without a look around, so it can't be what causes this failure.
    // Only on the old build or against the failure the proof rests on this visit alone.
    let after = effect('after', { freely: word !== 'explained' && !!failures.length })
    if (word === 'real' || word === 'open' || old) {
      const known = !failures.length || failures.some(r => sameReadings(check, r, after.readings, failures))
      // Without a look around it is this failure too, even if the app shows something new each time, such as the time.
      if (!known && !old) after = effect('after')
      requireProof(compareCheck(check, after.readings, original).result === 'fail', 'The reading must show the challenged failure.')
      // Either person's work can be lost. But two refusals and two successes are different failures of one check.
      const cited = failures.find(r => r.get(check.reading)?.attempt.id === job.trials?.repeat)
      const matches = (found: Map<string, Reading>) => compareCheck({ ...check, or: undefined }, found, original).result
      requireProof((known || !old) && (!cited || matches(cited) === matches(after.readings)),
        'The observed result differs from the failure under review.')
    }
    if (old) {
      const tab = decidingTab(job, check)
      try {
        const before = effect('before', tab && { loss: true, tab })
        const refusals = after.played.filter(s => counts(s.step, tab)).map(refusal)
        requireProof(sameRefusals(job.recording, tab ? undefined : check, before.played.map(refusal), refusals) &&
          compareCheck(check, before.readings).result === 'fail' && sameReadings(check, before.readings, after.readings, failures),
          'Show the same failure with equivalent setup on both builds.')
      } catch (cause) {
        if (!(cause instanceof Refusal)) throw cause
        throw new Refusal('This does not show the same failure on the old build. ' + (tab
          ? `It lacks only what somebody else, or ${tab.as} in another tab, does first. Bring that about there in another way, and let ${tab.as} ` +
            `do exactly what is recorded. Read ${readingKeys(check).map(k => '“' + k + '”').join(' and ')} ` +
            `right before and after the last step of ${tab.as}, and cite both. ` +
            'If that does not show it either, set old to false.'
          : cause.message + ' If the old build can’t do exactly the same, set old to false.'), { cause })
      }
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
      const key = recording && check && readingKey(recording, check, item.person, trial?.control)
      const page = readPage(attempt, item, key ? recording!.readings[key] : undefined)
      if (page) pages.set(item.id, page)
    }
  }
  const problem = proof.check(input, setup)
  if (problem) throw new Refusal(problem)
  const covered = new Set(input.covered?.map(c => c.expectation))
  for (const id of covered) {
    requireProof(saved.expectations.some(e => e.id === id), 'Use an expectation from this run.')
  }
  const gaps = []
  for (const source of input.gaps) {
    const verified = await fromSource(() => registry.verify(source, { observations: pages }))
    requireProof(verified.basis !== 'idea', 'Cite a promise or an observed ability. Code and ideas alone do not count.')
    gaps.push(verified.source)
  }
  const uncovered = new Set(job.attempts.flatMap(a => a.expectation ?? [])).difference(covered)
  const settled = new Set([...saved.exclusions ?? [], ...saved.gaps].map(item => item.expectation))
  // Once a missed case has been tried, somebody looks at everything again. What nobody can try brings nobody back.
  requireProof(!uncovered.size || gaps.some(gap => !cited(gap, saved.expectations, settled)),
    'Say in covered what was observed for each expectation. Missing: ' + [...uncovered].join(', '))
  return { ...input, gaps }
}
