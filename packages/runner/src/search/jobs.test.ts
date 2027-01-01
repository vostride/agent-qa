import { mkdir, mkdtempDisposable, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Recording } from '@vostride/protocol/cases'
import type { Case, Reading, SavedExpectation, Trace } from '@vostride/protocol/facts'
import { job } from '@vostride/protocol/session'
import { expect, test } from 'vitest'
import type { Sources } from '../sources.ts'
import type { startRun } from '../store.ts'
import type { Facts } from '../tools/evidence.ts'
import { sessionJobs, type Visit } from './jobs.ts'

const secret = 'salt-and-flour'
const recipe = {
  image: 'node:24', start: ['node', 'bakery.mjs'], ready: 'Open', people: { Ada: '/as/ada' },
  environment: { SESSION_SECRET: secret, API_KEY: 'malt"and\\bran' }, startData: { 'Rye bread': '7', 'Oven key': 'mock-seed' },
}
const expectation: SavedExpectation = {
  version: 1, id: 'e1', says: 'A loaf in the oven is baked.', as: 'Ada', surface: 'page', setup: 'One loaf.', action: 'Bake it',
  sources: [{ from: 'message', words: 'Tidy up the oven.', run: '1' }], writtenBy: 'session', basis: 'existing', loss: true,
  foundBy: { extension: 'oven', search: 'heat' },
}
const recording: Recording = {
  version: 1, expectation: 'e1', ifBroken: 'The loaf stays raw', values: { loaf: { startData: 'Rye bread' } },
  steps: [
    { as: 'Ada', do: 'open', path: '/loaves/{loaf}' },
    { as: 'Ada', do: 'click', role: 'button', name: 'Bake', deciding: true },
  ],
  readings: { state: { as: 'Ada', role: 'status' } }, checks: [{ id: 'c1', reading: 'state', equals: 'Baked' }],
}

async function bakery() {
  const { path, remove } = await mkdtempDisposable(join(await realpath(tmpdir()), 'bakery-'))
  const attempts: Trace[] = []
  const readings: Reading[] = []
  async function play(id: string, purpose: Trace['purpose'], build: 'before' | 'after', more: Partial<Trace> = {}) {
    await mkdir(join(path, 'files', id), { recursive: true })
    await writeFile(join(path, 'files', id, 'page.png'), Uint8Array.fromBase64('iVBORw0KGgoAAAA='))
    const steps: Trace['steps'] = recording.steps.map((_, i) => ({ number: i + 1, result: { outcome: 'done', kept: ['page.png'] } }))
    readings.push({
      id: 'r-' + id, attempt: { id, purpose }, expectation: 'e1', check: 'c1', build, person: 'Ada', place: '/loaves/7', record: '',
      field: ['Baked'], state: 'read', value: JSON.stringify('Raw ' + secret), kept: ['page.png'],
    })
    attempts.push({ id, purpose, build, expectation: 'e1', check: 'c1', steps, readings: ['r-' + id], eligible: true, ...more })
  }
  const facts = { expectations: [expectation], recordings: [recording], attempts, readings, cases: [], gaps: [], decisions: [] } as unknown as Facts
  const registry = {
    initial: async () => ({
      request: 'Bake with ' + secret, messages: [{ from: 'message', words: 'Tidy up the oven.' }], diff: '+ const key = "' + secret + '"', readme: [],
    }),
  } as unknown as Sources
  const run = { folder: path, asked: { recipe } } as unknown as Awaited<ReturnType<typeof startRun>>
  return { play, facts, jobs: sessionJobs({ run, registry, saved: facts }), [Symbol.asyncDispose]: remove }
}

test('the second reader sees what happened with the values of each attempt, and nothing that the first one thought', async () => {
  await using app = await bakery()
  await app.play('first', 'first', 'after')
  await app.play('old', 'before', 'before')
  await app.play('again', 'again', 'after')
  await app.play('without', 'control', 'after')
  const item = { expectation: 'e1', check: 'c1', answer: 'broken', restsOn: ['r-first', 'r-again'], before: ['r-old'] } as unknown as Case
  const challenge = job.params.parse(await app.jobs.challenge({ expectation, recording, item }, 180))
  if (challenge.mode !== 'challenge') throw new Error('Expected a challenge')
  expect(challenge.attempts.map(a => [a.id, a.purpose, a.pictures?.length])).toEqual([
    ['first', 'first', 1], ['old', 'before', 1], ['again', 'again', undefined],
  ])
  expect(challenge.attempts[0]!.steps[0]!.step).toMatchObject({ path: '/loaves/7' })
  expect(challenge.attempts[0]!.readings).toMatchObject([{ state: 'read', value: '"Raw [SESSION_SECRET]"' }])
  expect(challenge.recording.steps[0]).toMatchObject({ path: '/loaves/{loaf}' })
  const text = JSON.stringify(challenge)
  for (const hidden of [recording.ifBroken, secret, '"basis"', '"writtenBy"', '"foundBy"', '"loss"', 'page.png', '"broken"']) expect(text).not.toContain(hidden)
})

test('the last reader gets one complete attempt for each case and every visit that went well', async () => {
  await using app = await bakery()
  await app.play('first', 'first', 'after')
  await app.play('again', 'again', 'after')
  await app.play('unfinished', 'again', 'after', { eligible: false })
  await app.play('old', 'before', 'before')
  const look = { as: 'Ada', step: 1, result: { path: '/', text: 'x'.repeat(7000), notLoaded: [], kept: ['page.png'] } }
  const visit = (id: string, more: object = {}) =>
    ({ id, purpose: 'look', build: 'after', steps: [], readings: [], looks: [{ ...look, id: 'page-' + id }], ...more }) as unknown as Trace
  const coverage = job.params.parse(await app.jobs.coverage([visit('visit'), visit('cut off', { reason: 'not settled' })], 120))
  if (coverage.mode !== 'coverage') throw new Error('Expected a review')
  expect(coverage.attempts.map(a => a.id)).toEqual(['again', 'visit'])
  expect(coverage.attempts[1]!.looks![0]!.result.text.length).toBeLessThan(6100)
  expect(JSON.stringify(coverage)).not.toContain(secret)
})

test('the final reader sees the actual address opened by a second reader using a starting value', async () => {
  await using app = await bakery()
  const visit: Visit = {
    id: 'look', purpose: 'look', build: 'after', readings: [], values: recording.values,
    steps: [{ number: 1, step: recording.steps[0], result: { outcome: 'done' } }],
  }
  const question = await app.jobs.coverage([visit], 120)
  expect(question.attempts[0]!.steps[0]!.step).toMatchObject({ path: '/loaves/7' })
})

test('every reader who judges the app learns what somebody has accepted', async () => {
  await using app = await bakery()
  await app.play('first', 'first', 'after')
  expect(await app.jobs.coverage([], 120)).not.toHaveProperty('decisions')
  app.facts.decisions.push({ title: 'The loaf stays raw', words: 'It is meant for ' + secret + ' only.' })
  const item = { expectation: 'e1', check: 'c1', answer: 'broken', restsOn: ['r-first'] } as unknown as Case
  for (const question of [
    await app.jobs.discover({ seconds: 300 }), await app.jobs.challenge({ expectation, recording, item }, 180), await app.jobs.coverage([], 120),
  ]) {
    expect(job.params.parse(question)).toHaveProperty('decisions', [{ title: 'The loaf stays raw', words: 'It is meant for [SESSION_SECRET] only.' }])
  }
})

test('ordinary fields called data or value cannot pass a recipe secret to another reader', async () => {
  await using app = await bakery()
  const request: Recording = {
    ...recording,
    steps: [{ as: 'Ada', do: 'request', method: 'POST', path: '/order', body: { data: secret, state: 'read', value: secret } }],
  }
  const question = job.params.parse(await app.jobs.replacement(expectation, request, request, 60))
  expect(JSON.stringify(question).includes(secret)).toBe(false)
})

test('readers see neither private recordings nor the passwords filled in during visits', async () => {
  await using app = await bakery()
  const request = { as: 'Ada', do: 'request', method: 'POST', path: '/open', body: { password: 'mock-api' } } as const
  const login: Recording = {
    ...recording, values: { ...recording.values, key: { startData: 'Oven key' } }, steps: [
      recording.steps[0]!, { as: 'Ada', do: 'type', role: 'textbox', name: 'Code', text: 'mock-input' }, request,
      { as: 'Ada', do: 'type', role: 'textbox', name: 'Badge', text: '{key}' },
    ],
    control: { number: 3, step: { ...request, body: { password: 'mock-control' } } },
  }
  app.facts.recordings = [login]
  const steps = login.steps.map((step, i) => ({ number: i + 1, step, result: { outcome: 'done' } as const }))
  await app.play('first', 'first', 'after', { steps: steps.map(({ step, ...played }) => played) })
  await app.play('old', 'before', 'before', { steps: steps.map(({ number }) => ({ number, result: { outcome: 'done', visibleInput: true } })) })
  const item = { expectation: 'e1', check: 'c1', answer: 'broken', restsOn: ['r-first'] } as unknown as Case
  const visit: Visit = { id: 'trip', purpose: 'look', build: 'after', readings: [], values: login.values, steps }
  for (const question of [
    await app.jobs.challenge({ expectation, recording: login, item }, 180),
    await app.jobs.replacement(expectation, login, login, 60),
    await app.jobs.coverage([visit], 120),
  ]) {
    const text = JSON.stringify(job.params.parse(question))
    expect(text).not.toContain('mock-')
    expect(text).toContain('[private]')
  }
  expect(login.steps[1]).toMatchObject({ text: 'mock-input' })
})

test('a reading keeps its exact numbers and hides quoted secrets in JSON', async () => {
  await using app = await bakery()
  await app.play('first', 'first', 'after')
  const reading = app.facts.readings[0]!
  if (reading.state !== 'read') throw new Error('Expected a value')
  reading.value = '[9007199254740993,' + JSON.stringify(recipe.environment.API_KEY) + ']'
  const question = await app.jobs.coverage([], 120)
  expect(question.attempts[0]!.readings[0]).toMatchObject({ value: '[9007199254740993,"[API_KEY]"]' })
})
