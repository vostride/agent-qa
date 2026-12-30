import { describe, expect, test } from 'vitest'
import { Job, ToolCall, ToolResult } from './session.ts'

const words = {
  seconds: 45, people: ['Lee', 'visitor'], request: 'Keep the note',
  messages: [{ from: 'message', words: 'Save notes' }], diff: '+save()', readme: [],
}
const expectation = {
  version: 1, id: 'note', says: 'The note stays', sources: [{ from: 'request', words: 'Keep the note' }],
}
const recording = {
  version: 1, expectation: 'note', steps: [{ as: 'Lee', do: 'open', path: '/' }],
  readings: { title: { as: 'Lee', role: 'heading' } },
  checks: [{ id: 'title', reading: 'title', equals: 'Milk' }],
}
const reading = {
  id: 'r', person: 'Lee', place: '/', record: 'note', field: ['heading'], state: 'read', value: '"Milk"',
}
const attempt = {
  id: 'a', build: 'after', steps: [{ number: 1, step: recording.steps[0], result: { outcome: 'done' } }], readings: [reading],
}
const challenge = {
  ...words, mode: 'challenge', expectation, check: 'title', recording, attempts: [{ ...attempt, purpose: 'first' }],
}
const coverage = { ...words, mode: 'coverage', attempts: [attempt] }
const replacement = { mode: 'replacement', seconds: 20, people: ['Lee'], expectation, original: recording, replacement: recording }
const discover = {
  ...words, mode: 'discover', decisions: [{ title: 'Old titles disappear', words: 'They were wrong.' }], brief: { related: ['New note'], working: ['Delete'], untried: ['Rename'], diff: '+edit()' },
}

describe('one job per reader', () => {
  test.each([discover, challenge, replacement, coverage])('accepts the data for $mode', input => {
    expect(Job.parse(input)).toEqual(input)
  })

  test('the reader can see an interrupted step without its private files', () => {
    const result = { outcome: 'unknown', because: 'The page stopped responding.' }
    const steps = [{ ...attempt.steps[0], result }]
    const input = { ...coverage, attempts: [{ ...attempt, steps, readings: [] }] }
    expect(Job.parse(input)).toEqual(input)
    expect(Job.safeParse({ ...coverage, attempts: [{
      ...attempt, steps: [{ ...steps[0], result: { ...result, kept: ['shot.png'] } }],
    }] }).success).toBe(false)
  })

  test.each([
    { ...discover, mode: 'judge' },
    { ...discover, seconds: 481 },
    { ...challenge, seconds: 0 },
    { ...coverage, diff: 'a'.repeat(60_001) },
    { ...discover, cases: [recording] },
    { ...discover, messages: [{ from: 'message', words: '', run: '4' }] },
    { ...challenge, expectation: { ...expectation, basis: 'existing' } },
    { ...challenge, check: 'another' },
    { ...challenge, attempts: [{ ...attempt, purpose: 'first', expectation: 'another' }] },
    { ...challenge, recording: { ...recording, ifBroken: 'It disappeared' } },
    { ...challenge, attempts: [{ ...attempt, purpose: 'first', pictures: [{ mimeType: 'image/png', data: '/tmp/image.png' }] }] },
    { ...replacement, original: { ...recording, ifBroken: 'It disappeared' } },
    { ...replacement, replacement: { ...recording, expectation: 'another' } },
    { ...replacement, messages: words.messages },
    { ...coverage, brief: discover.brief },
    { ...coverage, attempts: [{ ...attempt, answer: 'works' }] },
    { ...coverage, attempts: [{ ...attempt, readings: [{ ...reading, kept: ['private.txt'] }] }] },
    { ...coverage, attempts: [{ ...attempt, readings: [{ ...reading, state: 'not read', reason: 'The page closed' }] }] },
    { ...coverage, attempts: [{ ...attempt, steps: [{ ...attempt.steps[0], result: { outcome: 'done', kept: ['shot.png'] } }] }] },
  ])('rejects an out-of-scope job or field ($mode, %#)', input => {
    expect(Job.safeParse(input).success).toBe(false)
  })
})

const call = (name: string, input: unknown) => ToolCall.safeParse({ id: 'use', name, input }).success
const draft = { ...recording, ifBroken: 'The saved note is missing' }
const proof = { readings: ['r'] }
const validation = { word: 'real', old: false, because: 'The title disappeared', proof }

test('one call can carry a visit or a whole check, with or without an earlier observation', () => {
  expect(call('act', { steps: [...recording.steps, { as: 'Lee', do: 'reload' }] })).toBe(true)
  expect(call('read', { readings: { ...recording.readings, body: { as: 'Lee', lines: true } } })).toBe(true)
  expect(call('expect', { recording: draft })).toBe(true)
  expect(call('expect', { recording: draft, seen: { attempt: 'a', readings: { title: 'r' } } })).toBe(true)
  expect(call('cannot', { expectation: 'note', reason: 'cannot measure', details: 'No timer', remedy: 'Time a save.' })).toBe(true)
  expect(call('validate', validation)).toBe(true)
  expect(call('validate', { ...validation, word: 'explained', proof: { decision: 'Old titles disappear' } })).toBe(true)
  expect(call('review', { diffRead: true, gaps: expectation.sources, irrelevant: false })).toBe(true)
})

test.each([
  ['act', { steps: [] }],
  ['act', { steps: [{ as: 'Lee', do: 'send' }] }],
  ['read', { readings: {} }],
  ['read', { readings: { title: { as: 'Lee', role: 'heading', value: 'Milk' } } }],
  ['expect', { recording: { ...draft, madeWith: { chromium: '1', 'playwright-core': '1' } } }],
  ['expect', { recording: { ...draft, readings: {} } }],
  ['expect', { recording: draft, seen: { attempt: 'a', readings: {} } }],
  ['promises', { entries: [{ ...expectation, as: 'Lee', setup: '', surface: 'page', action: 'Open', basis: 'current' }], exclusions: [] }],
  ['promises', { entries: [], exclusions: [{ says: 'Start up', reason: 'Unchanged', sources: [], expectation: 'e' }] }],
  ['source', { build: 'before', file: '../settings' }],
  ['diff', { file: '/tmp/settings' }],
  ['files', { build: 'failing' }],
  ['validate', { ...validation, proof: {} }],
  ['validate', { ...validation, proof: { sources: expectation.sources } }],
  ['validate', { ...validation, old: true }],
  ['validate', { ...validation, proof: { decision: 'Old titles disappear' } }],
  ['validate', { ...validation, word: 'open', question: 'Should it stay?', proof: { sources: expectation.sources } }],
  ['validate', { ...validation, word: 'explained', proof: { sources: [
    { from: 'after', file: 'README.md', line: 1, through: 1, words: 'Old notes disappear.' },
  ] } }],
  ['validate', { ...validation, shown: ['r'] }],
  ['validate', { ...validation, word: 'open' }],
  ['review', { diffRead: true, gaps: [{ ...expectation.sources[0], run: '4' }], irrelevant: false }],
])('rejects malformed or runner-owned input for %s (%#)', (name, input) => {
  expect(call(name, input)).toBe(false)
})

test('a refusal is distinct from an answer and a picture carries bytes', () => {
  expect(ToolResult.safeParse({ refused: 'Correct the line', text: 'OK' }).success).toBe(false)
  for (const data of ['/tmp/a.jpg', '/9j/invalid base64', 'iVBORw0KGgo=']) {
    expect(ToolResult.safeParse({ text: 'Page', pictures: [{ mimeType: 'image/jpeg', data }] }).success).toBe(false)
  }
})
