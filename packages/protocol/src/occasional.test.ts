import { expect, test } from 'vitest'
import type { Case } from './facts.ts'
import { reproduces, unchanged } from './occasional.ts'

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

test.each<[string, boolean, Partial<NonNullable<Case['previous']>>]>([
  ['failed every time', true, { failed: 2, tried: 2 }],
  ['failed every time but was started another way', false, { failed: 2, tried: 2, recipe: hash('d') }],
  ['failed only sometimes and was started another way', true, { recipe: hash('d') }],
  ['is not the one that failed', false, { failing: hash('b') }],
  ['failed a check that this one corrects', true, { inherited: true }],
  ['failed a check that a reader found wrong', false, { inherited: true, failed: undefined, tried: undefined }],
  ['had a crash that was settled since', true, { answer: 'works', failed: undefined, tried: undefined }],
  ['had a settled crash and a different recipe', true, { answer: 'works', failed: undefined, tried: undefined, recipe: hash('d') }],
])('a build that %s has not changed: %s', (_what, same, more) => {
  const recipe = hash('c')
  const builds = { before: { folder: 'builds/before', hash: hash('0') }, after: { folder: 'builds/after', hash: hash('a'), recipe } } as const
  expect(unchanged({ builds }, { ...previous, recipe, ...more })).toBe(same)
})
