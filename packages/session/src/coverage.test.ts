import { PassThrough } from 'node:stream'
import { Job, tool, type ToolCall, type ToolResult } from '@vostride/protocol/session'
import { handle, talk } from '@vostride/protocol/talk'
import { afterEach, expect, test, vi } from 'vitest'
import { fakeClaude } from '../../../tests/claude/fake.ts'
import { sessionTools } from './channel.ts'
import { reviewCoverage } from './coverage.ts'

type ReviewJob = Extract<Job, { mode: 'coverage' }>
type Attempt = ReviewJob['attempts'][number]
type Review = Extract<ToolCall, { name: 'review' }>['input']

const signal = new AbortController().signal
const change: ReviewJob = {
  mode: 'coverage', seconds: 20, people: ['Uma', 'Kit', 'visitor'],
  messages: [{ from: 'message', words: 'Share the loan lookup.' }],
  diff: '- return loan(id)\n+ return findLoan(id)', readme: [], attempts: [],
}

function renewal(as: string, expectation: string, build: 'before' | 'after' = 'after'): Attempt {
  const id = build + '-' + as
  const place = '/loans/3'
  const book = { person: as, place, record: 'Bays', state: 'read' as const }
  return {
    id, build, expectation,
    steps: [
      { number: 1, step: { as, do: 'open', path: place }, result: { outcome: 'done' } },
      { number: 2, step: { as, do: 'click', role: 'button', name: 'Renew', deciding: true },
        result: { outcome: 'done', form: { path: place, button: 'Renew', outcome: 'accepted' } } },
    ],
    readings: [
      { ...book, step: 1, id: id + '-loan', field: ['Borrower'], value: JSON.stringify(as) },
      { ...book, step: 2, id: id + '-due', field: ['Due'], value: '"Friday"' },
    ],
  }
}

afterEach(() => vi.unstubAllEnvs())

async function run(input: ReviewJob, answer: (call: ToolCall) => ToolResult, stop = signal) {
  const job = Job.parse(input)
  if (job.mode !== 'coverage') throw new Error('Expected a coverage job')
  const requests = new PassThrough()
  const replies = new PassThrough()
  const child = talk({ input: replies, output: requests })
  const runner = talk({ input: requests, output: replies, handlers: [handle(tool, answer)] })
  try {
    return await reviewCoverage(job, { tools: sessionTools(job.mode, child, stop), signal: stop })
  } finally {
    await Promise.all([child.close(), runner.close()])
  }
}

test('a fresh reader finds the second person in the request and sees their actual renewal only on the next review', async () => {
  const request = 'Uma and Kit can renew their own loans.'
  const decisions = [{ title: 'A loan ends on a Friday', words: 'We open on Saturdays now.' }]
  const job = { ...change, request, decisions, attempts: [renewal('Uma', 'e1')] }
  await using fake = await fakeClaude(async ({ init, tools, system, request, call, finish }) => {
    const assert: typeof import('node:assert/strict') = (await import('node:assert/strict')).default
    init()
    assert.deepEqual(tools.toSorted(), ['diff', 'files', 'review', 'source'])
    const data = JSON.parse(request)
    assert.deepEqual(Object.keys(data).toSorted(), ['attempts', 'decisions', 'messages', 'people', 'readme', 'request'])
    assert.doesNotMatch(system, /Uma|Kit|lookup|Saturday/)
    assert.match(system, /accepted the bugs/)
    assert.match(system, /How a page looks is not checked/)
    assert.doesNotMatch(request, /ifBroken|writtenBy|basis|brief|deciding|questions|verdict|private|was missed/)
    assert.equal(data.messages[0].words, 'Share the loan lookup.')
    assert.match((await call('diff', {})).content[0]!.text!, /findLoan/)
    for (const build of ['before', 'after']) {
      const file = (await call('files', { build })).content[0]!.text
      assert.match((await call('source', { build, file, search: 'renew' })).content[0]!.text!, /renew/)
    }
    const covered = []
    const missing = []
    for (const person of data.request.split(' can ')[0].split(' and ')) {
      const attempt = data.attempts.find((a: Attempt) => a.build === 'after' && a.steps.some(({ step, result }) =>
        step.do === 'click' && step.as === person && step.name === 'Renew' && result.outcome === 'done' &&
        result.form?.outcome === 'accepted'))
      if (!attempt || JSON.parse(attempt.readings[0].value) !== person) missing.push(person)
      else {
        assert.equal(JSON.parse(attempt.readings[1].value), 'Friday')
        covered.push({ expectation: attempt.expectation, restsOn: attempt.readings.map((r: { id: string }) => r.id) })
      }
    }
    const gaps = missing.map(() => ({ from: 'request', words: data.request }))
    await call('review', { diffRead: true, irrelevant: false, covered, gaps,
      because: missing.length ? missing.join() + ' was missed and must be able to renew a loan.' : undefined }, 'review')
    finish(undefined, { result: 'My private reasoning.' })
  })
  vi.stubEnv('PATH', fake.PATH)
  const reviews: Review[] = []
  function answer({ name, input }: ToolCall) {
    if (name === 'diff') return { text: job.diff }
    if (name === 'files') return { text: 'loans.js' }
    if (name === 'source') return { text: '5\tfunction renew()' }
    if (name === 'review') reviews.push(input)
    return { text: 'Saved' }
  }
  expect(await run(job, answer)).not.toHaveProperty('reason')
  expect(reviews[0]).toMatchObject({
    gaps: [{ from: 'request', words: request }], because: expect.stringContaining('Kit was missed'),
    covered: [{ expectation: 'e1', restsOn: ['after-Uma-loan', 'after-Uma-due'] }],
  })
  const wrongLoan = renewal('Kit', 'e2')
  wrongLoan.readings[0] = { ...wrongLoan.readings[0]!, state: 'read', value: '"Uma"' }
  expect(await run({ ...job, attempts: [...job.attempts, wrongLoan] }, answer)).not.toHaveProperty('reason')
  expect(reviews[1]).toEqual(reviews[0])
  job.attempts.push(renewal('Kit', 'e2'))
  expect(await run(job, answer)).not.toHaveProperty('reason')
  expect(reviews[2]).toMatchObject({
    gaps: [], covered: [...reviews[0]!.covered!, { expectation: 'e2', restsOn: ['after-Kit-loan', 'after-Kit-due'] }],
  })
})

test.each([
  ['a comment', '-// Ttile\n+// Title', true],
  ['a changed promise', '-Loans last one week.\n+Loans last two weeks.', false],
  ['a refactor', change.diff, false],
] as const)('distinguishes %s by inspecting what changed', async (_, diff, irrelevant) => {
  const text = diff.includes('two weeks') ? 'Loans last two weeks.' : 'Borrowers can renew loans.'
  const job: ReviewJob = { ...change, diff, readme: [{ build: 'after', text: '1\t' + text }] }
  await using fake = await fakeClaude(async ({ init, request, call, finish }) => {
    init()
    const diff = (await call('diff', {})).content[0]!.text!
    const irrelevant = diff.includes('+//')
    const words = JSON.parse(request).readme[0].text.split('\t')[1]
    const gaps = irrelevant ? [] : [{ from: 'after', file: 'README.md', line: 1, through: 1, words }]
    await call('review', { diffRead: true, irrelevant, gaps }, 'no-reason')
    await call('review', { diffRead: true, irrelevant, gaps,
      because: irrelevant ? 'Only the spelling in a comment changed.' : words }, 'supported')
    finish()
  })
  vi.stubEnv('PATH', fake.PATH)
  const reviews: Review[] = []
  const result = await run(job, ({ name, input }) => {
    if (name === 'review') reviews.push(input)
    return { text: diff }
  })
  expect(result).toMatchObject({ accepted: ['toolu_1', 'supported'] })
  expect(result).not.toHaveProperty('reason')
  expect(reviews).toMatchObject([{ irrelevant, gaps: irrelevant ? [] : [{ words: text }] }])
})

test('an invented rule can be corrected and the unmeasured speed promise stays visible', async () => {
  const words = 'The loans page now loads faster.'
  const job: ReviewJob = { ...change, messages: [{ from: 'message', words }] }
  await using fake = await fakeClaude(async ({ init, call, finish, request }) => {
    init()
    await call('diff', {})
    const submit = (words: string, id: string) => call('review', {
      diffRead: true, irrelevant: false, gaps: [{ from: 'message', words }], because: 'The load time was never measured.',
    }, id)
    if ((await submit('Every page must load in a second.', 'invented')).isError) {
      await submit(JSON.parse(request).messages[0].words, 'speed')
    }
    await call('review', { diffRead: true, irrelevant: true, gaps: [], because: 'Nothing changed.' }, 'withdraw')
    finish()
  })
  vi.stubEnv('PATH', fake.PATH)
  const reviews: Review[] = []
  const result = await run(job, ({ name, input }) => {
    if (name !== 'review') return { text: job.diff }
    if (input.gaps[0]?.words !== words) return { refused: 'Quote the message exactly.' }
    reviews.push(input)
    return { text: 'Saved' }
  })
  expect(result).toMatchObject({ accepted: ['toolu_1', 'speed'] })
  expect(result).not.toHaveProperty('reason')
  expect(reviews).toMatchObject([{ gaps: [{ from: 'message', words }], because: 'The load time was never measured.' }])
})

test('a lost capability needs an actual observation on the old build', async () => {
  const before = renewal('Uma', 'e1', 'before')
  before.looks = [{ id: 'seen', as: 'Uma', step: 2, result: { path: '/loans/3', text: 'Renewed', notLoaded: [] } }]
  const after = renewal('Uma', 'e1')
  after.steps[1]!.result = { outcome: 'not sent', because: 'No Renew button' }
  after.readings.pop()
  await using fake = await fakeClaude(async ({ init, call, finish, request }) => {
    init()
    await call('diff', {})
    const [attempt] = JSON.parse(request).attempts
    const words = attempt.steps[1].step.name
    for (const [id, observation] of [['invented', 'unknown'], ['new build', 'after-Uma-loan'], ['seen', attempt.looks[0].id]]) {
      await call('review', { diffRead: true, irrelevant: false,
        gaps: [{ from: 'page', build: 'before', observation, words }], because: 'Uma could renew a loan.' }, id)
    }
    finish()
  })
  vi.stubEnv('PATH', fake.PATH)
  const reviews: Review[] = []
  const result = await run({ ...change, attempts: [before, after] }, ({ name, input }) => {
    if (name === 'review') reviews.push(input)
    return { text: change.diff }
  })
  expect(result).toMatchObject({ accepted: ['toolu_1', 'seen'] })
  expect(reviews).toMatchObject([{ gaps: [{ from: 'page', build: 'before', observation: 'seen', words: 'Renew' }] }])
})

test('a supplied case needs observations on the new build even when the change looks irrelevant', async () => {
  const after = renewal('Uma', 'e1')
  const field = { person: 'Uma', place: '/loans/3', record: 'Bays', field: ['Due'] }
  after.readings.push(
    { ...field, id: 'unread', state: 'not read', reason: 'No connection.' },
    { ...field, id: 'ambiguous', state: 'more than one' },
  )
  const attempts = [renewal('Uma', 'e1', 'before'), after, renewal('Kit', 'e2')]
  await using fake = await fakeClaude(async ({ request, init, call, finish }) => {
    init()
    await call('diff', {})
    const [, after, other] = JSON.parse(request).attempts
    const review = { diffRead: true, gaps: [], irrelevant: false }
    await call('review', { ...review, irrelevant: true, because: 'Only a comment changed.' })
    await call('review', review)
    for (const id of ['before-Uma-due', 'after-Kit-due', 'invented', 'unread', 'ambiguous']) {
      await call('review', { ...review, covered: [{ expectation: after.expectation, restsOn: [id] }] }, id)
    }
    const covered = [after, other].map(({ expectation, readings }) => ({
      expectation, restsOn: readings.slice(0, 2).map((r: { id: string }) => r.id),
    }))
    await call('review', { ...review, covered, diffRead: false })
    await call('review', { ...review, covered }, 'proved')
    finish()
  })
  vi.stubEnv('PATH', fake.PATH)
  const reviews: Review[] = []
  const result = await run({ ...change, diff: '+// Loans', attempts }, ({ name, input }) => {
    if (name === 'review') reviews.push(input)
    return { text: '+// Loans' }
  })
  expect(result).not.toHaveProperty('reason')
  expect(result.accepted).toEqual(['toolu_1', 'proved'])
  expect(reviews).toHaveLength(1)
  expect(reviews[0]?.covered).toEqual([
    { expectation: 'e1', restsOn: ['after-Uma-loan', 'after-Uma-due'] },
    { expectation: 'e2', restsOn: ['after-Kit-loan', 'after-Kit-due'] },
  ])
})

test('a reader cites short names, and a reading from another case can support this one but not stand for it', async () => {
  const attempts = [renewal('Uma', 'e1'), renewal('Kit', 'e2')]
  await using fake = await fakeClaude(async ({ request, init, call, finish }) => {
    const assert: typeof import('node:assert/strict') = (await import('node:assert/strict')).default
    init()
    await call('diff', {})
    const [uma, kit] = JSON.parse(request).attempts.map((a: Attempt) => a.readings.map(r => r.id))
    assert.ok([...uma, ...kit].every(id => id.length < 5))
    const submit = (restsOn: string[], id: string) => call('review', {
      diffRead: true, irrelevant: false, gaps: [], covered: [{ expectation: 'e1', restsOn }, { expectation: 'e2', restsOn: kit }],
    }, id)
    await submit(kit, 'only the other')
    await submit([...uma, kit[0]], 'with the other')
    finish()
  })
  vi.stubEnv('PATH', fake.PATH)
  const reviews: Review[] = []
  const result = await run({ ...change, attempts }, ({ name, input }) => {
    if (name === 'review') reviews.push(input)
    return { text: change.diff }
  })
  expect(result.accepted).toEqual(['toolu_1', 'with the other'])
  expect(reviews.map(r => r.covered)).toEqual([[
    { expectation: 'e1', restsOn: ['after-Uma-loan', 'after-Uma-due'] },
    { expectation: 'e2', restsOn: ['after-Kit-loan', 'after-Kit-due'] },
  ]])
})

test('a response saved before an update proves setup but cannot show what survived it', async () => {
  const request = 'A loan keeps its due date after an update.'
  const step = { as: 'Uma', do: 'request', method: 'GET', path: '/loans/3' } as const
  const date = { person: 'Uma', place: step.path, record: 'Bays', field: ['body', '/due'], state: 'read' as const, value: '"Friday"' }
  const attempt: Attempt = {
    id: 'upgrade', build: 'after', expectation: 'e1',
    steps: [
      { number: 1, step: { ...step, result: 'original' }, result: { outcome: 'done', status: 200 } },
      { number: 2, step: { do: 'update' }, result: { outcome: 'done' } },
      { number: 3, step: { ...step, result: 'current' }, result: { outcome: 'done', status: 200 } },
    ],
    readings: [{ ...date, step: 1, id: 'old' }, { ...date, step: 3, id: 'new' }],
  }
  await using fake = await fakeClaude(async ({ init, call, finish }) => {
    init()
    await call('diff', {}, 'diff')
    const submit = (restsOn: string[], id: string) => call('review', {
      diffRead: true, irrelevant: false, gaps: [], covered: [{ expectation: 'e1', restsOn }],
    }, id)
    await submit(['old'], 'setup')
    await submit(['old', 'new'], 'both')
    finish()
  })
  vi.stubEnv('PATH', fake.PATH)
  const result = await run({ ...change, request, attempts: [attempt] }, () => ({ text: change.diff }))
  expect(result).not.toHaveProperty('reason')
  expect(result.accepted).toEqual(['diff', 'both'])
})

test('a fix needs every page of both diffs before reporting a second affected action', async () => {
  const fix = { from: 'fix' as const, words: 'Returning a book now frees it for the next borrower.' }
  const job = { ...change, messages: [...change.messages, fix], attempts: [renewal('Uma', 'e1')] }
  await using fake = await fakeClaude(async ({ request, init, call, finish }) => {
    const assert: typeof import('node:assert/strict') = (await import('node:assert/strict')).default
    init()
    const { messages } = JSON.parse(request)
    const review = {
      diffRead: true, gaps: [messages[1]], irrelevant: false, because: 'Another borrower can borrow the returned book.',
    }
    await call('diff', { file: 'loans.js' })
    await call('diff', { offset: 150 })
    assert.ok((await call('review', review)).isError)
    await call('diff', {})
    assert.match((await call('review', review)).content[0]!.text!, /150/)
    await call('diff', { offset: 150 })
    assert.match((await call('review', review)).content[0]!.text!, /previous/)
    await call('diff', { since: 'previous' })
    assert.match((await call('review', review)).content[0]!.text!, /200/)
    const last = await call('diff', { since: 'previous', offset: 200 })
    assert.match(last.content[0]!.text!, /returnBook/)
    await call('review', review, 'complete')
    finish()
  })
  vi.stubEnv('PATH', fake.PATH)
  const reviews: Review[] = []
  const result = await run(job, ({ name, input }) => {
    if (name === 'diff') {
      const fix = input.since === 'previous'
      if (input.file || input.offset) return { text: fix ? '+returnBook()' : '+renew()' }
      return { text: `+lookup()\n… Result shortened. Continue with offset ${fix ? 200 : 150}.\n` }
    }
    if (name === 'review') reviews.push(input)
    return { text: 'Saved' }
  })
  expect(result).not.toHaveProperty('reason')
  expect(result.accepted.at(-1)).toBe('complete')
  expect(reviews).toMatchObject([{ gaps: [fix] }])
})

test.each(['no diff', 'refused diff', 'no review', 'refused review'])('%s cannot be rescued by a confident final answer', async mode => {
  await using fake = await fakeClaude(async ({ init, call, finish }, mode) => {
    init()
    await call('source', { build: 'after', file: 'loans.js' }, 'file')
    if (mode !== 'no diff') await call('diff', {}, 'diff')
    if (mode !== 'no review') {
      await call('review', { diffRead: true, gaps: [], irrelevant: true, because: 'A spelling correction.' })
    }
    finish(undefined, { result: 'Everything has been checked.' })
  }, mode)
  vi.stubEnv('PATH', fake.PATH)
  const calls: string[] = []
  const result = await run(change, ({ name }) => {
    calls.push(name)
    if (mode === 'refused ' + name) return { refused: 'No evidence.' }
    return { text: change.diff }
  })
  expect(calls.includes('review')).toBe(mode === 'refused review')
  expect(result).toMatchObject({ reason: 'unusable', detail: expect.stringContaining('review') })
})

test.each([false, true])('a review written before the diff arrives needs another turn (corrected %s)', async retry => {
  await using fake = await fakeClaude(async ({ init, batch, call, finish }, retry) => {
    init()
    const input = { diffRead: true, gaps: [], irrelevant: true, because: 'Only a comment.' }
    await batch([
      { name: 'diff', id: 'change', input: {} },
      { name: 'review', id: 'early', input },
    ])
    if (retry) await call('review', { ...input, because: 'Only the title in the comment changed.' }, 'later')
    finish()
  }, retry)
  vi.stubEnv('PATH', fake.PATH)
  const calls: string[] = []
  const diff = '+// Title'
  const result = await run({ ...change, diff }, ({ id }) => {
    calls.push(id)
    return { text: diff }
  })
  expect(calls).toEqual(retry ? ['change', 'later'] : ['change'])
  expect(result.accepted).toEqual(calls)
  if (retry) expect(result).not.toHaveProperty('reason')
  else expect(result).toMatchObject({ reason: 'unusable' })
})

test('a lost model response after submission still leaves the review incomplete', async () => {
  await using fake = await fakeClaude(async ({ init, call, finish }) => {
    init()
    await call('diff', {}, 'diff')
    await call('review', { diffRead: true, gaps: [], irrelevant: true, because: 'A comment changed.' }, 'review')
    finish(undefined, { is_error: true, terminal_reason: 'rate_limit' })
  })
  vi.stubEnv('PATH', fake.PATH)
  const result = await run(change, () => ({ text: '+// New wording' }))
  expect(result).toMatchObject({ reason: 'limit', accepted: ['diff', 'review'] })
})

test('missing tools and cancellation leave no clearance', async () => {
  expect(await reviewCoverage(change, { tools: [], signal })).toMatchObject({ reason: 'unusable', accepted: [] })
  await using fake = await fakeClaude(async ({ init, call, finish }) => {
    init()
    await call('diff', {})
    finish()
  })
  vi.stubEnv('PATH', fake.PATH)
  const stop = new AbortController()
  const cancelled = new Error('Cancelled while reading the diff')
  await expect(run(change, () => {
    stop.abort(cancelled)
    return { text: change.diff }
  }, stop.signal)).rejects.toBe(cancelled)
})
