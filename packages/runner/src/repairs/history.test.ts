import { expect, test } from 'vitest'
import { parseRun } from '@vostride/protocol/facts'
import { hash, savedRun } from '../../../../tests/saved-run.ts'
import { origins, previousChecks } from './history.ts'

test('a command that failed is no crash for the next repair', () => {
  const { checks, crashes } = previousChecks(savedRun())
  expect(crashes.size).toBe(0)
  expect(checks.get('remind')!.get('once')).toEqual({ run: '5', answer: 'broken', failing: hash('b'), failed: 2, tried: 2 })
})

test('a failed command after two simultaneous requests keeps their order for a repair', () => {
  const run = savedRun()
  const borrow = { as: 'Kim', do: 'request', path: '/loans', method: 'POST' } as const
  run.recordings[0]!.steps.unshift(borrow, { ...borrow, as: 'Jo', when: 'at the same moment' })
  for (const trace of run.attempts.slice(0, 4)) {
    trace.commands![0]!.step = 3
    trace.steps[0]!.number = 3
    trace.steps.unshift({ number: 1, result: { outcome: 'done' } }, { number: 2, result: { outcome: 'done' }, timing: 'reverse' })
  }
  for (const r of run.readings) if (r.check === 'once') r.step = 3
  const { checks, crashes } = previousChecks(parseRun(JSON.stringify(run)))
  expect(crashes.size).toBe(0)
  expect(checks.get('remind')!.get('once')!.order).toBe('reverse')
})

test('the rule of a search belongs to the run in which it was found', () => {
  const sources = origins(savedRun(), '2').expectations.flatMap(e => e.sources)
  expect(sources.map(({ from, run }) => [from, run])).toEqual([['before', '2'], ['before', '2'], ['extension', '5']])
})
