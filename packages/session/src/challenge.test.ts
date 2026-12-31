import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { Job, tool, type ToolCall, type ToolResult } from '@vostride/protocol/session'
import { handle, talk } from '@vostride/protocol/talk'
import { afterEach, expect, test, vi } from 'vitest'
import { fakeClaude } from '../../../tests/claude/fake.ts'
import { challenge, replacement } from './challenge.ts'
import { sessionTools } from './channel.ts'

type Challenge = Extract<Job, { mode: 'challenge' }>
type Attempt = Challenge['attempts'][number]
type Validation = Extract<ToolCall, { name: 'validate' }>['input']
const signal = new AbortController().signal
const people = ['Luz', 'Lee']
const words = 'The file shows every order and its cancellation status.'
const expectation: Challenge['expectation'] = {
  version: 1, id: 'orders', as: 'Lee', surface: 'file', says: words,
  action: 'Export orders', setup: 'Luz cancelled an order.',
  sources: [{ from: 'before', file: 'README.md', line: 2, through: 2, words }],
}
const rows = [['Cedar', 'no'], ['Ash', 'yes'], ['Pine', 'yes']]
const recording: Challenge['recording'] = {
  version: 1, expectation: 'orders',
  steps: [
    { as: 'Luz', do: 'open', path: '/orders/2' },
    { as: 'Luz', do: 'click', role: 'button', name: 'Cancel', deciding: true },
    { as: 'Lee', do: 'open', path: '/files' },
    { as: 'Lee', do: 'click', name: 'Export', role: 'button', makes: { name: 'file', key: 'Number', where: {} } },
  ],
  readings: { orders: { as: 'Lee', file: '{file}', column: ['Tree', 'Cancelled'], link: 'CSV' } },
  checks: [{ id: 'all', reading: 'orders', equals: rows }],
}

function attempt(id: string, purpose: Attempt['purpose'], values: string[][]): Attempt {
  return {
    id, purpose, build: purpose === 'before' ? 'before' : 'after',
    control: purpose === 'control' ? 'without the deciding step' : undefined,
    steps: recording.steps.map((step, i) => ({
      number: i + 1, step, result: { outcome: 'done' as const, made: i === 3 ? { file: '8' } : undefined },
    })).filter(s => purpose !== 'control' || s.number !== 2),
    readings: [{ id: 'read-' + id, person: 'Lee', place: '/files', record: '8', field: ['Tree', 'Cancelled'],
      state: 'read', value: JSON.stringify(values) }],
  }
}

const orders: Challenge = {
  mode: 'challenge', people, seconds: 20, expectation, recording, check: 'all',
  messages: [{ from: 'message', words: 'Reuse the list query.' }],
  diff: '+ return openOrders()', readme: [{ build: 'before', text: '2  ' + words }],
  attempts: [attempt('original', 'before', rows), attempt('first', 'first', rows.slice(0, 1)),
    attempt('again', 'again', rows.slice(0, 1)), attempt('other', 'before', rows)],
}

afterEach(() => vi.unstubAllEnvs())

async function run(input: Challenge, answer: (call: ToolCall) => ToolResult) {
  const job = Job.parse(input)
  if (job.mode !== 'challenge') throw new Error('Expected a challenge')
  const requests = new PassThrough()
  const replies = new PassThrough()
  const child = talk({ input: replies, output: requests })
  const runner = talk({ input: requests, output: replies, handlers: [handle(tool, answer)] })
  try {
    return await challenge(job, { tools: sessionTools(job.mode, child, signal), signal })
  } finally {
    await Promise.all([child.close(), runner.close()])
  }
}

test('a fresh reader sees the two files and control, then verifies both omissions in its own export', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const job = structuredClone(orders)
  job.request = 'List orders.'
  job.messages.push({ from: 'fix', words: 'Change a heading.' })
  job.attempts.push(attempt('without', 'control', [['Cedar', 'no'], ['Ash', 'no']]))
  job.attempts[0]!.pictures = [{ mimeType: 'image/png', data: png }]
  job.attempts[1]!.pictures = [{ mimeType: 'image/jpeg', data: '/9j/2Q==' }]
  await using fake = await fakeClaude(async ({ init, args, system, tools, request, call, finish }, png) => {
    const assert: typeof import('node:assert/strict') = (await import('node:assert/strict')).default
    init()
    assert.deepEqual(tools.toSorted(), ['act', 'begin', 'diff', 'end', 'files', 'look', 'read', 'source', 'validate'])
    assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json')
    const { type, message } = JSON.parse(request)
    assert.equal(type, 'user')
    assert.equal(message.role, 'user')
    const [text, ...images] = message.content
    assert.deepEqual(images, [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/2Q==' } },
    ])
    const data = JSON.parse(text.text)
    assert.deepEqual(Object.keys(data).toSorted(), ['attempts', 'check', 'diff', 'expectation', 'messages', 'people', 'readme', 'recording', 'request'])
    assert.equal(data.request, 'List orders.')
    assert.equal(data.messages[1].words, 'Change a heading.')
    assert.ok(data.readme[0].text.includes(data.expectation.sources[0].words))
    assert.ok(data.diff.includes('openOrders'))
    assert.doesNotMatch(system, /openOrders|Cedar/)
    assert.doesNotMatch(text.text, /ifBroken|writtenBy|basis|madeWith|kept|because|image\/png/)
    assert.deepEqual(data.attempts.map((a: Attempt) => a.pictures), [[1], [2], undefined, undefined, undefined])
    assert.equal(data.attempts[4].control, 'without the deciding step')
    assert.equal(data.attempts[4].steps[1].number, 3)
    const visit = async (build: string) => {
      const start = await call('begin', { build })
      await call('act', { steps: data.recording.steps })
      const reply = await call('read', { readings: data.recording.readings })
      await call('end', { attempt: start.content[0]!.text })
      return JSON.parse(reply.content[0]!.text!)
    }
    const after = await visit('after')
    const before = await visit('before')
    assert.deepEqual(after.value, JSON.parse(data.attempts[1].readings[0].value))
    assert.deepEqual(before.value, JSON.parse(data.attempts[0].readings[0].value))
    const missing = before.value.filter(([name]: string[]) => !after.value.some(([other]: string[]) => other === name))
    const prove = (reading: string) => call('validate', {
      word: 'real', old: false, because: 'Missing ' + missing.map(([name]: string[]) => name).join(' and '), proof: { readings: [reading] },
    }, reading)
    assert.ok((await prove(data.attempts[1].readings[0].id)).isError)
    assert.ok((await prove('other-visit')).isError)
    assert.equal((await prove(after.id)).content[0]!.text, 'Saved')
    finish()
  }, png)
  vi.stubEnv('PATH', fake.PATH)
  let build = ''
  const received: Validation[] = []
  const result = await run(job, ({ name, input }) => {
    if (name === 'begin') build = input.build
    if (name === 'act') expect(input.steps).toEqual(recording.steps)
    if (name === 'read') {
      expect(input.readings).toEqual(recording.readings)
      return { text: JSON.stringify({ id: 'own-' + build, value: build === 'before' ? rows : rows.slice(0, 1) }) }
    }
    if (name === 'validate') {
      received.push(input)
      return input.proof?.readings?.[0] === 'own-after' ? { text: 'Saved' } : { refused: 'Use your own reading.' }
    }
    return { text: build }
  })
  expect(result).not.toHaveProperty('reason')
  expect(result.accepted).toEqual([...Array.from({ length: 8 }, (_, i) => 'toolu_' + (i + 1)), 'own-after'])
  expect(received.map(r => r.proof?.readings)).toEqual([['read-first'], ['other-visit'], ['own-after']])
  expect(received.at(-1)).toMatchObject({ word: 'real', old: false, because: 'Missing Ash and Pine' })
})

test('reading a quote, an invalid proof or prose cannot stand in for exercising the operation', async () => {
  await using fake = await fakeClaude(async ({ init, call, finish, request }) => {
    init()
    const { expectation } = JSON.parse(request)
    await call('source', { build: 'before', file: 'README.md' }, 'quote')
    const claim = { word: 'real', old: false, because: 'The file must include every order.' }
    await call('validate', { ...claim, proof: { sources: expectation.sources } }, 'words')
    await call('validate', { ...claim, proof: { readings: ['invented'] } }, 'guess')
    finish(undefined, { result: 'I confirmed the problem.' })
  })
  vi.stubEnv('PATH', fake.PATH)
  const calls: string[] = []
  const result = await run(orders, ({ name, id }) => {
    calls.push(id)
    return name === 'source' ? { text: words } : { refused: 'Try the export and read its file.' }
  })
  expect(calls).toEqual(['quote', 'guess'])
  expect(result).toMatchObject({ reason: 'unusable', detail: expect.stringContaining('validate'), accepted: ['quote'] })
})

test('a missing reader keeps the reason and cannot confirm or clear the failure', async () => {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'missing-'))
  vi.stubEnv('PATH', folder.path)
  const answer = vi.fn()
  expect(await run(orders, answer)).toMatchObject({ reason: 'not reachable', accepted: [] })
  expect(answer).not.toHaveBeenCalled()
})

test.each([
  ['the same old failure', false, false],
  ['a newly requested outcome that also fails on the old build', true, false],
  ['a matching total after the old build refused the setup', false, true],
] as const)('reports the old comparison separately for %s', async (_, requested, refused) => {
  const job = structuredClone(orders)
  if (!refused) {
    job.attempts[0] = attempt('original', 'before', rows.slice(0, 1))
    job.attempts[3] = attempt('other', 'before', rows.slice(0, 1))
  }
  if (requested) {
    job.request = words
    job.expectation.sources = [{ from: 'request', words }]
  }
  await using fake = await fakeClaude(async ({ init, request, system, call, finish }) => {
    init()
    const { recording, expectation } = JSON.parse(request)
    if (!system.includes('lacks only what somebody else does first')) return
    const readings = []
    for (const build of ['after', 'before']) {
      await call('begin', { build })
      await call('act', { steps: recording.steps })
      const reply = await call('read', { readings: { ...recording.readings, total: { as: 'Lee', path: '/orders', term: 'Count' } } })
      const { total, orders } = JSON.parse(reply.content[0]!.text!)
      readings.push(total.id, orders.id)
      await call('end', { attempt: build })
    }
    const because = 'Both files lack orders required by ' + expectation.sources[0].from
    const answer = await call('validate', { word: 'real', old: true, because, proof: { readings } }, 'claim')
    if (answer.isError) await call('validate', { word: 'unsure', old: false, because: answer.content[0]!.text }, 'gap')
    finish()
  })
  vi.stubEnv('PATH', fake.PATH)
  let build = ''
  const submissions: Validation[] = []
  const result = await run(job, ({ name, input }) => {
    if (name === 'begin') build = input.build
    if (name === 'act') return { text: refused && build === 'before' ? 'Cancellation refused.' : 'Cancelled.' }
    if (name === 'read') return { text: JSON.stringify({
      total: { id: 'total-' + build, value: 1 }, orders: { id: 'file-' + build, value: rows.slice(0, 1) },
    }) }
    if (name === 'validate') {
      submissions.push(input)
      if (input.old && refused) return { refused: 'The old app refused the cancellation.' }
    }
    return { text: build }
  })
  expect(result).not.toHaveProperty('reason')
  expect(result.accepted.at(-1)).toBe(refused ? 'gap' : 'claim')
  expect(submissions[0]).toEqual({
    word: 'real', old: true, because: 'Both files lack orders required by ' + (requested ? 'request' : 'before'),
    proof: { readings: ['total-after', 'file-after', 'total-before', 'file-before'] },
  })
  if (refused) {
    expect(result.accepted).not.toContain('claim')
    expect(submissions[1]).toEqual({ word: 'unsure', old: false, because: 'The old app refused the cancellation.' })
  }
})

test.each(['whole', 'less'])('a replacement reader gets just the promise and the two checks and returns %s', async answer => {
  const revised = structuredClone(recording)
  const read = revised.readings.orders!
  if ('column' in read && answer === 'less') read.column = 'Tree'
  revised.checks = [{ id: 'revised', reading: 'orders', replaces: 'all', equals: answer === 'less' ? rows.map(r => r[0]!) : rows }]
  const original = structuredClone(recording)
  original.readings.orders = { as: 'Lee', path: '/orders', in: { heading: 'Open orders' }, column: ['Tree', 'Cancelled'] }
  await using fake = await fakeClaude(({ init, tools, request, system, finish }) => {
    init()
    const data = JSON.parse(request)
    if (tools.length || Object.keys(data).toSorted().join() !== 'expectation,original,replacement') return
    if (!system.includes('all that the promise says') || !data.expectation.says.includes('cancellation status')) return
    const previous = data.original.readings.orders
    const revised = data.replacement.readings.orders
    if (previous.in.heading !== 'Open orders' || revised.file !== '{file}') return
    finish(revised.column.includes('Cancelled')
      ? { answer: 'whole', why: 'The file is checked for both fields.' }
      : { answer: 'less', why: 'The cancellation status is no longer checked.' })
  })
  vi.stubEnv('PATH', fake.PATH)
  const result = await replacement({ mode: 'replacement', seconds: 20, people, expectation, original, replacement: revised }, { tools: [], signal })
  expect(result).toMatchObject({
    accepted: [], answer: { answer, why: expect.stringContaining(answer === 'less' ? 'cancellation status' : 'both fields') },
  })
})

test.each([
  ['Save', 'Water daily (edited)', 'open', 'marker'],
  ['Remove order', null, 'explained', 'parent'],
  ['Ship order', null, 'real', 'disappeared'],
  ['Ship order', 'Water weekly', 'real', 'overwritten'],
  ['Apply schedule', 'Water weekly', 'explained', 'announced'],
  ['Merge orders', 'Water weekly', 'explained', 'accepted'],
] as const)('independent evidence for %s leaving the saved note at %s', async (action, value, word, reason) => {
  const announcement = 'Applying a schedule replaces the note with its instructions.'
  const message = action === 'Apply schedule' ? announcement : 'Improve delivery.'
  const decision = 'Merging two orders keeps only one note'
  const decisions = action === 'Merge orders' ? [{ title: decision, words: 'The newer note is the right one.' }] : undefined
  const steps: Challenge['recording']['steps'] = [
    { as: 'Luz', do: 'open', path: '/orders/2' },
    { as: 'Luz', do: 'click', role: 'button', name: action, deciding: true },
  ]
  const note = { as: 'Lee', path: '/notes', term: 'Ash' }
  const job: Challenge = {
    mode: 'challenge', seconds: 20, people, messages: [{ from: 'message', words: message }], diff: '+ deliver()', readme: [], decisions,
    expectation: { version: 1, id: 'note', says: 'A saved note stays unchanged.', setup: 'A saved note.', action, sources: [] },
    recording: {
      version: 1, expectation: 'note', steps, readings: { note }, checks: [{ id: 'text', reading: 'note', equals: 'Water daily' }],
    },
    check: 'text', attempts: [{
      id: 'trial', purpose: 'first', build: 'after',
      steps: steps.map((step, i) => ({ number: i + 1, step, result: { outcome: 'done' } })),
      readings: [{ id: 'initial', person: 'Lee', place: '/notes', record: 'Ash', field: ['Note'],
        ...value === null ? { state: 'not there' as const, anchor: 'Notes' } : { state: 'read' as const, value: JSON.stringify(value) } }],
    }],
  }
  await using fake = await fakeClaude(async ({ init, request, system, call, finish }) => {
    init()
    const { recording, messages, decisions } = JSON.parse(request)
    if (!system.includes('lost or overwritten saved work') || !system.includes('or its parent')) return
    const visit = await call('begin', { build: 'after' })
    const read = async () => {
      const reply = await call('read', { readings: recording.readings })
      return JSON.parse(reply.content[0]!.text!)
    }
    const saved = await read()
    await call('act', { steps: recording.steps })
    const now = await read()
    await call('end', { attempt: visit.content[0]!.text })
    const observed = { old: false, proof: { readings: [saved.id, now.id] } }
    if (decisions) {
      await call('validate', { word: 'explained', old: false, because: 'Somebody has accepted this.', proof: { decision: decisions[0].title } })
    } else if (messages[0].words.includes('replaces the note')) {
      await call('validate', { word: 'explained', old: false, because: 'The change announced this edit.', proof: { sources: messages } })
    } else if (recording.steps[1].name === 'Remove order') {
      await call('validate', { ...observed, word: 'explained', because: 'The parent order was removed.' })
    } else if (now.value === saved.value + ' (edited)') {
      await call('validate', { ...observed, word: 'open', because: 'Only the marker changed.',
        question: 'Should saving unchanged text add an edit marker?' })
    } else {
      const because = now.value === null ? 'The saved note disappeared.' : 'The saved note was overwritten.'
      await call('validate', { ...observed, word: 'real', because })
    }
    finish()
  })
  vi.stubEnv('PATH', fake.PATH)
  let sent = false
  const submissions: Validation[] = []
  const result = await run(job, ({ name, input }) => {
    if (name === 'act') sent = true
    if (name === 'read') return { text: JSON.stringify({ id: sent ? 'now' : 'saved', value: sent ? value : 'Water daily' }) }
    if (name === 'validate') submissions.push(input)
    return { text: 'Done' }
  })
  expect(result).not.toHaveProperty('reason')
  expect(submissions).toEqual([{
    word, old: false, because: expect.stringContaining(reason), question: word === 'open' ? expect.stringContaining('edit marker?') : undefined,
    proof: decisions ? { decision } : message === announcement ? { sources: [{ from: 'message', words: announcement }] } : { readings: ['saved', 'now'] },
  }])
})

test.each([true, false])('typed text that is gone after a refusal is lost only if the old build keeps it (keeps it: %s)', async keeps => {
  const field = { as: 'Luz', role: 'textbox', name: 'Note' } as const
  const button = { as: 'Luz', do: 'click', role: 'button', name: 'Save' } as const
  const steps: Challenge['recording']['steps'] = [
    { as: 'Luz', do: 'open', path: '/orders/2' }, { ...field, do: 'type', text: 'Water daily' }, button, { as: 'Luz', do: 'back', deciding: true },
  ]
  const job: Challenge = {
    mode: 'challenge', seconds: 20, people, messages: [{ from: 'message', words: 'Refuse late orders.' }], diff: '+ autocomplete="off"', readme: [],
    expectation: { version: 1, id: 'typed', says: 'A refused note can be corrected.', setup: 'The order is late.', action: 'Go back', sources: [] },
    recording: {
      version: 1, expectation: 'typed', steps, readings: { note: field }, checks: [{ id: 'text', reading: 'note', equals: 'Water daily' }],
    },
    check: 'text', attempts: [{
      id: 'trial', purpose: 'first', build: 'after', steps: steps.map((step, i) => ({ number: i + 1, step, result: { outcome: 'done' } })),
      readings: [{ id: 'initial', person: 'Luz', place: '/orders/2', record: 'Order 2', field: ['Note'], state: 'read', value: '""' }],
    }],
  }
  await using fake = await fakeClaude(async ({ init, request, system, call, finish }) => {
    init()
    const { recording } = JSON.parse(request)
    if (!system.includes('typed and not saved yet') || !system.includes('if the old build keeps it after the same steps')) return
    const visit = async (build: string) => {
      const started = await call('begin', { build })
      const values = []
      for (const steps of [recording.steps.slice(0, 2), recording.steps.slice(2)]) {
        await call('act', { steps })
        const reply = await call('read', { readings: recording.readings })
        values.push(JSON.parse(reply.content[0]!.text!))
      }
      await call('end', { attempt: started.content[0]!.text })
      return values
    }
    const after = await visit('after')
    const [, kept] = await visit('before')
    if (!kept.value && !system.includes('If only the new build has the field, nobody has promised')) return
    await call('validate', kept.value
      ? { word: 'real', old: false, because: 'Only the new build forgets the note.', proof: { readings: after.map(r => r.id) } }
      : { word: 'explained', old: false, because: 'The old build has no such field.', proof: { readings: after.map(r => r.id) } })
    finish()
  })
  vi.stubEnv('PATH', fake.PATH)
  let build = ''
  let typed = false
  const submissions: Validation[] = []
  const result = await run(job, ({ name, input }) => {
    if (name === 'begin') build = input.build
    if (name === 'act') typed = input.steps.length === 2 && input.steps[1]!.do === 'type'
    if (name === 'read') {
      const value = typed || build === 'before' && keeps ? 'Water daily' : ''
      return { text: JSON.stringify({ id: typed ? 'typed' : 'back', value }) }
    }
    if (name === 'validate') submissions.push(input)
    return { text: 'Done' }
  })
  expect(result).not.toHaveProperty('reason')
  expect(submissions).toMatchObject([{ word: keeps ? 'real' : 'explained', proof: { readings: ['typed', 'back'] } }])
})

test.each([true, false])('five full passes leave the failed visit to explain (wrong table: %s)', async wrong => {
  const visit = attempt('visit', 'look', rows.slice(0, 1))
  if (wrong) Object.assign(visit.readings[0]!, { place: '/orders', record: 'Open orders' })
  const job = { ...orders, attempts: [visit] }
  for (let i = 1; i <= 5; i++) {
    job.attempts.push(attempt('old-' + i, 'before', rows), attempt('new-' + i, i === 1 ? 'first' : 'again', rows))
  }
  await using fake = await fakeClaude(async ({ init, request, system, call, finish }) => {
    init()
    const { attempts, recording } = JSON.parse(request)
    if (attempts.length !== 11 || !system.includes('explain the discrepancy with evidence')) return
    await call('begin', { build: 'after' })
    await call('act', { steps: recording.steps })
    const results = await call('read', { readings: {
      ...recording.readings, visible: { as: 'Lee', path: '/orders', in: { heading: 'Open orders' }, column: ['Tree', 'Cancelled'] },
    } })
    const { orders, visible } = JSON.parse(results.content[0]!.text!)
    const first = attempts[0].readings[0]
    const mismatch = first.record === 'Open orders' && first.value === JSON.stringify(visible.value)
    await call('validate', mismatch
      ? { word: 'explained', old: false, proof: { readings: [visible.id, orders.id] },
        because: 'Only the open table omitted cancelled orders. Check every row and its status in the file.' }
      : { word: 'unsure', old: false, because: 'No cause found for the incomplete file.' })
    finish()
  })
  vi.stubEnv('PATH', fake.PATH)
  const submissions: Validation[] = []
  const result = await run(job, ({ name, input }) => {
    if (name === 'read') return { text: JSON.stringify({
      visible: { id: 'table', value: rows.slice(0, 1) }, orders: { id: 'file', value: rows },
    }) }
    if (name === 'validate') submissions.push(input)
    return { text: 'Done' }
  })
  expect(result).not.toHaveProperty('reason')
  expect(submissions).toEqual([wrong
    ? { word: 'explained', old: false, proof: { readings: ['table', 'file'] }, because: expect.stringContaining('every row and its status') }
    : { word: 'unsure', old: false, because: expect.stringContaining('No cause') }])
})
