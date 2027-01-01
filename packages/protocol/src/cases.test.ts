import { expect, test } from 'vitest'
import { z } from 'zod'
import { explain, Input } from './base.ts'
import {
  Asked, bindings, Check, Expectation, FormFields, parseAsked, Proposal, Read, Recording, recordingFor, recordingProblem, Source, Step,
} from './cases.ts'

const input = {
  version: 1, before: 'first', after: 'second', message: '',
  recipe: {
    image: 'node:24', start: ['node', 'photos.mjs', '{port}', '{data}'], ready: 'Listening',
    people: { Kai: '/login/k', Len: '/login/l' },
    startData: { 'Dunes {raw}': '17' },
  },
}
const source = { from: 'before', file: 'guide/use.md', line: 8, through: 10, words: 'A print lists its colours.' }
const expectation = { version: 1, id: 'colours', says: 'The list includes both inks.', sources: [source] }
const open = { as: 'Kai', do: 'open', path: '/photos/{photo}' } satisfies Step
const click = {
  as: 'Kai', do: 'click', role: 'button', name: 'Print {photo.name}', in: { heading: 'Prints', record: '{photo.name}' },
  deciding: true, makes: { name: 'print', key: 'Batch', where: { Printer: 'Studio', Photo: '{photo.name}' } },
} satisfies Step
const wait = { as: 'Kai', do: 'wait', row: '{print}', column: 'State', is: 'Sent', fail: 'Cancelled' } satisfies Step
const file = { as: 'Kai', file: '{print}', link: 'Ink list', column: ['Ink', 'Code'] } satisfies Read
const inks = { id: 'inks', reading: 'batch', equals: [['Red | Blue', 'B'], ['Purple', 'P']] }
const recording = {
  version: 1, expectation: 'colours', ifBroken: 'The print omits an ink',
  values: { photo: { startData: 'Dunes {raw}' } },
  steps: [open, click, wait], readings: { batch: file }, checks: [inks],
} satisfies Recording
const asked = { ...input, cases: [{ expectation, recording }] }

test('without cases the whole startup recipe still applies', () => {
  expect(Asked.parse(input)).toEqual({ ...Input.parse(input), cases: [], accessibility: 'warning', decisions: [] })
  const repair = {
    ...input, earlier: '../../runs/18', request: '  Keep {notes}.\r\n', accessibility: 'error',
    decisions: [{ title: 'A pale print', words: '\nWe chose a lighter blue. ' }],
  }
  expect(parseAsked(JSON.stringify(repair))).toMatchObject(repair)
  expect(Asked.safeParse({ ...input, decisions: repair.decisions }).success).toBe(false)
  expect(Asked.safeParse({ ...repair, decisions: [...repair.decisions, ...repair.decisions] }).success).toBe(false)
})

test('the builds can lie anywhere, given from the folder of this file', () => {
  const elsewhere = { ...input, before: '../darkroom-old', after: '../../darkroom' }
  expect(parseAsked(JSON.stringify(elsewhere))).toMatchObject(elsewhere)
  expect(Asked.safeParse({ ...input, before: '/srv/darkroom' }).success).toBe(false)
  expect(Asked.safeParse({ ...input, before: 'file:///srv/darkroom' }).success).toBe(false)
  expect(Asked.safeParse({ ...input, after: 'new\0folder' }).success).toBe(false)
})

test('duplicate JSON keys are caught before the second spelling can replace the first', () => {
  const text = JSON.stringify({ ...asked, request: '{"a":1,"a":2}' })
  expect(parseAsked(text).request).toBe('{"a":1,"a":2}')
  const duplicate = text.replace('"Kai":', '"K\\u0061i":"/other","Kai":')
  expect(() => parseAsked(duplicate)).toThrow('Duplicate key “Kai”')
})

test('a nested typo names the field and the exact step', () => {
  const value = structuredClone(asked)
  Object.assign(value.cases[0]!.recording.steps[1]!, { in: { heading: 'Prints', recrod: 'Photo' } })
  const result = Asked.safeParse(value)
  expect(explain(result.error!)).toContain('recrod')
  expect(explain(result.error!)).toContain('cases[0].recording.steps[1].in')
  expect(() => Read.parse({ ...file, label: '2 inks' })).toThrow('label')
  expect(() => Check.parse({ ...inks, says: 'Red' })).toThrow('one comparison')
})

test('only the created row in this attempt supplies the key, regardless of the current link label', () => {
  const { cases, recipe } = parseAsked(JSON.stringify(asked))
  const sequence = cases[0]!.recording
  const a = bindings(sequence, recipe.startData)
  const b = bindings(sequence, recipe.startData)
  expect(a.step(open)).toEqual({ ...open, path: '/photos/17' })
  expect(a.step(click)).toMatchObject({
    name: 'Print Dunes {raw}', in: { record: 'Dunes {raw}' }, makes: { where: { Photo: 'Dunes {raw}' } },
  })
  expect(() => a.step(wait)).toThrow('{print}')
  a.record(click, { outcome: 'unknown', made: { print: '21' } })
  a.record(click, { outcome: 'not sent' })
  expect(() => a.read(file)).toThrow('{print}')
  expect(() => a.record(click, { outcome: 'done' })).toThrow('one new key')
  expect(() => a.record(click, { outcome: 'done', made: { print: '21', other: '22' } })).toThrow('one new key')
  expect(() => a.record(click, { outcome: 'done', made: { other: '21' } })).toThrow('one new key')
  a.record(click, { outcome: 'done', made: { print: '22' } })
  expect(a.step(wait)).toEqual({ ...wait, row: '22' })
  expect(a.read(file)).toEqual({ ...file, file: '22' })
  expect(() => b.read(file)).toThrow('{print}')
  b.record(click, { outcome: 'done', made: { print: '23' } })
  expect(b.read(file)).toEqual({ ...file, file: '23' })
  expect(() => a.record(click, { outcome: 'done', made: { print: '24' } })).toThrow('Duplicate binding')
  expect(a.read(file)).toEqual({ ...file, file: '22' })
  expect(sequence).toEqual(recording)
})

test('a check wants the key that its own attempt created, and other braces stay as they are', () => {
  const [batch, line] = Recording.parse({
    ...recording, checks: [{ ...inks, equals: [['{ink}', '{print}'], ['{photo.name}', 'P']] }, { id: 'line', reading: 'batch', says: 'of {print}' }],
  }).checks
  const attempt = bindings(recording, input.recipe.startData)
  expect(() => attempt.expected(batch!)).toThrow('No value for {print}')
  attempt.record(click, { outcome: 'done', made: { print: '22' } })
  expect(attempt.expected(batch!)).toEqual([['{ink}', '22'], ['Dunes {raw}', 'P']])
  expect(attempt.expected(line!)).toBe('of 22')
  expect(attempt.expected(inks)).toBeUndefined()
})

test('somebody else, or the same person in a new tab, can open the list and download the created file', () => {
  for (const reader of [{ as: 'Len' }, { as: 'Kai', tab: 'fresh' }]) {
    const read = { ...file, ...reader, path: '/photos/{photo}/prints' }
    const sequence = recordingFor(Asked.parse(input).recipe).parse({ ...recording, readings: { batch: read } })
    const attempt = bindings(sequence, input.recipe.startData)
    expect(() => attempt.read(read)).toThrow('{print}')
    attempt.record(click, { outcome: 'done', made: { print: '22' } })
    expect(attempt.read(read)).toEqual({ ...read, path: '/photos/17/prints', file: '22' })
  }
  expect(() => Recording.parse({ ...recording, readings: { batch: { ...file, as: 'Len' } } })).toThrow('as Len first')
})

test('a file gives the cells of its columns or the names of all of them, never both', () => {
  const { column, ...rest } = file
  const names = { ...rest, header: true }
  const readings = { batch: names }
  const checks = [{ ...inks, equals: ['Ink', 'Code'], inOrder: true }]
  expect(Recording.parse({ ...recording, readings, checks })).toMatchObject({ readings, checks })
  for (const batch of [{ ...names, column }, { ...names, header: false }, { ...names, in: { record: 'Purple' } }, { as: 'Kai', header: true }]) {
    expect(Recording.safeParse({ ...recording, readings: { batch }, checks }).success).toBe(false)
  }
})

test('a visit that learns its steps one by one also types the key it created', () => {
  const visit = bindings({ steps: [] }, input.recipe.startData)
  const search = { as: 'Kai', do: 'type', role: 'searchbox', name: 'Batch', text: '{print} of {total}' } satisfies Step
  expect(visit.step(search)).toEqual(search)
  visit.record(click, { outcome: 'done', made: { print: '22' } })
  expect(visit.step(search)).toEqual({ ...search, text: '22 of {total}' })
  expect(() => visit.step({ ...search, text: '{print.name}' })).toThrow('{print.name}')
  const request = { as: 'Kai', do: 'request', method: 'POST', path: '/orders', body: { batch: '{print.name}' } } satisfies Step
  expect(() => visit.step(request)).toThrow('{print.name}')
})

test('two creations with the same filter leave both rows addressable by key', () => {
  const later = { ...click, deciding: undefined, makes: { ...click.makes, name: 'proof' } }
  const sequence = Recording.parse({ ...recording, steps: [open, click, later, wait] })
  const attempt = bindings(sequence, input.recipe.startData)
  attempt.record(click, { outcome: 'done', made: { print: '16' } })
  attempt.record(later, { outcome: 'done', made: { proof: '17' } })
  expect(attempt.step(wait)).toEqual({ ...wait, row: '16' })
  expect(attempt.read(file)).toEqual({ ...file, file: '16' })
  expect(attempt.read({ ...file, file: '{proof}' })).toEqual({ ...file, file: '17' })
})

test('request values keep their types and only declared names in the submitted text are expanded', () => {
  const body = { title: 'Photo {photo}', note: '{greeting}\r\n{a + b}', copies: 2, options: [true, null, { label: '{photo.name}' }] }
  const request = { as: 'Len', do: 'request', method: 'PATCH', path: '/api/{photo}', body, result: 'saved' } satisfies Step
  const data = {
    ...recording, steps: [request],
    readings: {
      status: { as: 'Len', result: 'saved', field: 'status' },
      copy: { as: 'Len', result: 'saved', field: 'body', pointer: '/sheets/0/a~1b~0' },
      note: { as: 'Kai', path: '/photos/{photo}', term: 'Note' },
    },
    checks: [
      { id: 'sent', reading: 'status', equals: '200', kind: 'number', given: true },
      { id: 'stored', reading: 'copy', equals: { ink: null, supply: ['9007199254740993'] } },
      { id: 'note', reading: 'note', says: body.note },
    ],
  }
  const proposal = recordingFor(Asked.parse(input).recipe)
  expect(proposal.parse(data)).toEqual(data)
  const attempt = bindings(data, input.recipe.startData)
  expect(attempt.step(request)).toEqual({
    ...request, path: '/api/17', body: { ...body, title: 'Photo 17', options: [true, null, { label: 'Dunes {raw}' }] },
  })
  expect(attempt.step({ as: 'Len', do: 'type', role: 'textbox', name: 'Note', text: body.note })).toMatchObject({ text: body.note })
  expect(() => proposal.parse({ ...data, steps: [] })).toThrow('saved')
  expect(() => proposal.parse({ ...data, steps: [request, request] })).toThrow('Duplicate result')
  expect(() => proposal.parse({ ...data, steps: [{ ...request, as: 'Kai' }] })).toThrow('No earlier result')
  expect(() => proposal.parse({ ...data, steps: [{ ...open, as: 'Len', result: 'saved' }] })).toThrow('no status')
})

test('request numbers survive binding and replacing a step without changing strings or objects', () => {
  const body = '{"photo":"{photo}","ink":[9012345678901234567,9012345678901234568,-0.1234567890123456789,1e-500,1e500],' +
    '"other":[9007199254740991,0.125,"9012345678901234567",{"rawJSON":"123"},true,null]}'
  const step = { body: null, as: 'Kai', do: 'request', method: 'POST', path: '/prints', result: 'posted' }
  const trial = {
    ...recording, steps: [step], control: { number: 1, step },
    readings: { batch: { as: 'Kai', result: 'posted', field: 'body' } },
  }
  const text = JSON.stringify({ ...input, cases: [{ expectation, recording: trial }] })
    .replace('"body":null', '"body":' + body).replace('"body":null', '"body":-9012345678901234567')
  const original = parseAsked(text)
  const copy = parseAsked(JSON.stringify(original))
  for (const { cases, recipe } of [original, copy]) {
    const { recording } = cases[0]!
    const visit = bindings(recording, recipe.startData)
    const posted = visit.step(recording.steps[0]!)
    expect(JSON.stringify(posted.do === 'request' && posted.body)).toBe(body.replace('{photo}', '17'))
    const { control } = recording
    expect(JSON.stringify(control && 'step' in control && control.step.do === 'request' && control.step.body)).toBe('-9012345678901234567')
  }
})

test('without the original JSON an unsafe request number is refused at its field without quoting it', () => {
  const step = { as: 'Kai', do: 'request', method: 'POST', path: '/prints', body: { jobs: [{ pin: 2 ** 60 }] } }
  const result = Step.safeParse(step)
  expect(result.success).toBe(false)
  const problem = explain(result.error!)
  expect(problem).toMatch(/body.*jobs.*0.*pin/)
  expect(problem).toContain('lose digits')
  expect(problem).not.toContain(String(2 ** 60))
})

test('a scoped absence uses the same tab, a positive setup check and a different person as the control', () => {
  const who = { as: 'visitor', tab: 'preview' }
  const status = { ...who, role: 'status' }
  const page = {
    ...recording, data: 'empty', people: { Len: { javaScript: false } },
    steps: [
      { ...who, do: 'open', path: '/prints' }, { do: 'restart' }, { do: 'update' },
      { ...who, do: 'wait', reading: status, is: 'Available' },
    ],
    readings: {
      current: status,
      tools: { ...who, role: 'button', in: { heading: 'Changes' }, all: true },
      cancel: { ...who, role: 'button', name: 'Cancel', in: { heading: 'Changes' } },
    },
    checks: [
      { id: 'shown', reading: 'current', equals: 'Available', given: true },
      { id: 'missing', reading: 'cancel', gone: true },
      { id: 'all', reading: 'tools', equals: [], inOrder: true },
    ],
    control: { as: { visitor: 'Len' } },
  }
  const schema = recordingFor(Asked.parse(input).recipe)
  expect(schema.parse(page)).toEqual(page)
  for (const as of [{ visitor: 'visitor' }, { visitor: 'Pat' }, { Kai: 'Len' }, { Kai: 'visitor', Len: 'Kai' }]) {
    expect(schema.safeParse({ ...page, control: { as } }).success).toBe(false)
  }
  expect(() => schema.parse({ ...page, people: { Pat: { javaScript: false } } }))
    .toThrow('Unknown person “Pat”. Add “Pat” and their sign-in path to recipe.people.')
  expect(() => schema.parse({ ...page, steps: page.steps.slice(1) })).toThrow('preview')
})

test('replacing a step must leave the whole recording playable', () => {
  const alternate = { ...click, name: 'Proof {photo.name}', deciding: undefined }
  const control = { number: 2, step: alternate }
  expect(Recording.parse({ ...recording, control }).control).toEqual(control)
  expect(() => Recording.parse({ ...recording, control: { ...control, number: 1 } })).toThrow('Open tab')
  expect(() => Recording.parse({ ...recording, control: { ...control, number: 7 } })).toThrow('Replace one of the steps')
  expect(Recording.safeParse({ ...recording, steps: [open], control: { number: -2, step: open } }).success).toBe(false)
  expect(() => Recording.parse({ ...recording, control: { number: 2, step: open } })).toThrow('{print}')
  // The name would otherwise stay in the check as plain text, and the control would fail for that reason alone.
  const shown = { ...recording, steps: [open, click], readings: { page: { as: 'Kai', lines: true } }, checks: [{ id: 'shown', reading: 'page', says: '{print}' }] }
  expect(Recording.parse(shown).checks).toEqual(shown.checks)
  expect(() => Recording.parse({ ...shown, control: { number: 2, step: open } })).toThrow('{print}')
  expect(() => Recording.parse({ ...recording, control: { number: 2, step: { ...alternate, as: 'Len' } } })).toThrow('Len')
})

test('another person can take an earlier step in the control, and then reads its reply', () => {
  const save = { as: 'Kai', do: 'request', method: 'PUT', path: '/photos/{photo}', result: 'saved' } as const
  const replaced = {
    ...recording, steps: [save, { ...save, path: '/covers/{photo}', result: 'cover', deciding: true }],
    readings: { batch: { as: 'Kai', result: 'saved', field: 'status' } }, checks: [{ id: 'saved', reading: 'batch', equals: '200' }],
    control: { number: 1, step: { ...save, as: 'Len' } },
  }
  expect(Recording.parse(replaced).control).toEqual(replaced.control)
  const recipe = { ...Asked.parse(input).recipe, people: { Kai: '/login/k' } }
  expect(() => recordingFor(recipe).parse(replaced)).toThrow('Add “Len” and their sign-in path to recipe.people.')
  expect(() => Recording.parse({ ...replaced, control: { number: 1, step: { ...save, result: 'other' } } })).toThrow('saved')
  expect(() => Recording.parse({ ...replaced, control: undefined, steps: [{ ...save, as: 'Len' }] })).toThrow('saved')
  // The control reads the same misspelled name as Len, which needs no second correction.
  const misread = { ...replaced, readings: { batch: { ...replaced.readings.batch, result: 'svaed' } } }
  expect(explain(Recording.safeParse(misread).error!)).toBe('✖ No earlier result “svaed”. Use “saved” or “cover”\n  → at readings.batch.result')
})

test('a result that a step and its replacement name differently is corrected on the step, not where it is read', () => {
  const back = { as: 'Kai', do: 'back', result: 'returned' }
  const anew = { ...open, result: 'returned' }
  const place = { as: 'Kai', result: 'returned', field: 'scrollAfter' }
  const until = { as: 'Kai', do: 'wait', reading: place, is: '600' }
  const returning = {
    ...recording, steps: [open, back, until], readings: { place }, checks: [{ id: 'kept', reading: 'place', equals: '600' }],
    control: { number: 2, step: anew },
  }
  const problem = (changes: object) => explain(Recording.safeParse({ ...returning, ...changes }).error!)
  expect(Recording.parse(returning)).toEqual(returning)
  for (const result of ['retruned', undefined]) {
    const both = '✖ Write "result": "returned" on both the step and its replacement\n  → at '
    expect(problem({ steps: [open, { ...back, result }, until] })).toBe(both + 'steps[1].result')
    expect(problem({ control: { number: 2, step: { ...anew, result } } })).toBe(both + 'control.step.result')
  }
  // The same name would not help a wait that comes too early, or a step that has no such result.
  expect(problem({ steps: [open, until, back], control: { number: 3, step: anew } })).toContain('→ at steps[1].reading.result')
  const list = { as: 'Kai', do: 'request', method: 'GET', path: '/photos', result: 'list' }
  expect(problem({ steps: [open, back], readings: { place: { as: 'Kai', result: 'list', field: 'body' } }, control: { number: 2, step: list } }))
    .toContain('→ at readings.place.result')
})

test('a replay names everybody whom the recipe lacks, each of them once', () => {
  const { recipe } = Asked.parse(input)
  const shared: Recording = {
    ...recording, steps: [open, click, wait, { ...open, as: 'Len' }],
    control: { number: 2, step: { ...click, name: 'Proof {photo.name}', deciding: undefined } },
  }
  expect(recordingProblem(shared, recipe)).toBeUndefined()
  expect(recordingProblem(shared, { ...recipe, people: {} })).toEqual({
    details: 'Unknown person “Kai”\nUnknown person “Len”',
    remedy: 'Add “Kai” and their sign-in path to recipe.people.\nAdd “Len” and their sign-in path to recipe.people.',
  })
})

test('a replay asks for each missing starting value once', () => {
  const { recipe } = Asked.parse(input)
  const values = { ...recording.values, copy: recording.values.photo, album: { startData: 'Summer' } }
  expect(recordingProblem({ ...recording, values }, { ...recipe, startData: {} })).toEqual({
    details: 'Unknown startData entry “Dunes {raw}”\nUnknown startData entry “Summer”',
    remedy: 'Add “Dunes {raw}” and its value to recipe.startData.\nAdd “Summer” and its value to recipe.startData.',
  })
})

test('a missing starting value does not hide the people in a step and its control', () => {
  const { recipe } = Asked.parse(input)
  const shared = { ...recording, control: { as: { Kai: 'Len' } } }
  const problem = recordingProblem(shared, { ...recipe, people: {}, startData: {} })
  expect(problem?.details).toContain('Dunes {raw}')
  expect(problem?.remedy).toContain('Add “Dunes {raw}” and its value to recipe.startData.')
  expect(problem?.remedy).toContain('Add “Kai” and their sign-in path to recipe.people.')
  expect(problem?.remedy).toContain('Add “Len” and their sign-in path to recipe.people.')
  expect(() => bindings(shared, {})).toThrow('Dunes {raw}')
})

test('only the runner assigns authority and verifies human decisions', () => {
  const claim = { ...expectation, sources: [], loss: true, surface: 'api', as: 'Len', setup: '', action: 'Save an image' }
  expect(Proposal.parse(claim)).toEqual(claim)
  for (const extra of [{ basis: 'current' }, { writtenBy: 'hand' }, { answer: 'works' }, { decisions: [] }]) {
    expect(Proposal.safeParse({ ...claim, ...extra }).success).toBe(false)
    expect(Expectation.safeParse({ ...expectation, ...extra }).success).toBe(false)
    expect(Recording.safeParse({ ...recording, ...extra }).success).toBe(false)
  }
  const madeWith = { 'playwright-core': '1.4', chromium: '86' }
  expect(Recording.parse({ ...recording, madeWith }).madeWith).toEqual(madeWith)
  const session = recordingFor(Asked.parse(input).recipe)
  expect(session.safeParse({ ...recording, madeWith }).success).toBe(false)
  const replacement = { ...recording, checks: [{ ...inks, replaces: 'prior' }] }
  expect(session.parse(replacement)).toEqual(replacement)
  expect(Asked.safeParse({ ...input, cases: [{ expectation, recording: replacement }] }).success).toBe(false)
  expect(z.toJSONSchema(session, { io: 'input', target: 'draft-7' })).toMatchObject({ additionalProperties: false })
})

test('sources keep their location and only name available inputs', () => {
  const request = 'Always retain the last copy.'
  const from = (from: string) => ({
    ...input, cases: [{ expectation: { ...expectation, sources: [{ from, words: request }] }, recording }],
  })
  expect(Asked.parse({ ...from('request'), request }).request).toBe(request)
  expect(() => Asked.parse(from('request'))).toThrow('No request')
  expect(() => Asked.parse(from('fix'))).toThrow('No fix')
  expect(() => Asked.parse(from('message'))).toThrow('No message')
  expect(Source.parse({ from: 'page', build: 'before', observation: 'visit', words: request })).toMatchObject({ observation: 'visit' })
  expect(Source.safeParse({ from: 'page', build: 'before', words: request }).success).toBe(false)
  for (const changed of [{ line: 0 }, { through: 2 }, { file: '/index' }, { file: 'docs/../other' }, { words: '' }]) {
    expect(Source.safeParse({ ...source, ...changed }).success).toBe(false)
  }
})

test('IDs and references belong to this input', () => {
  const first = { expectation, recording }
  const second = { expectation: { ...expectation, id: 'more' }, recording: { ...recording, expectation: 'more' } }
  const parse = (...cases: object[]) => explain(Asked.safeParse({ ...input, cases }).error!)
  expect(parse(first, first)).toContain('Duplicate ID “colours”. Give each expectation and each check its own\n  → at cases[1].expectation.id')
  expect(parse(first, second)).toContain('Duplicate ID “inks”. Give each expectation and each check its own\n  → at cases[1].recording.checks[0].id')
  const shared = { ...second, recording: { ...second.recording, checks: [{ ...inks, id: 'colours' }] } }
  expect(parse(first, shared)).toContain('Duplicate ID “colours”')
  expect(() => Asked.parse({ ...input, cases: [{ expectation, recording: second.recording }] })).toThrow('colours')
  expect(() => Asked.parse({ ...input, recipe: { ...input.recipe, people: { visitor: '/login' } } })).toThrow('visitor')
  expect(() => Asked.parse({ ...asked, recipe: { ...input.recipe, people: {} } }))
    .toThrow('Add “Kai” and their sign-in path to recipe.people.')
  expect(() => Asked.parse({ ...asked, recipe: { ...input.recipe, startData: {} } }))
    .toThrow('Add “Dunes {raw}” and its value to recipe.startData.')
})

test.each([
  ['a late binding', { steps: [open, wait, click] }, '{print}'],
  ['a misspelled value', { steps: [{ ...open, path: '/{foto}' }, click, wait] }, '{foto}'],
  ['a guess at a row number', { readings: { batch: { ...file, file: '44' } } }, '44'],
  ['a different tab', { readings: { batch: { ...file, tab: 'other' } } }, 'other'],
  ['a second creation with the same key', { steps: [open, click, { ...click, deciding: undefined }] }, 'Duplicate binding'],
  ['two deciding steps', { steps: [{ ...open, deciding: true }, click] }, 'deciding'],
  ['a second update', { steps: [...recording.steps, { do: 'update' }, { do: 'update' }] }, 'once'],
  ['an invented read', { checks: [{ ...inks, reading: 'toString' }] }, 'toString'],
  ['a repeated ID', { checks: [inks, inks] }, 'Duplicate ID “inks”'],
  ['only setup', { checks: [{ ...inks, given: true }] }, 'effect'],
  ['merged cells', { checks: [{ ...inks, equals: ['Red | Blue | B', 'Purple | P'] }] }, 'cell'],
  ['a name that a created key lacks', { checks: [{ ...inks, equals: [['Red', '{print.name}']] }] }, '{print.name}'],
  ['an absence with nothing around it', { checks: [{ id: 'none', reading: 'batch', gone: true }] }, 'heading or record around it'],
  ['a misspelled value in a check', { checks: [{ id: 'inks', reading: 'batch', says: 'of {photo.nmae}' }] }, '{photo.nmae}'],
  ['a title with no words', { ifBroken: ' ' }, 'ifBroken'],
])('rejects %s', (_name, changes, error) => {
  expect(() => Recording.parse({ ...recording, ...changes })).toThrow(error)
})

test('the cells of one row are compared in the order of their columns', () => {
  const readings = { batch: { ...file, in: { record: 'Purple' } } }
  const row = { ...inks, equals: ['Purple', 'P'] }
  const checks = [{ ...row, inOrder: true }]
  expect(() => Recording.parse({ ...recording, readings, checks: [row] })).toThrow('Set inOrder')
  expect(Recording.parse({ ...recording, readings, checks }).checks).toEqual(checks)
  const single = { ...recording, readings: { batch: { ...readings.batch, column: 'Code' } }, checks: [{ ...inks, equals: 'P' }] }
  expect(Recording.parse(single)).toEqual(single)
})

test('an action cannot see another tab’s result or one that has yet to happen', () => {
  const done = { as: 'Kai', result: 'pressed', field: 'loaded' }
  const until = { as: 'Kai', do: 'wait', reading: done, is: 'true' }
  const press = { as: 'Kai', do: 'press', key: 'Enter', result: 'pressed' }
  const play = (steps: unknown[]) => Recording.parse({ ...recording, steps: [open, ...steps, click, wait] })
  expect(() => play([until, press])).toThrow('pressed')
  expect(() => play([{ ...open, tab: 'next' }, { ...press, tab: 'next' }, until])).toThrow('pressed')
  expect(play([press, until]).steps).toContainEqual(until)
})

test.each(['https://elsewhere.test/', '//elsewhere.test/', '/\\outside', '/a/../other', '/%2E./x', '/\n/b'])(
  'rejects %j as an app path', (path) => {
    expect(Step.safeParse({ ...open, path }).success).toBe(false)
    expect(Step.safeParse({ as: 'Kai', do: 'request', method: 'POST', path }).success).toBe(false)
    expect(Read.safeParse({ as: 'Kai', path, lines: true }).success).toBe(false)
    expect(Asked.safeParse({ ...input, recipe: { ...input.recipe, people: { Kai: path } } }).success).toBe(false)
  },
)

test('check the path again after binding seed data and newly created keys', () => {
  const recipe = { ...input.recipe, startData: { 'Dunes {raw}': '../bad' } }
  expect(Asked.safeParse({ ...asked, recipe }).success).toBe(false)
  const attempt = bindings(recording, input.recipe.startData)
  attempt.record(click, { outcome: 'done', made: { print: '/outside' } })
  expect(() => attempt.step({ ...open, path: '/{print}' })).toThrow('single /')
  expect(() => attempt.read({ as: 'Kai', path: '/{print}', lines: true })).toThrow('single /')
})

test('a request sends the fields of a form by their names', () => {
  const request = { as: 'Len', do: 'request', method: 'POST', path: '/photos/{photo}/prints', form: true, body: { ink: '{photo.name}', copies: 101 } } satisfies Step
  expect(bindings({ values: recording.values, steps: [request] }, input.recipe.startData).step(request))
    .toEqual({ ...request, path: '/photos/17/prints', body: { ink: 'Dunes {raw}', copies: 101 } })
  const batch = JSON.rawJSON('9012345678901234567')
  expect(FormFields.parse({ batch })).toEqual({ batch: batch.rawJSON })
  expect(FormFields.safeParse(batch).success).toBe(false)
  for (const body of [undefined, null, 'copies=101', ['101'], batch, { copies: null }, { copies: { black: '1' } }]) {
    expect(Step.safeParse({ ...request, body }).error?.message).toContain('Give each field of the form')
  }
})

test('each reading or check asks for one thing', () => {
  for (const change of [{ name: undefined }, { role: '' }, { in: {} }, { makes: { ...click.makes, test: 'yes' } }]) {
    expect(Step.safeParse({ ...click, ...change }).success).toBe(false)
  }
  const status = { as: 'Kai', role: 'status' }
  expect(Step.safeParse({ ...wait, reading: status }).success).toBe(false)
  expect(Step.safeParse({ as: 'Kai', do: 'restart' }).success).toBe(false)
  expect(Read.safeParse({ ...status, lines: true }).success).toBe(false)
  expect(Read.safeParse({ ...file, column: ['Ink', 'Ink'] }).success).toBe(false)
  expect(Read.safeParse({ as: 'Kai', result: 'moved', field: 'status', pointer: '/a' }).success).toBe(false)
  expect(Read.safeParse({ as: 'Kai', result: 'moved', field: 'body', pointer: 'a.b()' }).success).toBe(false)
  expect(Read.parse({ ...status, field: 'clickable' })).toHaveProperty('field', 'clickable')
  for (const change of [{ equals: undefined }, { equals: 3 }, { equals: [true] }, { says: 'Red' }, { gone: true }]) {
    expect(Check.safeParse({ ...inks, ...change }).success).toBe(false)
  }
})
