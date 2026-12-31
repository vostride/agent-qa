import { expect, test } from 'vitest'
import { explain } from './base.ts'
import { bindings, checksIn, readInControl, Recording, recordingFor, Step } from './cases.ts'
import { read, step } from './worker.ts'

const bake = { do: 'run', command: 'node tasks/bake.mjs --loaves {loaves}', result: 'oven', deciding: true } as const
const printed = { as: 'visitor', result: 'oven', field: 'output' } as const
const order = { as: 'visitor', do: 'request', method: 'POST', path: '/orders', result: 'order' } as const
const shelf = { as: 'visitor', do: 'request', method: 'GET', path: '/shelf', result: 'shelf' } as const
const baking = {
  version: 1, expectation: 'bread', ifBroken: 'The wrong number of loaves is baked', values: { loaves: { startData: 'Loaves' } },
  steps: [bake, shelf],
  readings: { printed, loaves: { as: 'visitor', result: 'shelf', field: 'body' } },
  checks: [{ id: 'done', reading: 'printed', says: 'Baked', given: true }, { id: 'count', reading: 'loaves', equals: '3', kind: 'number' }],
  control: { number: 1, step: { ...bake, command: 'node tasks/bake.mjs --loaves 2' } },
} satisfies Recording
const problems = (changes: object) => explain(Recording.safeParse({ ...baking, ...changes }).error!)

test('a case runs a command, reads what it printed and tries another number in the control', () => {
  expect(Recording.parse(baking)).toEqual(baking)
  // A command stays letter for letter, although the case has a value of that name.
  expect(bindings(baking, { Loaves: '4' }).step(bake)).toEqual(bake)
  expect(checksIn(baking, 'without the deciding step').map(c => c.id)).toEqual(['count'])
})

test('nobody but the runner gets a command or what it printed', () => {
  expect(step.params.safeParse({ attempt: 'a', step: bake }).success).toBe(false)
  expect(read.params.safeParse({ attempt: 'a', id: 'r', reading: printed }).success).toBe(false)
  expect(Step.safeParse({ as: 'visitor', do: 'wait', reading: printed, is: 'Baked 3' }).error!.message).toContain("'body'")
})

test('what a command printed stays the same, whoever else acts in the control', () => {
  const control = { as: { visitor: 'Ana' } }
  const people = { Ana: '/ana' }
  const recipe = { image: 'node:24', start: ['node', 'shop.mjs'], environment: {}, ready: 'Open', people, startData: { Loaves: '4' } }
  expect(recordingFor(recipe).parse({ ...baking, control })).toEqual({ ...baking, control })
  expect(readInControl(printed, control, 'as another person')).toEqual(printed)
  expect(readInControl(printed, baking.control, 'with another step')).toEqual(printed)
  const alone = { ...baking, steps: [bake], readings: { printed }, checks: [{ id: 'done', reading: 'printed', says: 'Baked' }], control }
  expect(() => Recording.parse(alone)).toThrow('Nobody acted or read as “visitor”')
})

test.each([
  ['a person on the command', { steps: [{ ...bake, as: 'Ana' }, shelf] }, 'steps[0]', 'Leave out as. A command runs without a person'],
  ['a tab and a folder', { steps: [{ ...bake, tab: 'second', folder: '/app' }, shelf] }, 'steps[0]', 'Leave out tab and folder. A command'],
  ['no command', { steps: [{ do: 'run', result: 'oven' }, shelf] }, 'steps[0]', 'command: '],
  ['a command as a list', { steps: [{ ...bake, command: ['node', 'tasks/bake.mjs'] }, shelf] }, 'steps[0]', 'command: '],
  ['another word for run', { steps: [{ ...bake, do: 'exec' }, shelf] }, 'steps[0]', "'run'"],
  ['somebody who reads the output', { readings: { ...baking.readings, printed: { ...printed, as: 'Ana' } } }, 'readings.printed', 'Write visitor'],
  ['a tab for the output', { readings: { ...baking.readings, printed: { ...printed, tab: 'second' } } }, 'readings.printed', 'tab: Leave it out'],
  ['another word for output', { readings: { ...baking.readings, printed: { ...printed, field: 'stdout' } } }, 'readings.printed', "'output'"],
  ['a misspelled result', { readings: { ...baking.readings, printed: { ...printed, result: 'ovne' } } }, 'readings.printed.result', 'No earlier result “ovne”. Use “oven”'],
  ['a misspelled result on the command', { steps: [{ ...bake, result: 'ovne' }, shelf] }, 'steps[0].result', 'Write "result": "oven" on both'],
  ['a misspelled result in the control', { control: { number: 1, step: { ...bake, result: 'ovne' } } }, 'control.step.result', 'Write "result": "oven" on both'],
  ['one misspelled result for both the status and body', {
    readings: { ...baking.readings, status: { as: 'visitor', result: 'shelf', field: 'status' } },
    checks: [...baking.checks, { id: 'found', reading: 'status', equals: '200' }],
    control: { number: 2, step: { ...shelf, result: 'shefl' } },
  }, 'control.step.result', 'Write "result": "shelf" on both'],
  ['a command without the result', { steps: [{ ...bake, result: undefined }, shelf], control: undefined }, 'readings.printed.result', 'Add "result": "oven" to the step'],
  ['the status of a command', { readings: { ...baking.readings, printed: { ...printed, field: 'status' } } }, 'readings.printed.field', 'Read output'],
  ['the output of a request', { readings: { ...baking.readings, printed: { ...printed, result: 'shelf' } } }, 'readings.printed.field', 'Read status or body'],
  ['a second deciding step', { steps: [bake, { ...shelf, deciding: true }] }, 'steps[1].deciding', 'Only one step can be deciding'],
  ['the same result twice', { steps: [bake, { ...order, result: 'oven' }, shelf], control: undefined }, 'steps[1].result', 'Duplicate result “oven”'],
  ['an absence', { checks: [{ id: 'done', reading: 'printed', gone: true }] }, 'checks[0].gone', 'Use equals or says'],
  ['a number', { checks: [{ id: 'done', reading: 'printed', equals: '3', kind: 'number' }] }, 'checks[0].kind', 'Leave out kind'],
  ['a list of lines', { checks: [{ id: 'done', reading: 'printed', equals: ['Baked 3'] }] }, 'checks[0].equals', 'as one text'],
  ['a control without the result', { control: { number: 1, step: { ...bake, result: undefined } } }, 'control.step.result', 'Write "result": "oven" on both'],
  ['a person in the control', { control: { number: 1, step: { ...bake, as: 'Ana' } } }, 'control.step', 'Leave out as'],
])('%s is named with its place and what to write instead', (_, changes, place, message) => {
  const found = problems(changes)
  expect(found).toContain('→ at ' + place)
  expect(found).toContain(message)
  // A control repeats all other steps, but not their mistakes.
  expect(found.match(/✖/g), found).toHaveLength(1)
})

test('a step and what replaces it can both need the same correction', () => {
  const away = { ...order, tab: 'counter' }
  const found = problems({
    steps: [away, shelf], readings: { loaves: baking.readings.loaves }, checks: [baking.checks[1]],
    control: { number: 1, step: { ...away, path: '/cakes' } },
  })
  expect(found).toContain('Open tab “counter” as visitor first\n  → at steps[0].tab')
  expect(found).toContain('Open tab “counter” as visitor first\n  → at control.step.tab')
  expect(found.match(/✖/g)).toHaveLength(2)
})
