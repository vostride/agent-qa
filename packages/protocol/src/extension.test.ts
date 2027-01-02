import { expect, test } from 'vitest'
import { explain } from './base.ts'
import { bindings, Example, Read, readingStep, Recording, Step, type Expected } from './cases.ts'
import { exec, load, log, quiet, read, start, step } from './extension.ts'
import { read as browserRead, step as browserStep } from './worker.ts'

const action = { as: 'visitor', do: 'counter add', with: { label: '{name}' } } as const
const selector = { as: 'visitor', read: 'counter total', with: { label: '{name}' } } as const

test('a step, its control and a reading need no page and keep their exact inputs', () => {
  const sample = Example.parse({
    steps: [action], control: { number: 1, step: { ...action, do: 'counter skip' } },
    readings: { count: selector }, checks: [{ id: 'total', reading: 'count', equals: '1' }],
  })
  const recording = Recording.parse({
    ...sample, version: 1, expectation: 'added', ifBroken: 'The total is wrong', values: { name: { startData: 'item' } },
  })
  const expand = bindings(recording, { item: 'Bread' })
  expect(expand.step(action)).toEqual(action)
  expect(expand.read(selector)).toEqual(selector)
})

const counted = {
  version: 1, expectation: 'added', ifBroken: 'The total is wrong', steps: [action], readings: { count: selector },
  checks: [{ id: 'total', reading: 'count', equals: '1' }],
} satisfies Recording

test('a check of an extension compares text and refuses another type', () => {
  expect(Recording.safeParse(counted).success).toBe(true)
  const typed = Recording.safeParse({ ...counted, checks: [{ ...counted.checks[0], kind: 'number' }] })
  expect(explain(typed.error!)).toContain('Leave out kind')
  const absent = Recording.safeParse({ ...counted, checks: [{ id: 'total', reading: 'count', gone: true }] })
  expect(explain(absent.error!)).toContain('For an empty list write "equals": []\n  → at checks[0].gone')
})

const both = [{ Size: 'small', Colour: 'red' }, ['large', '']]

test.each<[string, string | string[] | undefined, Expected]>([
  ['one value', undefined, '7'],
  ['a list of values', undefined, ['7', '']],
  ['nothing', undefined, []],
  ['whole rows by name or in the order of the answer', undefined, both],
  ['several columns by name or in their order', ['Size', 'Colour'], both],
  ['one column', 'Size', ['small', { Size: 'large' }]],
  ['a list with one column', ['Size'], [{ Size: 'small' }, 'large']],
  ['no rows', ['Size', 'Colour'], []],
])('a check can expect %s', (_, column, equals) => {
  const recording = { ...counted, readings: { count: { ...selector, column } }, checks: [{ id: 'total', reading: 'count', equals }] }
  expect(Recording.parse(recording)).toEqual(recording)
})

const whole = 'Write one text, a list of texts or a list of rows such as [{"Title":"…"}] or [["…"]]. Every cell is text, and an empty one is ""'
const sizes = 'Write a list of rows such as [{"Size":"…"}] or ["…"]. Every cell'
const pairs = 'Write a list of rows such as [{"Size":"…","Colour":"…"}] or [["…","…"]]. Every cell'

test.each<[string, string | string[] | undefined, Expected, string]>([
  ['an empty value', undefined, null, whole],
  ['a row without its list', undefined, { Size: 'small' }, whole],
  ['an empty cell', undefined, [{ Size: null }], whole],
  ['a list in a cell', undefined, [[['small']]], whole],
  ['a row without cells', undefined, [[]], whole],
  ['a value among rows', undefined, ['small', { Size: 'small' }], whole],
  ['a value for a column', 'Size', 'small', sizes],
  ['a row for one column', 'Size', [['small']], sizes],
  ['the only row without its list', ['Size', 'Colour'], ['small', 'red'], pairs],
  ['a row that is too short', ['Size', 'Colour'], [['small']], pairs],
  ['a row that is too long', ['Size', 'Colour'], [['small', 'red', 'round']], pairs],
  ['a misspelled column', ['Size', 'Colour'], [{ Size: 'small', Color: 'red' }], pairs],
  ['a missing column', ['Size', 'Colour'], [{ Size: 'small' }], pairs],
  ['a column that is not read', ['Size', 'Colour'], [{ Size: 'small', Colour: 'red', Price: '3' }], pairs],
])('%s is refused with the form to write instead', (_, column, equals, message) => {
  const recording = { ...counted, readings: { count: { ...selector, column } }, checks: [{ id: 'total', reading: 'count', equals }] }
  expect(explain(Recording.safeParse(recording).error!)).toContain(`✖ ${message}`)
  expect(explain(Recording.safeParse(recording).error!)).toContain('→ at checks[0].equals')
})

test('a visit can have read an extension after any step or before the first', () => {
  const open = { as: 'visitor', do: 'open', path: '/' } as const
  const page = { as: 'visitor', role: 'status' } as const
  const recording = {
    ...counted, steps: [open, { ...action, deciding: true }], readings: { before: selector, count: selector, page },
    readAfter: { before: 0, count: 2, page: 1 },
  } satisfies Recording
  expect(Recording.parse(recording)).toEqual(recording)
  expect(Object.keys(recording.readAfter).map(key => readingStep(recording, key, 'without the deciding step'))).toEqual([0, 1, 1])
  for (const readAfter of [{ count: 3 }, { page: 0 }, { other: 1 }]) {
    expect(explain(Recording.safeParse({ ...recording, readAfter }).error!)).toContain('Read an extension or the open page at an existing step')
  }
})

test('a step cannot type what a reading finds, and says so before it would type the braces', () => {
  const steps = [{ as: 'visitor', do: 'open', path: '/' }, { as: 'visitor', do: 'type', role: 'textbox', name: 'Total', text: '{count}' }]
  expect(explain(Recording.safeParse({ ...counted, steps }).error!)).toContain('the reading “count” finds yet\n  → at steps[1].text')
  const other = [steps[0], { ...steps[1], text: '{total}' }]
  expect(Recording.safeParse({ ...counted, steps: other }).success).toBe(true)
})

test('the worker refuses extension steps and readings, including a reading in a wait', () => {
  expect(Step.parse(action)).toEqual(action)
  expect(Read.parse(selector)).toEqual(selector)
  expect(browserStep.params.safeParse({ attempt: 'a', step: action }).success).toBe(false)
  expect(browserRead.params.safeParse({ attempt: 'a', id: 'r', reading: selector }).success).toBe(false)
  const wait = { as: 'visitor', do: 'wait', is: '1', reading: selector }
  expect(Step.safeParse(wait).success).toBe(false)
  expect(browserStep.params.safeParse({ attempt: 'a', step: wait }).success).toBe(false)
})

test('mistakes in both kinds of step still name the field to correct', () => {
  const problem = (input: unknown) => explain(Step.safeParse(input).error!)
  expect(problem({ as: 'visitor', do: 'open', path: 'missed' })).toContain('Give a path on the app')
  expect(problem({ ...action, with: { amount: 4 } })).toContain('with: amount')
  expect(problem({ ...action, do: 'Counter add' })).toContain('extension and a name')
  expect(problem({ ...action, do: 'counter add extra' })).toContain('extension and a name')
  expect(Read.safeParse({ ...selector, path: '/' }).error!.message).toContain('path')
  expect(Read.safeParse({ ...selector, read: 'total' }).error!.message).toContain('read: Use an extension and a name')
  expect(Read.safeParse({ ...selector, with: { amount: 4 } }).error!.message).toContain('with: amount')
  const control = { number: 1, step: { ...action, do: 'counter' } }
  expect(explain(Recording.safeParse({ ...counted, control }).error!)).toMatch(/step: do: .*'run'.*\n +→ at control/)
  const misspelled = problem({ as: 'visitor', do: 'click', role: 'button', nme: 'Count' })
  expect(misspelled).toContain('name: ')
  expect(misspelled).toContain('"nme"')
})

test('a name has single hyphens between its words, so that no two keys share a variable', () => {
  expect(Step.parse({ ...action, do: 'team-chat send-2' }).do).toBe('team-chat send-2')
  for (const name of ['chat-', '-chat', 'team--chat', 'Chat', 'team_chat', '']) {
    expect(Step.safeParse({ ...action, do: name + ' send' }).success, name).toBe(false)
    expect(Read.safeParse({ ...selector, read: 'chat ' + name }).success, name).toBe(false)
  }
})

test('each call between the runner and an extension has a checked answer', () => {
  expect(load.params.parse({ settings: { shop: 'pines' }, standIn: 'test' }).settings.shop).toBe('pines')
  expect(load.result.parse({
    readings: {}, steps: {}, searches: {}, events: ['test_start'], endCount: 0, tracker: false, keys: {}, settings: {},
  }).events).toEqual(['test_start'])
  const app = { url: 'http://127.0.0.1:8080', data: '/data', people: { lee: '/lee' }, origins: [] }
  expect(start.params.parse({ port: 20001, folder: '/service', app }).app).toEqual(app)
  expect(start.result.parse({ listens: false }).listens).toBe(false)
  expect(step.result.parse(null)).toBeNull()
  // A column that isn't there in a row
  expect(JSON.stringify(read.result.parse([{ count: 1, unit: undefined }]))).toBe('[{"count":1}]')
  expect(quiet.result.parse({ problem: 'No reply.' })).toEqual({ problem: 'No reply.' })
  expect(exec.params.parse({ call: 'a', command: ['echo', 'Hello'] }).command).toHaveLength(2)
  expect(log.result.parse(['Hello'])).toEqual(['Hello'])
})
