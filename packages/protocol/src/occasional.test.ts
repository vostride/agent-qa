import { expect, test } from 'vitest'
import type { Case } from './facts.ts'
import { reproduces } from './occasional.ts'

const hash = (letter: string) => letter.repeat(64)
const previous = { run: '2', answer: 'could not check', failing: hash('a'), failed: 2, tried: 5 } as const
const open: Case = {
  expectation: 'tide', check: 'tide', answer: 'could not check', restsOn: ['r1'], reason: 'never failed', details: 'It held there too.', previous,
}

test.each<[string, boolean, Partial<Case>]>([
  ['shows the same failure on the same build', true, {}],
  ['fails only without its last step', false, { control: 'without the deciding step' }],
  ['failed every time itself and needed only one control', false, { previous: { ...previous, failed: 2, tried: 2 } }],
  ['fails on the build of another fix', false, { previous: { ...previous, failing: hash('b') } }],
  ['gets an error in place of the wrong value', false, { previous: { ...previous, crash: true, crashTitle: '/tide answered with status 503' } }],
  ['fails in the other order', false, { previous: { ...previous, order: 'reverse' } }],
])('a better case that %s proves an occasional failure gone: %s', (_what, proves, more) => {
  const better: Case = {
    expectation: 'tide', check: 'c1', answer: 'works', restsOn: ['r2'], control: 'on the failing build', previous: { ...previous, inherited: true },
  }
  expect(reproduces({ ...better, ...more } as Case, open)).toBe(proves)
})
