import { describe, expect, test } from 'vitest'
import { allJars, type Call, check, count, counted, list, missing, pantry, stock, wholeStock } from '../../../../tests/pantry.ts'

// Keep these long repairs separate from the other repeated visits so Vitest can schedule both files.
describe('pnpm verify with repairs and repeated visits', { timeout: 120_000 }, () => {
  test('missing jars are found without a written case and confirmed by a second reader, and the fix earns works', async () => {
    await using app = await pantry({}, { stock: 'closed' })
    const first = await app.verify({ search: [list(stock), wholeStock] })
    expect(first.output).toMatch(/^BROKEN {2}Tidy up the queries\n\nbroken {2}Opened jars are missing from the stock list\n/)
    expect(first.progress).toEqual([
      'Tidy up the queries', 'Both builds are running', '1 promise to check', 'Being checked: ' + missing, 'Broken so far: ' + missing, 'Done',
    ])
    expect(first.exitCode).toBe(1)
    expect(first.run).toMatchObject({ answer: 'broken', gaps: [], listFinished: true, validations: [{ word: 'real' }] })

    await app.build('fixed', { note: 'Every jar again' })
    const fix = { earlier: 'runs/1', after: 'fixed', message: 'List the opened jars again' }
    const offline = await app.verify('signed out', fix)
    expect(offline.run.cases).toMatchObject([{ check: 'c1', answer: 'works', previous: { answer: 'broken' } }])
    expect(offline.run.gaps).toMatchObject([{ reason: 'no model' }])
    const fixed = await app.verify({ search: [list(count), counted('e2')] }, fix)
    expect(fixed.output).toMatch(/^WORKS {2}Tidy up the queries, with its fix\n/)
    expect(fixed.output).toContain('With the bug 2 of 3, now 3 of 3')
    expect(fixed.progress).toEqual([
      'Tidy up the queries, with its fix', 'Both builds are running', '1 promise to check', '2 promises to check', 'Done',
    ])
    expect(fixed.exitCode).toBe(0)
    expect(fixed.run).toMatchObject({ answer: 'works', lastLook: true, coverage: { gaps: [], covered: [{}, {}] } })
  })

  test('what an earlier run left open stays open until a case of the fix has settled it', async () => {
    await using app = await pantry({}, { count: 'Closed jars: 2' })
    const cannot: Call = ['cannot', {
      expectation: 'e1', reason: 'cannot be read', details: 'The number cannot be read here.', remedy: 'Look at the start page.',
    }]
    const word = { word: 'explained', because: 'The number is still there in other words.' }
    const jars = check({ expectation: 'e2', ...allJars })
    const first = await app.verify({ search: [list(count, stock), counted('e1'), cannot], word, rest: [] })
    const untried = { expectation: 'e2', details: 'This promise has not been fully checked.' }
    expect(first.run.gaps).toMatchObject([{ reason: 'list not finished' }, { reason: 'cannot be read' }, { expectation: 'e1' }, untried])

    const fix = { earlier: 'runs/1', message: 'Tidy up the rest' }
    const other = await app.verify({ search: [list(stock), jars], rest: [], word }, fix)
    expect(other.run.gaps.map(g => g.expectation)).toEqual([undefined, 'e1', 'e1'])
    expect(other.output).toContain('The number cannot be read here.')

    const { exitCode, run } = await app.verify({
      search: [list({ ...count, sources: [] }, { ...stock, sources: [] }), counted('e1', { says: '2', replaces: 'c1' }), jars], word,
      comparison: { answer: 'whole', why: 'Only the words around the number are gone.' },
    }, fix)
    expect(run).toMatchObject({ answer: 'works', gaps: [] })
    expect(exitCode).toBe(0)
  })
})
