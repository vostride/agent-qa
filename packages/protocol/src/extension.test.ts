import { expect, test } from 'vitest'
import { explain } from './base.ts'
import { bindings, Example, Read, Recording, Step } from './cases.ts'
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

test('a check of an extension compares text and refuses another type', () => {
  const recording = {
    version: 1, expectation: 'added', ifBroken: 'The total is wrong', steps: [action], readings: { count: selector },
    checks: [{ id: 'total', reading: 'count', equals: '1' }],
  }
  expect(Recording.safeParse(recording).success).toBe(true)
  const typed = Recording.safeParse({ ...recording, checks: [{ ...recording.checks[0], kind: 'number' }] })
  expect(explain(typed.error!)).toContain('Leave out kind')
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
  expect(Read.safeParse({ ...selector, path: '/' }).success).toBe(false)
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
    readings: {}, steps: {}, searches: {}, events: ['test_start'], tracker: false, keys: {}, settings: {},
  }).events).toEqual(['test_start'])
  const app = { url: 'http://127.0.0.1:8080', data: '/data', people: { lee: '/lee' }, origins: [] }
  expect(start.params.parse({ port: 20001, folder: '/service', app }).app).toEqual(app)
  expect(start.result.parse({ listens: false }).listens).toBe(false)
  expect(step.result.parse(null)).toBeNull()
  // A column that isn't there in a row
  expect(JSON.stringify(read.result.parse([{ count: 1, unit: undefined }]))).toBe('[{"count":1}]')
  expect(quiet.result.parse({ problem: 'No reply.' })).toEqual({ problem: 'No reply.' })
  expect(exec.params.parse({ command: ['echo', 'Hello'] }).command).toHaveLength(2)
  expect(log.result.parse(['Hello'])).toEqual(['Hello'])
})
