import { expect, test } from 'vitest'
import type { Recording } from '@vostride/protocol/cases'
import type { Case, SavedExpectation } from '@vostride/protocol/facts'
import { caseAssessor } from './cases.ts'

test.each(['c1', 'crash/c1 The app stopped'])('a second correction of %s is compared with the very first recording', async target => {
  const expectation: SavedExpectation = {
    version: 1, id: 'e1', says: 'The counter shows the loaves that are left.', as: 'Ada', surface: 'page', setup: 'Two loaves.',
    action: 'Open the counter', sources: [], writtenBy: 'session', basis: 'existing',
  }
  const recordings = [['c1'], ['c2', target], ['c3', 'c2']].map(([id, replaces]): Recording => ({
    version: 1, expectation: 'e1', ifBroken: 'The counter shows the wrong number', steps: [],
    readings: { left: { as: 'Ada', path: '/', role: 'status' } }, checks: [{ id: id!, reading: 'left', equals: '2 loaves', replaces }],
  }))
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
  await assessCase({ expectation, recording: recordings[2]!, known, signal: new AbortController().signal })
  expect(compared).toEqual(['c1', 'c3'])
  expect(saved).toMatchObject({ replacements: [{ expectation: 'e1', check: 'c3', answer: 'whole' }] })
})
