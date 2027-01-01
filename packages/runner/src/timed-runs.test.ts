import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assess } from '@vostride/answers/attempts'
import { controlFor } from '@vostride/answers/attempts/controls'
import { trials } from '@vostride/answers/attempts/trials'
import { Recipe } from '@vostride/protocol/base'
import { Recording } from '@vostride/protocol/cases'
import { citedFailure, Event, Next, parseRun, Run, type Case, type Order, type Trace } from '@vostride/protocol/facts'
import { Job } from '@vostride/protocol/session'
import { untimed } from '@vostride/protocol/timing'
import { expect, test, vi } from 'vitest'
import { openAttempt } from './attempt.ts'
import { sequence } from './attempt/sequence.ts'
import { followUps } from './follow-ups.ts'
import { previousChecks } from './repairs/history.ts'
import { render } from './report.ts'
import { findImage } from './rooms/docker.ts'
import { sessionJobs } from './search/jobs.ts'
import type { Sources } from './sources.ts'
import { loadRun, startRun } from './store.ts'
import { startWorker } from './worker.ts'

const when = 'at the same moment'
const expectation = 'printer'
const check = 'notice'
const title = 'The print queue accepts two jobs'
const words = 'One duplicate is refused.'
const request = { as: 'Vera', do: 'request', method: 'POST', path: '/print', result: 'first', body: { token: 'sample-input' } } as const
const click = { as: 'Vera', do: 'click', role: 'button', name: 'Print' } as const
const recording = Recording.parse({
  version: 1, expectation, ifBroken: title,
  steps: [
    { as: 'Vera', do: 'open', path: '/' }, { as: 'Jan', do: 'open', path: '/', when },
    request, { ...request, as: 'Jan', result: 'second', when, deciding: true },
  ],
  readings: { a: { as: 'Vera', result: 'first', field: 'status' }, b: { as: 'Jan', result: 'second', field: 'status' } },
  checks: [{ id: check, reading: 'a', or: 'b', equals: '409', kind: 'number' }],
})
const message = { version: 1, id: expectation, says: words, sources: [{ from: 'message', words }] } as const
const input = {
  version: 1, before: 'old', after: 'new', message: words,
  recipe: { image: 'node:24', start: ['node', 'print.mjs'], ready: 'Ready', people: { Vera: '/vera', Jan: '/jan' } },
  cases: [{ expectation: message, recording }],
}
const missed = { details: 'No request from Jan.', remedy: 'Use an action that sends a request.' }
const done = { outcome: 'done' } as const
const orders: Order[] = ['forward', 'reverse', 'forward', 'reverse', 'forward']

function saved(): Run {
  const run: Run = {
    version: 1, id: '1', input: 'asked.json', title, message: words, decisions: [],
    image: 'sha256:' + 'a'.repeat(64), rules: 1, answer: 'broken', elapsedMs: 1000, listFinished: true, lastLook: true,
    builds: { before: { folder: 'builds/before', hash: 'b'.repeat(64) }, after: { folder: 'builds/after', hash: 'c'.repeat(64) } },
    expectations: [{ ...message, sources: [...message.sources], writtenBy: 'hand', basis: 'current' }],
    recordings: [structuredClone(recording)], attempts: [], readings: [], cases: [], files: [], warnings: [],
    questions: [], oldBugs: [], gaps: [], omissions: [],
  }
  for (const [i, timing] of orders.entries()) for (const build of ['before', 'after'] as const) {
    const id = build + i
    const purpose = build === 'before' ? 'before' : i === 0 ? 'first' : 'again'
    const trace: Trace = {
      id, purpose, build, expectation, check, eligible: true, readings: [],
      steps: [{ number: 1, result: done }, { number: 2, result: done, timing },
        { number: 3, result: done }, { number: 4, result: done, timing }],
    }
    run.attempts.push(trace)
    for (const [index, person] of ['Vera', 'Jan'].entries()) {
      const key = id + '-' + person
      const refused = timing === 'forward' ? person === 'Jan' : person === 'Vera' && build === 'before'
      trace.readings.push(key)
      run.readings.push({
        id: key, person, attempt: { id, purpose }, build, expectation, check, place: '/print', record: '',
        field: ['status'], state: 'read', value: refused ? '409' : '200', step: 3 + index,
      })
    }
  }
  run.cases = [{
    expectation, check, answer: 'broken', title, old: false, failed: 2, tried: 5, failing: run.builds.after,
    restsOn: ['after3-Vera', 'after1-Vera'], before: orders.map((_, i) => 'before' + i + '-Vera'),
  }]
  return run
}

const current = (run: Run, n = 3) => run.attempts.find(t => t.id === 'after' + n)!
const roundTrip = (run: Run) => parseRun(JSON.stringify(run))

test('the first cited failure gives the order and both earlier answers, even after an incomplete retry', () => {
  const run = saved()
  run.attempts = run.attempts.toReversed()
  run.readings = run.readings.toReversed()
  const item = run.cases[0]!
  expect(roundTrip(run)).toEqual(run)
  expect(citedFailure(run, item)).toEqual({ id: 'after3-Vera', trace: current(run), order: 'reverse' })
  expect(previousChecks(run).checks.get(expectation)?.get(check)).toMatchObject({ order: 'reverse', actual: [200, 200] })
  const pending: Case = { ...item, answer: 'could not check', reason: 'stopped', details: 'Stopped.', failing: undefined,
    restsOn: ['after3-Vera', 'after0-Vera'], failed: 1, tried: 2 }
  expect(citedFailure(run, pending)?.order).toBe('reverse')
  expect(citedFailure(run, { ...pending, failed: 0 })).toBeUndefined()
  const next = [{ purpose: 'again', build: 'after', order: 'reverse' },
    { purpose: 'before', build: 'before', order: 'forward' },
    { purpose: 'control', control: 'on the failing build', build: 'failing', failing: run.builds.after.hash, order: 'reverse' }]
  expect(Next.parse(next)).toEqual(next)
  expect(Next.safeParse([{ ask: 'second look', order: 'reverse' }]).success).toBe(false)
  expect(Next.safeParse([{ ...next[0], order: 'late' }]).success).toBe(false)
})

test('the earlier release order belongs to that failure on that build', () => {
  const original = saved()
  const run = saved()
  run.earlier = 'runs/1'
  run.id = '2'
  const item = run.cases[0]!
  item.previous = previousChecks(original).checks.get(expectation)!.get(check)!
  expect(parseRun(JSON.stringify(run), original)).toEqual(run)
  item.previous.order = 'forward'
  expect(() => parseRun(JSON.stringify(run), original)).toThrow('order')

  original.answer = 'could not check'
  original.cases = [{ expectation, check, answer: 'could not check', reason: 'stopped', details: 'Stopped.',
    restsOn: ['after3-Vera'], failed: 1, tried: 1 }]
  expect(roundTrip(original)).toEqual(original)
  item.previous = previousChecks(original).checks.get(expectation)!.get(check)!
  expect(item.previous.order).toBe('reverse')
  expect(parseRun(JSON.stringify(run), original)).toEqual(run)
})

test('two checks on one build keep the picture and release order of their own first cited failure', () => {
  const run = saved()
  const script = run.recordings[0]!
  script.readings.label = { as: 'Vera', result: 'first', field: 'body' }
  script.checks.push({ id: 'label', reading: 'label', equals: 'Queued' })
  for (const trace of run.attempts) {
    const { id, purpose, build } = trace
    const wrong = build === 'after' && trace.steps[3]!.timing === 'forward'
    trace.readings.push(id + '-label')
    run.readings.push({ id: id + '-label', attempt: { id, purpose }, person: 'Vera', step: 3, build, expectation, check: 'label',
      place: '/print', record: '', field: ['body'], state: 'read', value: JSON.stringify(wrong ? 'Missing' : 'Queued') })
    if (id === 'after3' || id === 'after4') {
      trace.steps[3]!.result = { ...done, kept: ['page.png'] }
      run.files.push({ path: 'files/' + id + '/page.png', hash: 'a'.repeat(64) })
    }
  }
  run.cases = assess({ recording: script, expectation: run.expectations[0]! }, run).cases
  expect(run.cases.map(c => [c.answer, c.restsOn[0], c.picture, c.failed])).toEqual([
    ['broken', 'after3-Vera', 'files/after3/page.png', 2], ['broken', 'after4-label', 'files/after4/page.png', 3],
  ])
  const restored = roundTrip(run)
  const history = previousChecks(restored).checks.get(expectation)!
  expect(history.get(check)).toMatchObject({ actual: [200, 200], order: 'reverse' })
  expect(history.get('label')).toMatchObject({ actual: 'Missing', order: 'forward' })
  const report = render(restored)
  for (const item of restored.cases) expect(report).toContain(item.picture!)
})

test.each([true, false])('a crash counts ambiguous readings but still needs both searches to finish, with timing: %s', timed => {
  const run = saved()
  const script = run.recordings[0]!
  if (!timed) script.steps = script.steps.map(untimed)
  for (const trace of run.attempts) {
    if (!timed) for (const step of trace.steps) delete step.timing
    if (trace.build === 'before') continue
    const readings = run.readings.filter(r => r.attempt.id === trace.id)
    run.readings = run.readings.filter(r => !readings.includes(r))
    if (Number(trace.id.at(-1)) % 2) {
      for (const { id, attempt, build, person, place, record, field, step } of readings) {
        run.readings.push({ id, attempt, build, expectation, check, person, place, record, field, step, state: 'more than one' })
      }
    } else {
      Object.assign(trace, { readings: [], eligible: false, reason: 'effect unknown', details: 'HTTP 500' })
      trace.failures = [{ id: trace.id + '-crash', kind: 'response', status: 500, place: '/print', step: 4, details: 'HTTP 500' }]
    }
  }
  const subject = { recording: script, expectation: run.expectations[0]! }
  run.cases = assess(subject, run).cases
  expect(run.cases).toMatchObject([{ answer: 'broken', failed: 3, tried: 5 }])
  expect(roundTrip(run)).toEqual(run)

  const retry = current(run)
  const index = run.readings.findIndex(r => r.id === retry.readings[1])
  run.readings[index] = { ...run.readings[index]!, state: 'not read', reason: 'The page did not load completely.' }
  expect(() => roundTrip(run)).toThrow('number of trials')
  retry.readings.pop()
  run.readings.splice(index, 1)
  expect(() => roundTrip(run)).toThrow('number of trials')
  run.cases = assess(subject, run).cases
  expect(run.cases).toMatchObject([{ answer: 'broken', failed: 3, tried: 4 }])
  expect(roundTrip(run)).toEqual(run)
})

test('an interrupted comparison still cites the primary reading and orders only pairs left by the control', () => {
  const run = saved()
  run.recordings[0]!.steps[1] = { as: 'Jan', do: 'open', path: '/' }
  for (const trace of run.attempts) delete trace.steps[1]!.timing
  const item: Case = { expectation, check, answer: 'could not check', reason: 'stopped', details: 'Stopped.',
    failed: 1, tried: 2, restsOn: ['after3-Vera'], next: [{ purpose: 'again', build: 'after', order: 'forward' }] }
  run.answer = 'could not check'
  run.cases = [item]
  expect(roundTrip(run)).toEqual(run)
  item.restsOn[0] = 'after3-Jan'
  expect(() => roundTrip(run)).toThrow('first reading')
  item.restsOn[0] = 'after3-Vera'
  item.next = [{ purpose: 'control', build: 'after', control: 'without the deciding step', order: 'reverse' }]
  expect(() => roundTrip(run)).toThrow('Only two people')
})

test.each<[string, (run: Run) => void]>([
  ['the wrong person', r => { r.cases[0]!.restsOn[0] = 'after3-Jan' }],
  ['another attempt', r => { r.readings.find(v => v.id === 'after3-Vera')!.attempt.id = 'after1' }],
  ['a reading at the wrong action', r => { r.readings.find(v => v.id === 'after3-Vera')!.step = 4 }],
  ['timing before the end', r => { current(r).steps[2]!.timing = 'reverse' }],
  ['timing without a marker', r => { r.recordings[0]!.steps[3] = { ...request, as: 'Jan', result: 'second' } }],
  ['a different release order in the same trial', r => { current(r).steps[3]!.timing = 'forward' }],
  ['the wrong type of timing', r => { current(r).steps[3]!.timing = 'late' }],
  ['two answers about timing', r => { current(r).steps[3]!.missed = missed }],
  ['an absent answer about timing', r => { delete current(r).steps[3]!.timing }],
  ['a missed release counted as a failure', r => { current(r).steps[3] = { number: 4, result: done, missed } }],
  ['an uncited miss counted as a pass', r => { current(r, 0).steps[3] = { number: 4, result: done, missed } }],
  ['a missing companion in the count', r => {
    current(r, 0).readings.pop()
    r.readings = r.readings.filter(v => v.id !== 'after0-Jan')
  }],
  ['an unsupported failure count', r => { r.cases[0]!.failed = 1 }],
  ['a single failure claimed as a bug', r => { r.cases[0]!.failed = 1; r.cases[0]!.restsOn.pop() }],
  ['an unsupported number of trials', r => { r.cases[0]!.tried = 6 }],
  ['a picture from the other failure', r => {
    const path = 'files/after1/page.png'
    r.files.push({ path, hash: 'a'.repeat(64) })
    r.readings.find(v => v.id === 'after1-Jan')!.kept = ['page.png']
    r.cases[0]!.picture = path
  }],
])('a saved run rejects %s', (_, change) => {
  const run = saved()
  change(run)
  expect(() => roundTrip(run)).toThrow()
})

test('five completed passes need both orders and exclude a control and a miss', () => {
  const run = saved()
  run.answer = 'works'
  for (const r of run.readings) if (r.state === 'read' && r.build === 'after' && r.person === 'Vera' &&
    r.attempt.id.match(/[13]$/)) r.value = '409'
  run.cases = [{ expectation, check, answer: 'works', restsOn: orders.map((_, i) => 'after' + i + '-Vera'), failed: 0, tried: 5 }]
  expect(roundTrip(run)).toEqual(run)
  const item = run.cases[0]!
  item.restsOn.pop()
  item.tried = 4
  expect(() => roundTrip(run)).toThrow('five')
  item.restsOn.push('after4-Vera')
  item.tried = 5
  for (const trace of run.attempts) for (const step of trace.steps) if (step.timing) step.timing = 'forward'
  expect(() => roundTrip(run)).toThrow('orders')
})

test('a stopped pair keeps either reply, but cannot report a timing, a completed trial or a later action', () => {
  const run = saved()
  const trace = current(run)
  run.answer = 'could not check'
  run.cases = []
  trace.eligible = false
  trace.steps[2]!.result = { outcome: 'not sent', because: 'Missing control' }
  delete trace.steps[3]!.timing
  trace.readings = []
  run.readings = run.readings.filter(r => r.attempt.id !== trace.id)
  expect(roundTrip(run)).toEqual(run)
  expect(trials(recording, run).fresh.find(t => t.trace.id === trace.id)?.problem?.details).toBe('Missing control')
  trace.eligible = true
  expect(() => roundTrip(run)).toThrow('unfinished')
  trace.eligible = false
  trace.steps[3]!.timing = 'reverse'
  expect(() => roundTrip(run)).toThrow('completed group')
  delete trace.steps[3]!.timing
  run.recordings[0]!.steps.push({ as: 'Jan', do: 'reload' })
  trace.steps.push({ number: 5, result: done })
  expect(() => roundTrip(run)).toThrow('stopped here')
})

test('a missed pair of opens is harmless only when another timed group follows', () => {
  const run = saved()
  const trace = current(run)
  trace.steps[1] = { number: 2, result: done, missed }
  expect(roundTrip(run)).toEqual(run)
  const problem = () => trials(recording, run).fresh.find(t => t.trace.id === trace.id)?.problem
  expect(problem()).toBeUndefined()
  trace.steps[3] = { number: 4, result: done, missed }
  expect(problem()).toEqual({ ...missed, reason: 'no way to try it' })
  delete trace.steps[3]!.missed
  expect(problem()?.reason).toBe('does not fit')
  const onlyOpens = { ...recording, steps: recording.steps.slice(0, 2) }
  trace.steps = trace.steps.slice(0, 2)
  expect(trials(onlyOpens, run).fresh.find(t => t.trace.id === trace.id)?.problem).toEqual({ ...missed, reason: 'no way to try it' })
})

test.each([3, 4])('omitting step %i keeps the other result and its original number, even when the opens missed', number => {
  const run = saved()
  const script = run.recordings[0]!
  if (number === 3) {
    script.steps[2] = { ...request, deciding: true }
    script.steps[3] = { ...request, as: 'Jan', result: 'second', when }
  }
  const control = 'without the deciding step'
  const rule = script.checks[0]!
  expect(controlFor(script, [], rule)).toMatchObject({ next: [{ purpose: 'control', control }] })
  const plan = sequence(Recipe.parse(input.recipe), script, control)
  const remaining = number === 3 ? { ...request, as: 'Jan', result: 'second' } : request
  expect([...plan.actions()]).toEqual([script.steps.slice(0, 2), [remaining]])
  const kept = plan.number(2)
  expect(kept).toBe(7 - number)
  const attempt = { id: 'alone', purpose: 'control', control } as const
  const trace: Trace = { ...attempt, build: 'after', expectation, check, eligible: true, readings: ['receipt'],
    steps: [{ number: 1, result: done }, { number: 2, result: done, missed }, { number: kept, result: done }] }
  run.attempts.push(trace)
  run.readings.push({ id: 'receipt', person: remaining.as, attempt, build: 'after', expectation, check,
    place: '/print', record: '', field: ['status'], state: 'read', value: '200', step: kept })
  expect(roundTrip(run)).toEqual(run)
  const { controls } = trials(script, run)
  expect(controlFor(script, controls, rule)).toEqual({ control, readings: ['receipt'] })
  trace.steps[2]!.timing = 'reverse'
  expect(() => roundTrip(run)).toThrow('completed group')
})

test('the replacement determines which actions can have timing and its miss does not disqualify the control', () => {
  const run = saved()
  const script = run.recordings[0]!
  const step = { ...request, as: 'Jan', path: '/cancel', result: 'second' }
  script.control = { number: 4, step }
  const control = 'with another step'
  const plan = sequence(Recipe.parse(input.recipe), script, control)
  expect([...plan.actions()]).toEqual([script.steps.slice(0, 2), [request], [step]])
  const trace: Trace = { ...structuredClone(current(run)), purpose: 'control', control, id: 'cancel', readings: [] }
  trace.steps[1] = { number: 2, result: done, missed }
  run.attempts.push(trace)
  expect(() => roundTrip(run)).toThrow('completed group')
  delete trace.steps[3]!.timing
  expect(roundTrip(run)).toEqual(run)
  expect(trials(script, run).controls[0]!.problem).toBeUndefined()
})

test('a control with another person shows that the check can fail, even if it missed its timing', () => {
  const run = saved()
  const script = run.recordings[0]!
  script.steps[3] = { ...request, as: 'Jan', result: 'second', when }
  script.control = { as: { Jan: 'Ana' } }
  const control = 'as another person'
  const trace: Trace = { ...structuredClone(current(run)), purpose: 'control', control, id: 'ana', readings: [] }
  trace.steps[3] = { number: 4, result: done, missed }
  run.attempts.push(trace)
  for (const [step, person] of [[3, 'Vera'], [4, 'Ana']] as const) {
    trace.readings.push('ana-' + person)
    run.readings.push({ id: 'ana-' + person, person, step, attempt: { id: 'ana', purpose: 'control', control }, build: 'after', expectation, check,
      place: '/print', record: '', field: ['status'], state: 'read', value: '200' })
  }
  const passes = orders.map((_, i) => 'after' + i + '-Vera')
  for (const r of run.readings) if (r.state === 'read' && (r.id === passes[1] || r.id === passes[3])) r.value = '409'
  expect(controlFor(script, trials(script, run).controls, script.checks[0]!)).toEqual({ control, readings: ['ana-Vera'] })
  run.answer = 'works'
  run.cases = [{ expectation, check, answer: 'works', control, restsOn: [...passes, 'ana-Vera'], failed: 0, tried: 5 }]
  expect(roundTrip(run)).toEqual(run)
})

test('a group uses earlier bindings, validates every input first and keeps its own results separate', () => {
  const plan = sequence(Recipe.parse(input.recipe), undefined, undefined)
  const make = { as: 'Vera', do: 'click', role: 'button', name: 'Queue', makes: { name: 'job', key: 'ID', where: {} } } as const
  plan.record(make, { ...done, made: { job: 'red' } }, 1)
  const next = { ...request, result: 'second', as: 'Jan', when, body: { id: '{job}' } } as const
  expect(() => plan.group([request, { ...next, as: 'Zoe' }])).toThrow('Zoe')
  expect(() => plan.group([request, { ...next, path: '/{unknown}' }])).toThrow('{unknown}')
  expect(() => plan.group([request, { ...next, tab: 'other' }])).toThrow('other')
  const { kind, actions } = plan.group([request, next])
  expect(kind).toBe('two people')
  expect(actions[1]).toMatchObject({ body: { id: 'red' } })
  expect(actions[1]).not.toHaveProperty('when')
  expect(() => plan.read(recording.readings.a!)).toThrow('No matching result')
  for (const [i, action] of actions.entries()) plan.record(action, done, i + 2)
  expect(plan.read(recording.readings.a!).step).toBe(2)
  expect(plan.read(recording.readings.b!).step).toBe(3)
  expect(() => plan.group([request, next])).toThrow('Duplicate result')
})

test.each(['one request', 'two requests', 'late', 'cancelled', 'waited'] as const)('a visit can only save %s for the corresponding gesture', timing => {
  const run = saved()
  const double = timing === 'one request' || timing === 'two requests'
  const trace: Trace = { id: 'visit', purpose: 'look', build: 'after', readings: [], steps: [
    { number: 1, step: recording.steps[0], result: done }, { number: 2, step: click, result: done },
    { number: 3, step: { ...click, when: double ? when : 'before the answer' }, result: done, timing },
  ] }
  run.attempts.push(trace)
  expect(roundTrip(run)).toEqual(run)
  trace.steps[2]!.step = { ...click, when: double ? 'before the answer' : when }
  expect(() => roundTrip(run)).toThrow('does not match')
})

test('a timed form leaves all three repeats available to a later ordinary case', async () => {
  const tried = new Set<string>()
  const trace: Trace = { id: 'print', purpose: 'first', build: 'after', expectation, readings: [], steps: [
    { number: 1, result: done }, { number: 2, result: done },
    { number: 3, result: { ...done, form: { path: '/print', button: 'Print', outcome: 'accepted' } }, timing: 'late' },
  ] }
  const script = Recording.parse({ ...recording, readings: { status: { as: 'Vera', role: 'status' } },
    checks: [{ id: check, reading: 'status', equals: 'Queued' }],
    steps: [recording.steps[0], { as: 'Vera', do: 'press', key: 'Tab' }, { ...click, when: 'before the answer' }] })
  const play = vi.fn(async () => ({ trace, readings: [] }))
  const run = () => followUps({ recording: script, trace, tried, play, compare: () => 'pass', signal: new AbortController().signal })
  await run()
  expect(play).not.toHaveBeenCalled()
  expect(tried.size).toBe(0)
  script.steps[2] = click
  delete trace.steps[2]!.timing
  await run()
  expect(play).toHaveBeenCalledTimes(3)
})

test('a visit can refer back to the first reply of a group but cannot look or read between the steps', () => {
  const run = saved()
  const attempt = { id: 'visit', purpose: 'look' } as const
  const trace: Trace = { ...attempt, build: 'after', readings: ['reply'], steps: [
    { number: 1, step: request, result: done }, { number: 2, step: recording.steps[3], result: done, timing: 'forward' },
  ] }
  run.attempts.push(trace)
  run.readings.push({ id: 'reply', attempt, build: 'after', step: 1, person: 'Vera', place: '/print',
    field: ['status'], record: '', state: 'read', value: '200' })
  expect(roundTrip(run)).toEqual(run)
  trace.looks = [{ id: 'page', as: 'Vera', step: 1, result: { path: '/', text: 'Jobs', notLoaded: [] } }]
  expect(() => roundTrip(run)).toThrow('look cannot split')
  delete trace.looks
  trace.steps[0]!.step = { ...request, result: undefined }
  expect(() => roundTrip(run)).toThrow('reading cannot split')
})

async function printer(path: string) {
  const before = join(path, input.before)
  const after = join(path, input.after)
  await Promise.all([mkdir(before), mkdir(after)])
  await writeFile(join(after, 'print.mjs'), `
    import { createServer } from 'node:http'
    createServer((_, response) => response.end('Jobs')).listen(8080, '127.0.0.1', () => console.log('Ready'))
  `)
  const { signal } = new AbortController()
  const run = await startRun(path, JSON.stringify(input), { before, after }, signal)
  return { before, after, run, signal }
}

test('a bad group sends neither action, stops queued writes and cannot reach the worker one step at a time', async () => {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'printer-'))
  const { run, signal } = await printer(folder.path)
  const image = await findImage(input.recipe.image, signal, () => {})
  await using worker = startWorker(signal)
  const calls = vi.spyOn(worker, 'call')
  const options = { run, image, worker, signal, seed: undefined, purpose: 'look', build: 'after' } as const
  await using attempt = await openAttempt(options)
  const marked = { ...click, as: 'Jan', when, tab: 'other' } as const
  const first = attempt.group([{ step: recording.steps[0]! }])
  const bad = attempt.group([{ step: request }, { step: marked }])
  const last = attempt.step(request)
  expect(await first).toMatchObject([{ number: 1, result: { outcome: 'done' } }])
  expect(await bad).toBeUndefined()
  expect(await last).toBeUndefined()
  expect(attempt.trace).toMatchObject({ reason: 'does not fit', details: expect.stringContaining('other') })
  await using separate = await openAttempt(options)
  expect(await separate.step(marked)).toBeUndefined()
  expect(separate.trace).toMatchObject({ reason: 'does not fit', details: expect.stringContaining('preceding'), steps: [] })
  expect(calls.mock.calls.filter(([call]) => call.method === 'step')).toHaveLength(1)
})

test('a journal and a private replay preserve both orders without exposing request inputs', async () => {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'printer-'))
  const { before, after, run: store } = await printer(folder.path)
  const run = saved()
  run.builds = store.builds
  run.cases[0]!.failing = store.builds.after
  current(run).steps[1] = { number: 2, result: done, missed: { details: 'Cookie: sample-cookie', remedy: 'Authorization: sample-header' } }
  const folderName = await store.attemptFolder('after3')
  await writeFile(join(folderName, 'job.png'), Uint8Array.fromBase64('iVBORw0KGgoAAAA='))
  run.cases[0]!.picture = (await store.keep('after3', 'job.png')).path
  current(run).steps[3]!.result = { ...done, kept: ['job.png'] }
  await store.add({ kind: 'recording', recording })
  for (const trace of run.attempts) {
    const { id, purpose, build } = trace
    await store.add({ kind: 'attempt', attempt: { id, purpose }, build })
    for (const step of trace.steps) await store.add({ kind: 'step', attempt: id, step })
  }
  for (const reading of run.readings) await store.add({ kind: 'reading', reading })
  await store.add({ kind: 'case', case: run.cases[0]! })
  const published = await store.finish(run)
  expect(await loadRun(store.folder)).toEqual(published)
  const path = join(store.folder, 'events.jsonl')
  const text = await readFile(path, 'utf8')
  const events = text.trim().split('\n').map(line => Event.parse(JSON.parse(line)))
  expect(text + JSON.stringify(published)).not.toMatch(/sample-(input|cookie|header)/)
  expect(published.recordings[0]!.steps[3]).toMatchObject({ when, body: { token: '[private]' } })
  expect(published.recordings[0]!.checks[0]!.or).toBe('b')
  const repair = await startRun(folder.path, JSON.stringify({ ...input, cases: [], earlier: '../runs/1' }),
    { before, after, earlier: store.folder }, new AbortController().signal)
  expect(repair.earlier!.recordings).toEqual([recording])

  const registry = { initial: async () => ({ messages: [{ from: 'message', words }], diff: '', readme: [] }) } as unknown as Sources
  const jobs = sessionJobs({ run: store, registry, saved: run })
  const challenge = Job.parse(await jobs.challenge({ expectation: run.expectations[0]!, recording, item: run.cases[0]! }, 60))
  if (challenge.mode !== 'challenge') throw new Error('Expected a challenge')
  expect(challenge.order).toBe('reverse')
  const attempts = challenge.attempts.filter(a => a.id === 'after3')
  expect(() => Job.parse({ ...challenge, attempts, order: 'forward' })).toThrow('observed')
  expect(challenge.attempts.filter(a => a.pictures).map(a => a.id)).toEqual(['after3'])
  expect(challenge.attempts.find(a => a.id === 'after3')!.steps[1]!.missed).toEqual({
    details: 'Cookie: [redacted]', remedy: 'Authorization: [redacted]',
  })
  expect(JSON.stringify(challenge)).not.toMatch(/sample-(input|cookie|header)/)
  const result = join(store.folder, 'run.json')
  const changed = structuredClone(published)
  changed.cases[0]!.restsOn[1] = 'after0-Vera'
  await writeFile(result, JSON.stringify(changed))
  await expect(loadRun(store.folder)).rejects.toThrow('different timed attempts')
  await writeFile(result, JSON.stringify(published))
  const partner = events.find(e => e.kind === 'step' && e.attempt === 'after3' && e.step.number === 3)
  if (partner?.kind !== 'step') throw new Error('Expected its partner')
  partner.attempt = 'after1'
  await writeFile(path, events.map(e => JSON.stringify(e)).join('\n') + '\n')
  await expect(loadRun(store.folder)).rejects.toThrow('Unexpected timing')
  partner.attempt = 'after3'
  const edit = events.find(e => e.kind === 'step' && e.attempt === 'after3' && e.step.number === 4)
  if (edit?.kind !== 'step') throw new Error('Expected a step')
  edit.step.timing = 'forward'
  await writeFile(path, events.map(e => JSON.stringify(e)).join('\n') + '\n')
  await expect(loadRun(store.folder)).rejects.toThrow('Unexpected timing')
})
