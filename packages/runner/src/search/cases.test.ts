import { expect, test } from 'vitest'
import type { Recording } from '@vostride/protocol/cases'
import type { Case, SavedExpectation } from '@vostride/protocol/facts'
import type { Assessment } from '../tools/cases.ts'
import { caseAssessor } from './cases.ts'

const expectation: SavedExpectation = {
  version: 1, id: 'e1', says: 'The counter shows the loaves that are left.', as: 'Ada', surface: 'page', setup: 'Two loaves.',
  action: 'Open the counter', sources: [], writtenBy: 'session', basis: 'existing',
}
const counter = (id: string, replaces?: string): Recording => ({
  version: 1, expectation: 'e1', ifBroken: 'The counter shows the wrong number', steps: [],
  readings: { left: { as: 'Ada', path: '/', role: 'status' } }, checks: [{ id, reading: 'left', equals: '2 loaves', replaces }],
})
const { signal } = new AbortController()

test.each(['c1', 'crash/c1 The app stopped'])('a second correction of %s is compared with the very first recording', async target => {
  const recordings = [counter('c1'), counter('c2', target), counter('c3', 'c2')]
  const known: Case[] = [{ expectation: 'e1', check: 'c3', answer: 'works', restsOn: ['r1'] }]
  const compared: string[] = []
  const saved = { recordings, attempts: [] }
  const assessCase = caseAssessor({
    restored: { saved }, setup: { worker: { available: true } }, announce: async () => {}, secondLooks: async () => {},
    async compareRecordings(_promise: SavedExpectation, original: Recording, correction: Recording) {
      compared.push(original.checks[0]!.id, correction.checks[0]!.id)
      return { answer: 'whole', why: 'Only the wrong words are gone.' }
    },
  } as unknown as Parameters<typeof caseAssessor>[0])
  await assessCase({ expectation, recording: recordings[2]!, known, signal })
  expect(compared).toEqual(['c1', 'c3'])
  expect(saved).toMatchObject({ replacements: [{ expectation: 'e1', check: 'c3', answer: 'whole' }] })
})

test.each([['hand', 'c1'], ['session', undefined]] as const)(
  'for a promise written by %s the whole visit behind a better case goes on with %s', async (writtenBy, replaces) => {
    const better = counter('c2', 'c1')
    const saved = { recordings: [counter('c1'), better], attempts: [] }
    const assessCase = caseAssessor({
      restored: { saved }, setup: { worker: { available: true }, run: { add() { throw new Error('Seen enough.') } } },
    } as unknown as Parameters<typeof caseAssessor>[0])
    const known: Case[] = [{
      expectation: 'e1', check: 'c2', answer: 'could not check', reason: 'not settled', details: 'Only the visit failed.', restsOn: ['r1'],
      next: [{ ask: 'full recording' }],
    }]
    const seen = { attempt: 'visit', readings: {}, recording: better } as unknown as Assessment['seen']
    await expect(assessCase({ expectation: { ...expectation, writtenBy }, recording: better, known, seen, signal })).rejects.toThrow('Seen enough.')
    expect(saved.recordings[2]!.checks).toEqual([{ id: 'c3', reading: 'left', equals: '2 loaves', ...(replaces && { replaces }) }])
  },
)
