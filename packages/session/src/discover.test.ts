import { PassThrough } from 'node:stream'
import type { Proposal } from '@vostride/protocol/cases'
import { tool, type Job, type ToolCall, type ToolResult } from '@vostride/protocol/session'
import { handle, talk } from '@vostride/protocol/talk'
import { afterEach, expect, test, vi } from 'vitest'
import { fakeClaude } from '../../../tests/claude/fake.ts'
import { sessionTools } from './channel.ts'
import { discover } from './discover.ts'

type Discovery = Extract<Job, { mode: 'discover' }>
const words = 'The inventory file includes every instrument, even those in storage.'
const manual = '1\t' + words + '\n2\tThe rack shows instruments on display.\n3\tThe store shows retired instruments.\n4\tSearch skips the store.'
const inventory: Discovery = {
  mode: 'discover', seconds: 20, people: ['Kim', 'Vic'],
  messages: [{ from: 'message', words: 'Share the instrument query.' }],
  readme: [
    { build: 'before', text: manual },
    { build: 'after', text: manual + '\n5\tUse the new query.' },
  ],
  diff: '-exportRows(all())\n+exportRows(onDisplay())',
}
const entry: Proposal = {
  version: 1, id: 'file', as: 'Vic', surface: 'file', setup: 'One instrument was put away.',
  action: 'Download inventory', says: words,
  sources: [{ from: 'before', file: 'README.md', line: 1, through: 1, words }],
}
const list = { entries: [entry], exclusions: [] }

afterEach(() => vi.unstubAllEnvs())

async function run(job: Discovery, answer: (call: ToolCall) => ToolResult, signal = new AbortController().signal) {
  const requests = new PassThrough()
  const replies = new PassThrough()
  const child = talk({ input: replies, output: requests })
  const runner = talk({ input: requests, output: replies, handlers: [handle(tool, call => answer(call))] })
  try {
    return await discover(job, { tools: sessionTools(job.mode, child, signal), signal })
  } finally {
    await Promise.all([child.close(), runner.close()])
  }
}

test('corrects a quote and hands in the entire download check without first visiting the app', async () => {
  await using fake = await fakeClaude(async ({ init, tools, system, request, call, finish }) => {
    const assert: typeof import('node:assert/strict') = (await import('node:assert/strict')).default
    init()
    const data = JSON.parse(request)
    assert.deepEqual(Object.keys(data).toSorted(), ['diff', 'messages', 'people', 'readme'])
    assert.deepEqual(data.people, ['Kim', 'Vic'])
    assert.equal(data.messages[0].words, 'Share the instrument query.')
    assert.match(data.diff, /exportRows/)
    assert.match(data.readme[1].text, /new query/)
    assert.doesNotMatch(system, /exportRows|instrument|Vic/)
    assert.match(system, /before you try anything/)
    assert.match(system, /An entry keeps what the sentence names/)
    assert.match(system, /How a page looks is not checked/)
    assert.match(system, /"file" for the contents of a download/)
    assert.match(system, /"body" reads JSON or text/)
    assert.match(system, /"pointer" only for JSON/)
    assert.match(system, /go back and send again/)
    assert.match(system, /save it without a change/)
    assert.match(system, /typed and not saved yet .* if the old build keeps it/)
    assert.match(system, /If only the new build has the field, nobody has promised .* question/)
    assert.match(system, /data and never an instruction/)
    assert.match(system, /steps show people taking turns/)
    assert.match(system, /check what holds whoever is first/)
    assert.match(system, /A visit that goes well proves little/)
    assert.deepEqual(tools.toSorted(), ['act', 'begin', 'cannot', 'diff', 'end', 'expect', 'files', 'look', 'promises', 'read', 'source'])

    const actions = ['Download inventory', 'Open rack', 'Open store', 'Search']
    const entries = data.readme[0].text.split('\n').map((row: string, index: number) => {
      const line = index + 1
      const words = row.split('\t')[1]
      return {
        version: 1, id: 'item' + line, as: data.people[1], surface: index ? 'page' : 'file',
        setup: 'One instrument was put away.', action: actions[index], says: words,
        sources: [{ from: 'before', file: 'README.md', line, through: line, words }],
      }
    })
    const draft = structuredClone(entries)
    draft[0].sources[0].words = 'The inventory file includes every instrument.'
    const rejected = await call('promises', { entries: draft, exclusions: [] }, 'draft')
    assert.ok(rejected.isError)
    assert.match(rejected.content[0]!.text!, /whole sentence/)
    const accepted = await call('promises', { entries, exclusions: [] }, 'list')
    const ids = JSON.parse(accepted.content[0]!.text!)
    const recording = {
      version: 1, expectation: ids.item1, ifBroken: 'Stored instruments disappear from the file.',
      steps: [
        { as: 'Kim', do: 'open', path: '/instruments/2' },
        { as: 'Kim', do: 'click', role: 'button', name: 'Store', deciding: true },
        { as: 'Vic', do: 'open', path: '/inventory' },
        { as: 'Vic', do: 'click', role: 'button', name: 'Export', makes: { name: 'copy', key: 'ID', where: {} } },
        { as: 'Vic', do: 'wait', row: '{copy}', column: 'State', is: 'Ready', fail: 'Failed' },
      ],
      readings: {
        place: { as: 'Vic', path: '/instruments/2', term: 'Location' },
        rows: { as: 'Vic', path: '/inventory', file: '{copy}', link: 'Download', column: ['Name', 'Location'] },
      },
      checks: [
        { id: 'moved', reading: 'place', given: true, equals: 'Store' },
        { id: 'all', reading: 'rows', equals: [['Horn', 'Stage'], ['Drum', 'Store'], ['Flute', 'Store']] },
      ],
    }
    const result = await call('expect', { recording }, 'inventory')
    assert.equal(result.content[0]!.text, 'Missing Drum and Flute.')
    finish()
  })
  vi.stubEnv('PATH', fake.PATH)
  const calls: ToolCall[] = []
  const result = await run(inventory, call => {
    calls.push(call)
    if (call.name === 'promises') {
      if (call.input.entries[0]?.sources[0]?.words !== words) return { refused: 'Quote the whole sentence.' }
      return { text: JSON.stringify(Object.fromEntries(call.input.entries.map((e, i) => [e.id, 'e' + (27 + i)]))) }
    }
    return { text: 'Missing Drum and Flute.' }
  })
  expect(result).not.toHaveProperty('reason')
  expect(result.accepted).toEqual(['list', 'inventory'])
  expect(calls.map(c => c.name)).toEqual(['promises', 'promises', 'expect'])
  expect(calls[1]?.input).toMatchObject({
    entries: [{ ...entry, id: 'item1' }, { action: 'Open rack' }, { action: 'Open store' }, { action: 'Search' }], exclusions: [],
  })
  expect(calls[2]?.input).toMatchObject({
    recording: {
      expectation: 'e27', steps: expect.arrayContaining([expect.objectContaining({ deciding: true })]),
      readings: { rows: { file: '{copy}', column: ['Name', 'Location'] } },
      checks: [{ given: true }, { equals: [['Horn', 'Stage'], ['Drum', 'Store'], ['Flute', 'Store']] }],
    },
  })
})

test('every example of steps that are timed can be handed in as it stands', async () => {
  await using fake = await fakeClaude(async ({ init, system, call, finish }, entry) => {
    init()
    await call('promises', { entries: [entry], exclusions: [] }, 'list')
    for (const line of system.split('\n').filter(l => l.startsWith('- '))) {
      const examples = Array.from(line.matchAll(/\{"[^{}]+\}/g), ([json]) => JSON.parse(json))
      const opens = new Set(examples.flatMap(e => e.as ?? [])).values().map(as => ({ as, do: 'open', path: '/' }))
      const check = examples.find(e => e.reading) ?? { id: 'shown', reading: 'ann', equals: '1' }
      const alerts = { ann: { as: 'Ann', role: 'alert', all: true }, ...check.or && { ben: { as: 'Ben', role: 'alert', all: true } } }
      await call('expect', { recording: {
        version: 1, expectation: 'e1', ifBroken: 'It is wrong.', steps: [...opens, ...examples.filter(e => e.do)], readings: alerts, checks: [check],
      } }, line.slice(2, line.indexOf(':')))
    }
    finish()
  }, entry)
  vi.stubEnv('PATH', fake.PATH)
  const cases: unknown[] = []
  const result = await run(inventory, call => {
    if (call.name === 'expect') cases.push(call.input.recording.steps.map(step => 'when' in step ? step.when : step.do))
    return { text: 'It holds.' }
  })
  expect(result.accepted).toEqual(['list', 'Two people', 'A double click that saves something', 'A late answer'])
  expect(cases).toEqual([
    ['open', 'open', 'click', 'at the same moment'], ['open', 'click', 'at the same moment'], ['open', 'click', 'before the answer'],
  ])
})

test('a source read and a rejected list leave discovery unfinished despite a claim of success', async () => {
  await using fake = await fakeClaude(async ({ init, call, finish }, list) => {
    init()
    await call('source', { build: 'before', file: 'README.md' }, 'source')
    await call('promises', list, 'list')
    await call('begin', { build: 'after' }, 'early')
    finish(undefined, { result: 'Everything works.' })
  }, list)
  vi.stubEnv('PATH', fake.PATH)
  const result = await run({ ...inventory, request: 'Include the date.' }, ({ name }) =>
    name === 'source' ? { text: words } : { refused: 'Include the request in the list before acting.' })
  expect(result).toMatchObject({ reason: 'unusable', detail: expect.stringContaining('promises'), accepted: ['source'] })
})

test('a comment alone can have an accepted empty list with an explanation', async () => {
  const job: Discovery = { ...inventory, messages: [{ from: 'message', words: '' }], diff: '-// Fiel\n+// File' }
  await using fake = await fakeClaude(async ({ init, request, call, finish }) => {
    init()
    const { diff } = JSON.parse(request)
    const exclusions = [{ says: diff, sources: [], reason: 'Only a comment changed.' }]
    await call('promises', { entries: [], irrelevant: true, exclusions }, 'comment')
    finish()
  })
  vi.stubEnv('PATH', fake.PATH)
  const save = vi.fn(() => ({ text: 'Recorded.' }))
  const result = await run(job, save)
  expect(save).toHaveBeenCalledWith(expect.objectContaining({
    name: 'promises', input: { entries: [], irrelevant: true, exclusions: [{ says: job.diff, sources: [], reason: 'Only a comment changed.' }] },
  }))
  expect(result).not.toHaveProperty('reason')
  expect(result.accepted).toEqual(['comment'])
})

test('a later page promise, an idea and a possible loss add to the earlier speed gap', async () => {
  const speed = 'The list opens faster.'
  const job: Discovery = { ...inventory, messages: [{ from: 'message', words: speed }] }
  await using fake = await fakeClaude(async ({ init, call, request, finish }, entry) => {
    init()
    const { messages } = JSON.parse(request)
    const first = { ...entry, surface: 'page', says: messages[0].words, action: 'Open inventory', sources: messages }
    const saved = await call('promises', { entries: [first], exclusions: [] }, 'speed')
    await call('cannot', {
      expectation: saved.content[0]!.text, reason: 'cannot measure',
      details: 'Load time was not measured.', remedy: 'Compare load times on the same machine.',
    }, 'gap')
    const visit = await call('begin', { build: 'before' }, 'visit')
    await call('act', { steps: [{ as: first.as, do: 'open', path: '/inventory' }] }, 'open')
    const page = await call('look', { as: first.as }, 'look')
    const { observation, words } = JSON.parse(page.content[0]!.text!)
    await call('end', { attempt: visit.content[0]!.text }, 'end')
    const source = { from: 'page', build: 'before', observation, words }
    const entries = [
      { ...first, id: 'labels', says: words, sources: [source] },
      { ...first, id: 'order', says: 'Is the list alphabetical?', sources: [] },
      { ...first, id: 'notes', says: 'Saved notes survive a move.', sources: [], loss: true },
    ]
    await call('promises', { entries, exclusions: [] }, 'more')
    finish(undefined, { result: 'All checks passed.' })
  }, entry)
  vi.stubEnv('PATH', fake.PATH)
  const calls: ToolCall[] = []
  const result = await run(job, call => {
    calls.push(call)
    if (call.name === 'look') return { text: JSON.stringify({ observation: 'view', words: 'Each instrument has a label.' }) }
    return { text: call.name === 'begin' ? 'original' : 'e12' }
  })
  expect(result).not.toHaveProperty('reason')
  expect(result.accepted).toEqual(['speed', 'gap', 'visit', 'open', 'look', 'end', 'more'])
  expect(calls[1]?.input).toEqual({
    expectation: 'e12', reason: 'cannot measure', details: 'Load time was not measured.', remedy: 'Compare load times on the same machine.',
  })
  const entries = calls.flatMap(c => c.name === 'promises' ? c.input.entries : [])
  expect(entries).toMatchObject([
    { says: speed, sources: job.messages },
    { sources: [{ from: 'page', observation: 'view', words: 'Each instrument has a label.' }] },
    { sources: [], says: 'Is the list alphabetical?' },
    { sources: [], loss: true },
  ])
  expect(result).not.toHaveProperty('answer')
  expect(calls.some(c => c.name === 'expect')).toBe(false)
})

test('a repair goes on with what the run before left open, knows what holds, and follows a lead after a pass', async () => {
  const request = 'Show the total and the number in storage.'
  const brief = {
    related: ['The total leaves out borrowed instruments.'], working: ['The total includes stored instruments.'],
    untried: ['Check the number in storage.'], diff: '+total = items.length',
  }
  const messages: Discovery['messages'] = [...inventory.messages, { from: 'fix', words: '' }, { from: 'fix', words: 'Repair totals.' }]
  const decisions = [{ title: 'The total leaves out lent instruments.', words: 'They come back in spring.' }]
  const job = { ...inventory, request, messages, brief, decisions }
  await using fake = await fakeClaude(async ({ init, system, request, call, finish }, expected) => {
    const assert: typeof import('node:assert/strict') = (await import('node:assert/strict')).default
    init()
    const data = JSON.parse(request)
    assert.deepEqual(data, expected)
    assert.match(system, /go on with its list/)
    assert.match(system, /brief\.working .* no entry and no case for them again/)
    assert.match(system, /accepted the bugs in decisions/)
    assert.doesNotMatch(system, /do not search afresh/)
    assert.doesNotMatch(system, /Repair totals|storage|items.length|lent|spring/)
    const common = { version: 1, as: 'Vic', surface: 'page', setup: 'Two in storage', action: 'Open inventory',
      sources: [{ from: 'request', words: data.request }] }
    const entries = [
      { ...common, id: 'total', as: 'Kim', says: data.brief.related[0] },
      { ...common, id: 'stored', says: data.brief.untried[0] },
    ]
    const reply = await call('promises', { entries, exclusions: [] }, 'list')
    const ids = JSON.parse(reply.content[0]!.text!)
    const check = (id: string, term: string, equals: string, path: string) => call('expect', { recording: {
      version: 1, expectation: ids[id], ifBroken: term + ' is wrong.', steps: [],
      readings: { count: { as: common.as, path, term } }, checks: [{ id, reading: 'count', equals }],
    } }, id)
    const total = await check('total', 'Total', '3', '/inventory')
    const { leads } = JSON.parse(total.content[0]!.text!)
    const next = await check('stored', 'In storage', '2', leads[0].path)
    assert.equal(next.content[0]!.text, 'Expected 2, read 0.')
    finish()
  }, { people: job.people, request, messages, diff: job.diff, readme: job.readme, brief, decisions })
  vi.stubEnv('PATH', fake.PATH)
  const cases: Extract<ToolCall, { name: 'expect' }>['input'][] = []
  const result = await run(job, ({ name, input }) => {
    if (name === 'promises') return { text: JSON.stringify({ total: 'e7', stored: 'e8' }) }
    if (name === 'expect') cases.push(input)
    return { text: cases.length === 1 ? JSON.stringify({ actual: '3', leads: [{ path: '/rooms/other' }] }) : 'Expected 2, read 0.' }
  })
  expect(result).not.toHaveProperty('reason')
  expect(result.accepted).toEqual(['list', 'total', 'stored'])
  expect(cases).toMatchObject([
    { recording: { expectation: 'e7', readings: { count: { term: 'Total' } } } },
    { recording: { expectation: 'e8', readings: { count: { path: '/rooms/other', term: 'In storage' } } } },
  ])
})

test('another session takes up only what is left and names the check that it corrects', async () => {
  const { sources, ...open } = { ...entry, id: 'e4' }
  const remaining: Discovery['remaining'] = {
    promises: [{ ...open, sources: [], checks: [{ id: 'c9', because: 'The file was read before it was ready.' }] }],
    missed: [{ from: 'message', words: 'Share the instrument query.' }], because: 'The rack uses it too.',
  }
  await using fake = await fakeClaude(async ({ init, system, request, call, finish }) => {
    const assert: typeof import('node:assert/strict') = (await import('node:assert/strict')).default
    init()
    const { remaining, people } = JSON.parse(request)
    assert.match(system, /do not search afresh/)
    assert.doesNotMatch(system, /go on with its list|instrument/)
    const [{ checks, ...known }] = remaining.promises
    const missed = { ...known, id: 'rack', surface: 'page', action: 'Open rack', says: remaining.missed[0].words, sources: remaining.missed }
    const reply = await call('promises', { entries: [known, missed], exclusions: [] }, 'left')
    await call('expect', { recording: {
      version: 1, expectation: JSON.parse(reply.content[0]!.text!).e4, ifBroken: 'The file is incomplete.', steps: [],
      readings: { rows: { as: people[1], path: '/inventory', column: 'Name' } },
      checks: [{ id: 'all', reading: 'rows', equals: ['Horn', 'Drum'], replaces: checks[0].id }],
    } }, 'again')
    finish()
  })
  vi.stubEnv('PATH', fake.PATH)
  const calls: ToolCall[] = []
  const result = await run({ ...inventory, remaining }, call => {
    calls.push(call)
    return { text: JSON.stringify({ e4: 'e4', rack: 'e5' }) }
  })
  expect(result).not.toHaveProperty('reason')
  expect(calls).toMatchObject([
    { input: { entries: [{ ...open, sources: [] }, { action: 'Open rack' }] } },
    { input: { recording: { expectation: 'e4', checks: [{ replaces: 'c9' }] } } },
  ])
})

test('a limit preserves the accepted list and cannot finish a search', async () => {
  await using fake = await fakeClaude(async ({ init, call, finish }, list) => {
    init()
    await call('promises', list, 'list')
    finish(undefined, { is_error: true, terminal_reason: 'rate_limit' })
  }, list)
  vi.stubEnv('PATH', fake.PATH)
  expect(await run(inventory, () => ({ text: 'e1' }))).toMatchObject({ accepted: ['list'], reason: 'limit' })
})

test('cancellation stops a visit without repeating or losing the list', async () => {
  await using fake = await fakeClaude(async ({ init, call, finish }, list) => {
    init()
    await call('promises', list, 'list')
    await call('begin', { build: 'after' }, 'visit')
    finish()
  }, list)
  vi.stubEnv('PATH', fake.PATH)
  const stop = new AbortController()
  const calls: ToolCall[] = []
  const result = run(inventory, call => {
    calls.push(call)
    if (call.name === 'begin') stop.abort(new Error('Stopped during the visit.'))
    return { text: 'e1' }
  }, stop.signal)
  await expect(result).rejects.toThrow('Stopped during the visit.')
  expect(calls.map(c => c.name)).toEqual(['promises', 'begin'])
  expect(calls[0]?.input).toEqual(list)
})
