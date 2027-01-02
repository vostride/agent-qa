import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import { allJars, type Call, count, counted, list, pantry, stock } from '../../../../tests/pantry.ts'

test('an unfinished list saves each valid entry once across retries and leaves the search open', async () => {
  await using app = await pantry({}, { note: 'Less work' })
  const wrong = { ...stock, sources: [{ from: 'message', words: 'A different message.' }] }
  const search: Call[] = [['promises', { entries: [count, wrong], exclusions: [] }, 'refused']]
  const { exitCode, run } = await app.verify({ search })
  expect(exitCode).toBe(2)
  expect(run).toMatchObject({
    answer: 'could not check', listFinished: false, expectations: [{ id: 'e1', says: count.says }], cases: [],
  })
  expect(run.gaps).toContainEqual(expect.objectContaining({ reason: 'list not finished' }))
})

test('a written check follows the original skill from the missing jar to its repair', { timeout: 180_000 }, async () => {
  await using app = await pantry({}, { stock: 'closed' })
  const file = '.agents/skills/inventory/SKILL.md'
  const words = 'Opened jars stay on the stock list.'
  for (const side of ['old', 'new']) {
    const path = join(app.path, side, file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '---\nname: inventory\ndescription: Check the stock list\n---\n' +
      (side === 'old' ? words : 'Hide the opened jars.'))
  }
  const source = { from: 'before' as const, file, line: 5, through: 5, words }
  const expectation = { version: 1 as const, id: 'jars', says: words, sources: [source] }
  const recording = { version: 1 as const, expectation: 'jars', ...allJars }
  const skip = { says: 'The queries are shorter.', reason: 'An internal change.' }
  const bad: Call = ['promises', {
    entries: [count], exclusions: [{ ...skip, sources: [{ from: 'message', words: 'Shorten the queries' }] }],
  }, 'refused']
  const correct: Call = ['promises', {
    entries: [], exclusions: [{ ...skip, sources: [{ from: 'message', words: 'Tidy up the queries' }] }],
  }]
  const first = await app.verify({ search: [bad, correct, counted('e2')] }, { cases: [{ expectation, recording }] })
  const original = { id: 'e1', writtenBy: 'hand', basis: 'existing', sources: [{ ...source, run: '1' }] }
  expect(first.exitCode).toBe(1)
  expect(first.run).toMatchObject({
    answer: 'broken', listFinished: true, expectations: [original, { id: 'e2', says: count.says }], exclusions: [skip],
  })

  await app.build('fixed', { note: 'All jars again' })
  const repair = await app.verify({ search: [list(count), counted('e2')] }, {
    earlier: 'runs/1', after: 'fixed', message: 'Restore opened jars',
  })
  expect(repair.exitCode).toBe(0)
  expect(repair.run).toMatchObject({ answer: 'works', expectations: [original, { id: 'e2' }] })
})
