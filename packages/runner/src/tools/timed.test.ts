import { afterEach, expect, test, vi } from 'vitest'
import { decide } from '@vostride/answers/verdict'
import { Recording, when, type Step } from '@vostride/protocol/cases'
import type { Case, PlayedStep, Reading, SavedExpectation, Trace } from '@vostride/protocol/facts'
import { Job, ToolCall } from '@vostride/protocol/session'
import { fakeClaude } from '../../../../tests/claude/fake.ts'
import { caseAssessor } from '../search/cases.ts'
import { sessionJobs } from '../search/jobs.ts'
import { startSession } from '../session.ts'
import type { Sources } from '../sources.ts'
import type { Facts } from './evidence.ts'
import { validate } from './proof.ts'
import { visits, type VisitOptions } from './visits.ts'

const together = 'at the same moment'
const done = { outcome: 'done' } as const
const builds = {
  before: { folder: 'builds/before', hash: 'a'.repeat(64) },
  after: { folder: 'builds/after', hash: 'b'.repeat(64) },
} as const
const signal = new AbortController().signal
afterEach(() => vi.unstubAllEnvs())
const missed = { details: 'The page was cached.', remedy: 'Try a fresh visit.' }
const words = 'Only one member can claim the coupon. The other sees Taken.'
const expectation: SavedExpectation = {
  version: 1, id: 'coupon', says: words, basis: 'current', writtenBy: 'session', sources: [{ from: 'request', words }],
}
const open = { do: 'open', as: 'Kay', path: '/coupon' } as const
const claim = { do: 'click', as: 'Kay', role: 'button', name: 'Claim' } as const
const coupon = Recording.parse({
  version: 1, expectation: 'coupon', ifBroken: 'Both claims go through',
  steps: [open, { ...open, as: 'Nils', when: together }, claim, { ...claim, as: 'Nils', when: together, deciding: true }],
  readings: {
    ready: { as: 'Kay', role: 'status' }, left: { as: 'Kay', role: 'alert', all: true }, right: { as: 'Nils', role: 'alert', all: true },
  },
  readAfter: { ready: 2 },
  checks: [{ id: 'active', given: true, reading: 'ready', equals: 'Ready' }, { id: 'taken', reading: 'left', or: 'right', says: 'Taken' }],
})

type Timing = PlayedStep['timing']
function played(steps: Step[], timing: Timing): PlayedStep[] {
  return steps.map((step, i) => {
    const action = { step, number: i + 1, result: done }
    if (i === steps.length - 1) return { ...action, timing }
    if (when(step) === 'before the answer' && !when(steps[i + 1])) return { ...action, timing: 'late' }
    if (when(step) && step.do === 'open') return { ...action, missed }
    return action
  })
}

async function challenge(recording = coupon, timing: Timing = 'reverse', entry = expectation) {
  const run = { asked: { recipe: { people: { Kay: '/k', Nils: '/n' }, environment: {}, startData: {} } } } as unknown as VisitOptions['run']
  const registry = { initial: async () => ({ request: words, messages: [{ from: 'message', words: 'Cache coupons.' }], readme: [], diff: '' }) } as unknown as Sources
  const saved: Facts = { recordings: [recording], expectations: [entry], attempts: [], cases: [], readings: [], decisions: [], gaps: [] }
  const check = recording.checks.at(-1)!
  const jobs = sessionJobs({ run, saved, registry })
  function trial(order: Timing, fails: boolean, old = false) {
    const purpose = old ? 'before' : saved.attempts.length ? 'again' : 'first'
    const id = crypto.randomUUID()
    const build = old ? 'before' : 'after'
    const trace: Trace = {
      id, build, purpose, eligible: true, expectation: entry.id, check: check.id, readings: [],
      steps: played(recording.steps, order).map(({ step, ...s }) => s),
    }
    saved.attempts.push(trace)
    for (const rule of recording.checks.toReversed()) for (const key of [rule.reading, rule.or].filter(k => k !== undefined)) {
      const selector = recording.readings[key]!
      const value = rule.given ? 'Ready' : fails ? [] : key === check.reading ? ['Taken'] : []
      const step = 'result' in selector ? recording.steps.findIndex(s => 'result' in s && s.result === selector.result) + 1
        : recording.readAfter?.[key] ?? trace.steps.length
      const reading: Reading = {
        id: crypto.randomUUID(), attempt: { id, purpose }, build, check: rule.id, expectation: entry.id, person: selector.as, place: '/coupon',
        record: '', field: [key], state: 'read', value: JSON.stringify(value), step,
      }
      saved.readings.push(reading)
      trace.readings.push(reading.id)
    }
    return trace
  }
  const other = timing === 'reverse' ? 'forward' : timing === 'two requests' ? 'one request' : timing === 'one request' ? 'two requests' : 'waited'
  const orders = [other, timing, other, timing, other] as const
  const after = orders.map(order => trial(order, order === timing))
  const repeat = after[3]!
  const before = orders.map(order => trial(order, false, true))
  const item: Case = {
    expectation: entry.id, check: check.id, answer: 'broken', title: recording.ifBroken, old: false, failed: 2, tried: 5,
    restsOn: [repeat.readings[0]!, after[1]!.readings[0]!], before: before.map(t => t.readings[0]!),
    failing: builds.after,
  }
  const question = async (itemToCheck: Case = item) => {
    const job = Job.parse(await jobs.challenge({ expectation: entry, recording, item: itemToCheck }, 180))
    if (job.mode !== 'challenge') throw new Error('Expected a challenge')
    return job
  }
  const job = await question()
  const options = { job, run, saved } as VisitOptions
  const visit = visits(options)
  function observe(build: 'after' | 'before' = 'after', order = timing) {
    const id = crypto.randomUUID()
    const steps = played(recording.steps, order)
    const trace: Trace = { id, build, purpose: 'look', steps, readings: [] }
    visit.traces.set(id, trace)
    function read(key: string, value: unknown = [], at = steps.length) {
      const selector = recording.readings[key]!
      const reading: Reading = {
        id: crypto.randomUUID(), attempt: { id, purpose: 'look' }, person: selector.as, build, step: at, place: '/coupon',
        record: '', field: [key], state: 'read', value: JSON.stringify(value),
      }
      trace.readings.push(reading.id)
      visit.measured.set(reading.id, { reading, at, selector })
      visit.shown.add(reading.id)
      return reading.id
    }
    return { trace, steps, read, ids: trace.readings }
  }
  function submit(input: Extract<ToolCall, { name: 'validate' }>['input'], subject = job) {
    const call = ToolCall.parse({ id: 'submit', name: 'validate', input })
    if (call.name !== 'validate') throw new Error('Expected validation')
    return validate({ ...subject, recording }, options, visit, registry, call.input)
  }
  const prove = (readings: string[], old = false) =>
    submit({ word: 'real', old, because: 'Both members got the coupon.', proof: { readings } })
  return { saved, job, question, jobs, trial, repeat, before, after, item, observe, prove, submit, visit }
}

test('the cited failure supplies the release to repeat even when the first try went the other way', async () => {
  const { job, repeat, observe, prove } = await challenge()
  expect(job.order).toBe('reverse')
  expect(job.trials).toEqual({ repeat: repeat.id, failed: 2, tried: 5, first: ['Nils'] })
  expect(() => Job.parse({ ...job, order: 'forward' })).toThrow('observed')
  const right = observe()
  const setup = right.read('ready', 'Ready', 2)
  const left = right.read('left')
  const other = observe()
  other.read('ready', 'Ready', 2)
  const partner = other.read('right')
  await expect(prove([setup, left, partner])).rejects.toThrow()
  await expect(prove([job.attempts[0]!.readings[0]!.id, left, partner])).rejects.toThrow('own visits')
  const early = right.read('right', [], 3)
  await expect(prove([setup, left, early])).rejects.toThrow()
  const rightId = right.read('right')
  await expect(prove([left, rightId])).rejects.toThrow('ready')
  await expect(prove([left, rightId, right.read('ready', 'Ready')])).rejects.toThrow('ready')
  await expect(prove([left, setup, rightId])).resolves.toMatchObject({ word: 'real', old: false })
})

test.each([
  'opposite order', 'missed release', 'ordinary steps', 'one person', 'a different tab', 'an extra write', 'an extra open', 'failed action',
])('rejects a matching value after %s', async change => {
  const { observe, prove } = await challenge()
  const { steps, read, ids } = observe()
  read('ready', 'Ready', 2)
  const last = steps[3]!
  if (change === 'opposite order') last.timing = 'forward'
  if (change === 'missed release') {
    delete last.timing
    last.missed = missed
  }
  if (change === 'ordinary steps') {
    last.step = { ...claim, as: 'Nils' }
    delete last.timing
  }
  if (change === 'one person') steps.splice(2, 1)
  if (change === 'a different tab') steps[2]!.step = { ...claim, tab: 'next' }
  if (change === 'an extra write') steps.push({ number: 5, step: { as: 'Kay', do: 'request', method: 'POST', path: '/reset' }, result: done })
  if (change === 'an extra open') steps.push({ number: 5, step: { ...open, tab: 'other' }, result: done })
  if (change === 'failed action') steps.push({ number: 5, step: claim, result: { outcome: 'not sent', because: 'Missing' } })
  read('left')
  read('right')
  await expect(prove(ids)).rejects.toThrow()
})

test.each([
  ['two requests', 'one request'], ['one request', 'two requests'], ['late', 'waited'], ['late', 'cancelled'], ['waited', 'late'],
] as const)('a %s outcome cannot be proved with %s', async (timing, wrong) => {
  const double = timing === 'two requests' || timing === 'one request'
  const steps = [open, claim, double ? { ...claim, when: together } : { ...claim, name: 'Next', when: 'before the answer' }]
  const { observe, prove } = await challenge(Recording.parse({
    ...coupon, steps, readAfter: undefined, readings: { left: coupon.readings.left }, checks: [{ id: 'claimed', reading: 'left', says: 'Taken' }],
  }), timing)
  await expect(prove([observe('after', wrong).read('left')])).rejects.toThrow()
  await expect(prove([observe().read('left')])).resolves.toMatchObject({ word: 'real' })
})

test('the final pair cannot hide a missed answer earlier in the same recording', async () => {
  const { observe, prove } = await challenge(Recording.parse({
    ...coupon, readAfter: undefined, checks: [coupon.checks[1]],
    steps: [open, { ...claim, name: 'Preview' }, { ...claim, name: 'Next', when: 'before the answer' },
      { ...claim, name: 'Use', when: 'before the answer' }, ...coupon.steps],
  }))
  const { steps, read, ids } = observe()
  read('left')
  read('right')
  steps[3]!.timing = 'cancelled'
  await expect(prove(ids)).rejects.toThrow('late')
  steps[3]!.timing = 'late'
  await expect(prove(ids)).resolves.toMatchObject({ word: 'real' })
})

test('the old build must reproduce the same release too', async () => {
  const { observe, prove } = await challenge()
  function attempt(build: 'before' | 'after', order: Timing) {
    const { read, ids } = observe(build, order)
    read('ready', 'Ready', 2)
    read('left')
    read('right')
    return ids
  }
  const after = attempt('after', 'reverse')
  await expect(prove([...after, ...attempt('before', 'forward')], true)).rejects.toThrow('old build')
  await expect(prove([...after, ...attempt('before', 'reverse')], true)).resolves.toMatchObject({ word: 'real', old: true })
})

test('when five complete replays pass, repeat the actions that ran through the failed observation', async () => {
  const { question, saved, after, visit, observe, submit } = await challenge()
  for (const t of after) Object.assign(saved.readings.find(r => r.id === t.readings[0])!, { value: '["Taken"]' })
  const seen = observe()
  seen.steps.unshift({ number: 1, step: claim, result: { outcome: 'not sent', because: 'Open the page first.' } })
  seen.steps.forEach((s, i) => s.number = i + 1)
  seen.read('ready', 'Ready', 3)
  const left = seen.read('left')
  seen.read('right')
  seen.steps.push({ number: 6, step: open, result: done })
  saved.attempts.push(seen.trace)
  saved.readings.push(...visit.measured.values().map(m => m.reading))
  visit.traces.clear()
  visit.measured.clear()
  visit.shown.clear()
  const job = await question({
    expectation: 'coupon', check: 'taken', answer: 'could not check', reason: 'not settled', details: 'Only the visit failed.',
    failed: 0, tried: 5, restsOn: [left, ...after.map(t => t.readings[0]!)],
  })
  expect(job).toMatchObject({ order: 'reverse', trials: { repeat: seen.trace.id, failed: 0, tried: 5, first: [] } })
  const fresh = observe()
  const readings = [fresh.read('ready', 'Ready', 2), fresh.read('left', ['Taken']), fresh.read('right')]
  await expect(submit({
    word: 'explained', old: false, proof: { readings }, because: 'The alert names the person who already claimed it.',
  }, job)).resolves.toMatchObject({ word: 'explained' })
})

test('a missing button does not let the deciding person act alone on the old build', async () => {
  const { job, observe, prove } = await challenge(Recording.parse({
    ...coupon, readAfter: undefined, checks: [{ id: 'notice', reading: 'left', says: 'Taken' }],
    steps: [...coupon.steps.slice(0, 2), { ...claim, deciding: true }, { ...claim, as: 'Nils', when: together }],
  }))
  for (const t of job.attempts.filter(a => a.purpose === 'before')) {
    t.steps[3]!.result = { outcome: 'not sent', absentUnder: 'Coupon', because: 'No Claim button.' }
    delete t.steps[3]!.timing
  }
  const before = observe('before')
  before.steps.pop()
  before.read('left', ['Taken'], 2)
  before.read('left')
  await expect(prove([observe().read('left'), ...before.ids], true)).rejects.toThrow('old build')
})

test('a decision explains only after a timed visit and an unpromised outcome stays a question', async () => {
  const { saved, submit, observe } = await challenge()
  const title = 'Duplicate coupon'
  saved.decisions.push({ title, words: 'Members can share the same coupon.' })
  const explain = () => submit({ word: 'explained', old: false, because: 'Sharing is allowed.', proof: { decision: title } })
  observe('after', 'forward')
  await expect(explain()).rejects.toThrow('Try the action')
  observe()
  await expect(explain()).resolves.toMatchObject({ word: 'explained' })
  const idea = await challenge(coupon, 'reverse', { ...expectation, basis: 'idea', sources: [] })
  const { read } = idea.observe()
  const readings = [read('ready', 'Ready', 2), read('left'), read('right')]
  await expect(idea.prove(readings)).rejects.toThrow('Nobody promised')
  await expect(idea.submit({
    word: 'open', old: false, because: 'Both claims succeeded.', proof: { readings }, question: 'Can two members share a coupon?',
  })).resolves.toMatchObject({ word: 'open' })
})

test('a complete replay in each order survives compression for the final reader, even after a miss', async () => {
  const { jobs, trial } = await challenge()
  const last = trial(undefined, false)
  last.steps[3]!.missed = missed
  const job = Job.parse(await jobs.coverage([], 60))
  if (job.mode !== 'coverage') throw new Error('Expected coverage')
  expect(job.attempts.map(a => a.steps[3]!.timing).toSorted()).toEqual(['forward', 'reverse'])
  await using fake = await fakeClaude(async ({ system, request, init, call, finish }) => {
    const assert: typeof import('node:assert/strict') = (await import('node:assert/strict')).default
    init()
    const { attempts } = JSON.parse(request) as Extract<Job, { mode: 'coverage' }>
    assert.match(system, /both orders/)
    assert.doesNotMatch(request, /deciding|ifBroken/)
    assert.deepEqual(attempts.map(a => a.steps[3]!.timing).toSorted(), ['forward', 'reverse'])
    for (const { steps } of attempts) {
      const { step } = steps[3]!
      assert.ok('when' in step && step.when === 'at the same moment')
    }
    const restsOn = attempts.flatMap(a => a.readings.map(r => r.id))
    await call('diff', {})
    await call('review', { diffRead: true, irrelevant: false, gaps: [], covered: [{ expectation: 'coupon', restsOn }] })
    finish()
  })
  vi.stubEnv('PATH', fake.PATH)
  const cited: string[] = []
  const result = await startSession({
    job, signal, async handleTool({ name, input }) {
      if (name === 'review') cited.push(...input.covered![0]!.restsOn)
      return { text: name === 'diff' ? 'Allow only one claim.' : 'Saved' }
    },
  })
  expect(result).not.toHaveProperty('reason')
  expect(cited).toEqual(job.attempts.flatMap(a => a.readings.map(r => r.id)))
})

test('the old check can depend on the order, but another winner on its own changes nothing', async () => {
  const { question, before, saved } = await challenge()
  const reverse = before[1]!
  const left = saved.readings.find(r => r.id === reverse.readings[0])!
  const right = saved.readings.find(r => r.id === reverse.readings[1])!
  Object.assign(left, { value: '[]' })
  Object.assign(right, { value: '["Taken"]' })
  expect((await question()).trials?.before).toBeUndefined()
  Object.assign(right, { value: '[]' })
  expect((await question()).trials?.before).toBeUndefined()
  const another = before[3]!
  Object.assign(saved.readings.find(r => r.id === another.readings[0])!, { value: '[]' })
  expect((await question()).trials?.before).toBe('depends on order')
  another.steps[2]!.result = { outcome: 'not sent', absentUnder: '/coupon', because: 'No Claim button.' }
  expect((await question()).trials?.before).toBe('missing control')
})

test('a refusal and the two readings can change hands together even when checking an old failure', async () => {
  const { job, repeat, observe, prove, saved, visit } = await challenge()
  job.attempts.find(a => a.id === repeat.id)!.steps[2]!.result = { ...done, status: 409 }
  Object.assign(saved.readings.find(r => r.id === repeat.readings[0])!, { value: '["Unknown coupon"]' })
  function refused(build: 'before' | 'after', handed: boolean) {
    const { read, steps, ids } = observe(build)
    steps[handed ? 3 : 2]!.result = { ...done, status: 409 }
    read('ready', 'Ready', 2)
    read('left', handed ? [] : ['Unknown coupon'])
    read('right', handed ? ['Unknown coupon'] : [])
    return ids
  }
  const after = refused('after', true)
  const before = refused('before', false)
  await expect(prove([...after, ...before], true)).resolves.toMatchObject({ old: true })
  Object.assign(visit.measured.get(before[1]!)!.reading, { value: '[]' })
  await expect(prove([...after, ...before], true)).rejects.toThrow('same failure')
})

test('two refusals cannot confirm two successful claims, even if another replay shows two refusals', async () => {
  const { saved, after, observe, prove } = await challenge()
  for (const id of after[1]!.readings.slice(0, 2)) {
    Object.assign(saved.readings.find(r => r.id === id)!, { value: '["Taken"]' })
  }
  function both(build: 'after' | 'before') {
    const { read, ids } = observe(build)
    read('ready', 'Ready', 2)
    read('left', ['Taken'])
    read('right', ['Taken'])
    return ids
  }
  const ids = both('after')
  await expect(prove(ids)).rejects.toThrow('differs')
  await expect(prove([...ids, ...both('before')], true)).rejects.toThrow('differs')
})

test.each([200, 409])('either person can lose their claim in the visit, as long as one of them does (%s)', async status => {
  const { job, repeat, saved, after, observe, prove } = await challenge(Recording.parse({
    ...coupon, ifBroken: 'One of two claims is lost', readAfter: undefined,
    readings: { claims: { as: 'Kay', role: 'listitem', all: true } }, checks: [{ id: 'both', reading: 'claims', equals: ['Kay', 'Nils'] }],
  }))
  for (const [i, { readings: [id] }] of after.entries()) {
    Object.assign(saved.readings.find(r => r.id === id)!, { value: JSON.stringify(i % 2 ? ['Nils'] : ['Kay', 'Nils']) })
  }
  job.attempts.find(a => a.id === repeat.id)!.steps[2]!.result = { ...done, status }
  function visit(claims: string[]) {
    const { steps, read } = observe()
    steps[3]!.result = { ...done, status }
    return [read('claims', claims)]
  }
  await expect(prove(visit(['Nils', 'Kay']))).rejects.toThrow('challenged failure')
  await expect(prove(visit(['Kay']))).resolves.toMatchObject({ word: 'real', old: false })
})

test('only an earlier pair from before both actions can establish lost work', async () => {
  const { observe, prove } = await challenge(coupon, 'reverse', { ...expectation, basis: 'idea', sources: [], loss: true })
  const { read } = observe()
  const setup = read('ready', 'Ready', 2)
  const kept = read('left', ['Taken'], 2)
  const early = read('right', [], 2)
  const split = read('right', [], 3)
  const now = [setup, kept, read('left'), read('right')]
  await expect(prove([...now, split])).rejects.toThrow('before the action')
  await expect(prove([...now, early])).resolves.toMatchObject({ word: 'real' })
})

test('both submissions need the original payload, while a refusal reveals neither token', async () => {
  const request = { as: 'Kay', do: 'request', method: 'POST', path: '/claim', result: 'one', body: { token: 'kay-secret' } }
  const steps = [request, { ...request, as: 'Nils', when: together, result: 'two', body: { token: 'nils-secret' } }]
  const { job, observe, prove, visit } = await challenge(Recording.parse({
    ...coupon, steps, readAfter: undefined, readings: {
      left: { as: 'Kay', result: 'one', field: 'body' }, right: { as: 'Nils', result: 'two', field: 'body' },
    }, checks: [coupon.checks[1]],
  }))
  expect(JSON.stringify(job)).not.toMatch(/-secret|ifBroken|writtenBy|basis/)
  expect(job.recording.steps[1]).toMatchObject({ when: together, body: { token: '[private]' } })
  const attempt = observe()
  const left = attempt.read('left')
  const right = attempt.read('right')
  const first = visit.measured.get(left)!
  first.reading.step = 1
  const actual = attempt.steps[1]!.step
  attempt.steps[1]!.step = job.recording.steps[1]
  await expect(prove([left, right])).rejects.toThrow(/^(?!.*-secret).*\[private\]/)
  attempt.steps[1]!.step = actual
  first.at = 1
  await expect(prove([left, right])).rejects.toThrow('left')
  first.at = 2
  await expect(prove([left, right])).resolves.toMatchObject({ word: 'real' })
})

test('a reply about the setup can be read as soon as it arrives', async () => {
  const request = { as: 'Kay', do: 'request', method: 'POST', path: '/claim', result: 'one' } as const
  const { observe, prove } = await challenge(Recording.parse({
    ...coupon, readAfter: undefined,
    steps: [{ as: 'Kay', do: 'request', method: 'GET', path: '/coupon', result: 'state' }, request,
      { ...request, as: 'Nils', result: 'two', when: together }],
    readings: {
      state: { as: 'Kay', result: 'state', field: 'body' },
      left: { as: 'Kay', result: 'one', field: 'body' }, right: { as: 'Nils', result: 'two', field: 'body' },
    },
    checks: [{ id: 'active', given: true, reading: 'state', equals: 'Ready' }, coupon.checks[1]],
  }))
  const { read } = observe()
  const setup = read('state', 'Ready', 1)
  const right = read('right')
  await expect(prove([setup, read('left', [], 2), right])).rejects.toThrow('left')
  await expect(prove([setup, read('left'), right])).resolves.toMatchObject({ word: 'real' })
})

test('a timed challenge reaches a fresh reader with enough turns for five complete visits', async () => {
  const { job, repeat, observe, submit, saved, item, visit } = await challenge()
  const verdict = () => decide({
    ...saved, builds, cases: [item], accessibility: 'warning', introduced: [], omissions: [], listFinished: false, lastLook: false,
  })
  expect(verdict().answer).toBe('could not check')
  saved.validations = [await submit({ word: 'unsure', old: false, because: 'Only one member was available.' })]
  expect(verdict().answer).toBe('could not check')
  await using fake = await fakeClaude(async ({ args, request, system, init, call, finish }, id) => {
    const assert: typeof import('node:assert/strict') = (await import('node:assert/strict')).default
    init()
    const { order, trials, recording } = JSON.parse(request)
    assert.equal(args[args.indexOf('--max-turns') + 1], '40')
    assert.equal(order, 'reverse')
    assert.deepEqual(trials, { repeat: id, tried: 5, failed: 2, first: ['Nils'] })
    assert.match(system, /up to five times/)
    assert.match(system, /whoever goes first/)
    assert.doesNotMatch(request, /ifBroken|basis|writtenBy/)
    for (let i = 0; i < 5; i++) {
      const attempt = (await call('begin', { build: 'after' })).content[0]!.text
      const { ready, left, right } = recording.readings
      await call('act', { steps: recording.steps.slice(0, 2) })
      const setup = await call('read', { readings: { ready } })
      await call('act', { steps: recording.steps.slice(2) })
      const effect = await call('read', { readings: { left, right } })
      await call('end', { attempt })
      const result = JSON.parse(effect.content[0]!.text!)
      if (result.left.value.length) continue
      const readings = [JSON.parse(setup.content[0]!.text!).ready.id, result.left.id, result.right.id]
      await call('validate', { word: 'real', old: false, proof: { readings }, because: 'One refusal is required whichever member goes first.' })
      break
    }
    finish()
  }, repeat.id)
  vi.stubEnv('PATH', fake.PATH)
  let current: ReturnType<typeof observe>
  let count = 0
  const result = await startSession({
    job, signal,
    async handleTool({ name, input }) {
      if (name === 'begin') {
        current = observe()
        count++
        return { text: current.trace.id }
      }
      if (name === 'act') expect(input.steps).toEqual(coupon.steps.slice(current.ids.length ? 2 : 0, current.ids.length ? 4 : 2))
      if (name === 'read') {
        const value = count < 5 ? ['Taken'] : []
        return { text: JSON.stringify(input.readings.ready ? { ready: { id: current.read('ready', 'Ready', 2) } }
          : { left: { id: current.read('left', value), value }, right: { id: current.read('right'), value: [] } }) }
      }
      if (name === 'validate') saved.validations = [await submit(input)]
      return { text: 'Saved' }
    },
  })
  expect(result).toMatchObject({ rounds: 32 })
  saved.attempts.push(...visit.traces.values())
  saved.readings.push(...visit.measured.values().map(m => m.reading))
  expect(verdict().answer).toBe('broken')
})

test('even an accepted rewrite cannot test a simultaneous claim with two separate clicks', async () => {
  const { saved } = await challenge()
  const correction = structuredClone(coupon)
  correction.checks = [{ id: 'revised', reading: 'left', or: 'right', says: 'Used', replaces: 'taken' }]
  correction.steps[3] = { ...claim, as: 'Nils' }
  saved.recordings.push(correction)
  const compareRecordings = vi.fn(async () => ({ answer: 'whole', why: 'The wording changed.' }))
  const assess = caseAssessor({
    restored: { saved }, setup: { worker: { available: true } }, compareRecordings,
  } as unknown as Parameters<typeof caseAssessor>[0])
  const known: Case[] = [{ expectation: 'coupon', check: 'revised', answer: 'works', restsOn: ['revised-count'] }]
  await assess({ expectation, recording: correction, known, signal })
  expect(saved.replacements).toMatchObject([{ check: 'revised', answer: 'less' }])
  correction.steps[3] = coupon.steps[3]!
  await assess({ expectation, recording: correction, known, signal })
  expect(saved.replacements?.at(-1)).toMatchObject({ check: 'revised', answer: 'whole' })
})
