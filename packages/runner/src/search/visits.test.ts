import { describe, expect, test } from 'vitest'
import { type Call, check, closed, count, counted, kept, list, missing, pantry, promise, promises, stock, wholeStock } from '../../../../tests/pantry.ts'

// Per saves first, and then Ida sends what she has typed into the page that she opened before.
const overwritten = check({
  expectation: 'e1', ifBroken: 'A change of somebody else is overwritten',
  steps: [
    { as: 'Ida', do: 'open', path: '/jars/1' },
    { as: 'Per', do: 'open', path: '/jars/1' },
    { as: 'Per', do: 'type', role: 'textbox', name: 'Left', text: '5' },
    { as: 'Per', do: 'click', role: 'button', name: 'Save' },
    { as: 'Ida', do: 'type', role: 'textbox', name: 'Left', text: '7' },
    { as: 'Ida', do: 'press', key: 'Enter', deciding: true },
  ],
  readings: { left: { as: 'Per', path: '/jars/1', role: 'textbox', name: 'Left' } },
  checks: [{ id: 'theirs', reading: 'left', equals: '5' }],
  control: { number: 6, step: { as: 'Ida', do: 'request', method: 'PUT', path: '/jars/1', body: { left: 7 } } },
})

describe('pnpm verify with repairs and repeated visits', { timeout: 120_000 }, () => {
  test('a fresh replay of the same case can settle what the earlier run could not read', async () => {
    await using app = await pantry({}, { count: 'Closed jars: 2' })
    const cannot: Call = ['cannot', {
      expectation: 'e1', reason: 'cannot be read', details: 'The number cannot be read here.', remedy: 'Check the label.',
    }]
    const word = { word: 'explained', because: 'The number is still there in other words.' }
    const first = await app.verify({ search: [list(count), counted('e1'), cannot], word })
    expect(first.run.answer).toBe('could not check')
    await app.build('fixed', { count: '2 closed jars' })
    const same = [list(count), counted('e1')]
    const fixed = await app.verify({ search: same, rest: same }, { earlier: 'runs/1', after: 'fixed' })
    expect(fixed.run).toMatchObject({ answer: 'works', lastLook: true, gaps: [], cases: [{ answer: 'works' }] })
    expect(fixed.run.recordings).toHaveLength(1)
  })

  test('what an earlier run could not measure is settled by a case of the fix that reads it', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const message = promises[2]!
    const counts = { ...count, sources: [{ from: 'message', words: message } as const] }
    const cannot: Call = ['cannot', { expectation: 'e1', reason: 'cannot measure', details: 'No check knows this number.', remedy: 'Count the jars.' }]
    const first = await app.verify({ search: [list(counts), cannot] }, { message })
    expect(first.run.gaps).toContainEqual(expect.objectContaining({ expectation: 'e1', reason: 'cannot measure' }))
    const { exitCode, run } = await app.verify({ search: [list({ ...counts, sources: [] }), counted('e1')] }, { earlier: 'runs/1', message: 'Tidy up the rest' })
    expect(run).toMatchObject({ answer: 'works', gaps: [], cases: [{ expectation: 'e1', answer: 'works' }] })
    expect(exitCode).toBe(0)
  })

  test('a case that opens the page cannot stand in for the speed that nobody could measure', async () => {
    await using app = await pantry({}, { note: 'Faster' })
    const message = 'The stock list loads faster.'
    const source = { from: 'message', words: message } as const
    const speed = promise('speed', message, { sources: [source] })
    const reason = { expectation: 'e1', reason: 'cannot measure', details: 'There is no way to measure speed.', remedy: 'Open it on both builds.' }
    await app.verify({ search: [list(speed), ['cannot', reason]] }, { message })

    const details = 'Nothing here can tell which build is faster.'
    const { exitCode, run } = await app.verify({
      search: [list(speed), wholeStock], missed: [{ source }], rest: [list({ ...speed, sources: [] }), ['cannot', { ...reason, details }]],
    }, { earlier: 'runs/1', message: 'Tidy up the rest' })
    expect(run).toMatchObject({ answer: 'could not check', cases: [{ answer: 'works' }] })
    expect(run.gaps).toMatchObject([{ expectation: 'e1', details }])
    expect(exitCode).toBe(2)
  })

  test('a fix can bring back the jars and break the count', async () => {
    await using app = await pantry({}, { stock: 'closed' })
    await app.verify({ search: [list(stock), wholeStock] })
    await app.build('fixed', { count: '3 closed jars' })
    const { output, exitCode, run } = await app.verify({ search: [list(count), counted('e2')] }, { earlier: 'runs/1', after: 'fixed' })
    expect(output).toMatch(/^BROKEN {2}Tidy up the queries, with its fix\n\nbroken {2}The start page counts the closed jars wrong\n/)
    expect(output).toContain('works   ' + promises[0])
    expect(exitCode).toBe(1)
    expect(run.cases.map(c => c.answer)).toEqual(['works', 'broken'])
  })

  test('what somebody has decided stays decided on the next two fixes, also when another case shows it', async () => {
    await using app = await pantry({}, { stock: 'closed' })
    // The title holds without the step too, and it is read on the page that the jars have opened.
    const titled = check({
      expectation: 'e1', ifBroken: missing,
      steps: [
        { as: 'Ida', do: 'open', path: '/' },
        { as: 'Ida', do: 'request', method: 'PUT', path: '/jars/1', body: { left: 7 }, deciding: true },
      ],
      readings: {
        jars: { as: 'Ida', path: '/stock', in: { heading: 'Stock list' }, column: ['Jar', 'Left'] }, title: { as: 'Ida', role: 'heading' },
      },
      checks: [
        { id: 'all', reading: 'jars', equals: [['Plums', '7'], ['Beans', '9'], ['Pears', '4']] }, { id: 'title', reading: 'title', equals: 'Stock list' },
      ],
    })
    const first = await app.verify({ search: [list(stock), titled] })
    expect(first.run.cases).toMatchObject([{ check: 'c1', answer: 'broken' }, { check: 'c2', answer: 'works' }])
    const words = 'Opened jars are meant to be gone.'
    const word = { word: 'explained', because: 'Only the opened jar is gone.', proof: { decision: missing } }
    const second = await app.verify({ search: [list(stock, count), titled, wholeStock, counted('e2')], word }, {
      earlier: 'runs/1', decisions: [{ title: missing, words }],
    })
    await app.build('later', { stock: 'closed', note: 'Other words' })
    const third = await app.verify({ search: [list(count), counted('e2')], word }, { earlier: 'runs/2', after: 'later' })
    for (const { output, exitCode, run } of [second, third]) {
      expect(output).toMatch(/^WORKS /)
      expect(output).toMatch(/intended *Opened jars are missing from the stock list\n *“Opened jars are meant to be gone\.”/)
      expect(output).toContain(promises[0] + ' (Only the opened jar is gone.)')
      expect(output).not.toMatch(/^(?:broken|open|works) +(?:Opened|The stock)/m)
      expect(exitCode).toBe(0)
      expect(run.accepted).toMatchObject([{ check: 'c1' }])
      expect(run.recordings).toHaveLength(3)
      expect(run.validations).toMatchObject([{ check: 'c3', word: 'explained', proof: { decision: missing } }])
    }
  })

  test('a second try after going back overwrites what the first one with the keyboard had spared', async () => {
    await using app = await pantry({}, { again: true })
    const { output, exitCode, run } = await app.verify({ search: [list(kept), overwritten] })
    expect(run.cases).toMatchObject([{ check: 'c1', answer: 'works' }, { check: 'c2', answer: 'broken' }])
    expect(output).toContain('6. Ida presses “Enter”\n                   7. Ida goes back\n                   8. Ida clicks button “Save”\n')
    expect(output).toMatch(/Expected {3}"5"\n {8}Found {6}"7"/)
    expect(exitCode).toBe(1)
  })

  test('a visit that could not go on leaves nothing open, unless the app failed in it', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const visit = (step: object): Call[] => [
      list(stock), ['begin', { build: 'after' }], ['act', { steps: [{ as: 'Ida', ...step }] }, 'refused'], ['end', {}], wholeStock,
    ]
    const download = await app.verify({ search: visit({ do: 'open', path: '/copy.csv' }) })
    expect(download.run.attempts).toContainEqual(expect.objectContaining({ purpose: 'look', reason: 'effect unknown' }))
    expect(download.run).toMatchObject({ answer: 'works', gaps: [] })
    const crash = await app.verify({ search: visit({ do: 'request', method: 'PUT', path: '/jars/1' }) })
    expect(crash.run).toMatchObject({ answer: 'could not check', gaps: [{ reason: 'effect unknown', untried: ['the rest of a visit to the new build'] }] })
  })

  test('a visit that showed a bug is played again as a whole when the short case misses it', async () => {
    await using app = await pantry({}, { opens: true })
    const [name, short] = counted('e1')
    const { output, exitCode, run } = await app.verify({ search: [
      list(count), ['begin', { build: 'after' }], ['act', { steps: [{ as: 'Ida', do: 'open', path: '/stock' }] }],
      ['read', { readings: closed }], ['end', {}], [name, { ...short, seen: true }],
    ] })
    expect(run.cases).toMatchObject([{ check: 'c1', answer: 'works' }, { check: 'c2', answer: 'broken', failed: 5 }])
    expect(output).toMatch(/^BROKEN /)
    expect(output).toContain('Steps      1. Ida opens /stock\n                   2. Ida opens /\n')
    expect(exitCode).toBe(1)
  })
})
