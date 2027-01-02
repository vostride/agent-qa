import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import type { Recording, Step } from '@vostride/protocol/cases'
import type { Failure, Reading, StepResult, Trace } from '@vostride/protocol/facts'
import { type Call, check, closed, count, counted, kept, list, missing, pantry, promise, promises, stock, wholeStock } from '../../../../tests/pantry.ts'
import { checkedVisit } from './visits.ts'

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

describe('pnpm verify with repairs and repeated visits', { timeout: 180_000 }, () => {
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

  test('only checking the effect of the same confirmed action settles an interrupted visit', async () => {
    await using app = await pantry({ discard: 'Really?' }, { note: 'Clear the shelf' })
    const message = 'Discard takes the chosen jar off the shelf.'
    const entry = promise('discard', message, { action: 'Discard a jar', sources: [{ from: 'message', words: message }] })
    const open = { as: 'Ida', do: 'open', path: '/shelf' } as const
    const discard = (record: string) => ({ as: 'Ida', do: 'click', role: 'button', name: 'Discard', in: { record } } as const)
    const visit = (record: string, build = 'after', ...first: string[]): Call[] => [
      ['begin', { build }], ['act', { steps: [...first.map(path => ({ ...open, path })), open, discard(record)] }, 'refused'], ['end', {}],
    ]
    const subject = { expectation: 'e1', ifBroken: 'The jar is still on the shelf' }
    const plums = { ...discard('Plums'), dialog: 'accept' } as const
    const remove = check({
      ...subject, steps: [open, { ...plums, deciding: true }], readings: { jars: { as: 'Ida', column: 'Jar' } },
      checks: [{ id: 'remaining', reading: 'jars', equals: ['Beans', 'Pears'] }],
    })
    // Each build asks in its own words, and the second visit looks at two other pages first.
    const search = [list(entry), ...visit('Plums', 'before'), ...visit('Plums', 'after', '/', '/shelf', '/stock'), remove]
    const complete = await app.verify({ search }, { message })
    expect(complete.run).toMatchObject({ answer: 'works', gaps: [], cases: [{ answer: 'works' }] })
    expect(complete.exitCode).toBe(0)
    expect(complete.run.attempts.slice(0, 2)).toMatchObject([{ build: 'before', reason: 'effect unknown' }, { build: 'after', reason: 'effect unknown' }])

    const cancel = check({
      ...subject, steps: [open, { ...discard('Pears'), deciding: true, dialog: 'dismiss' }],
      readings: { action: { as: 'Ida', in: { record: 'Pears' }, column: 'Action' } },
      checks: [{ id: 'kept', reading: 'action', equals: 'Kept' }],
    })
    const title = check({
      ...subject, steps: [open, { ...discard('Pears'), dialog: 'accept' }], readings: { title: { as: 'Ida', role: 'heading' } },
      checks: [{ id: 'title', reading: 'title', equals: 'Shelf' }],
    })
    const beforeUpdate = check({
      ...subject, steps: [open, { ...discard('Pears'), deciding: true, dialog: 'accept' }, { do: 'update' }],
      readings: { jars: { as: 'Ida', column: 'Jar' } }, checks: [{ id: 'left', reading: 'jars', equals: ['Plums', 'Beans'] }],
    })
    await app.build('fixed', { note: 'Rearrange the shelf' })
    const { run, exitCode } = await app.verify({
      // Whoever opens the sign-in of Per goes on as Per.
      search: [list(entry), ...visit('Plums'), ...visit('Pears'), ...visit('Plums', 'after', '/as?name=per'), remove, cancel, title, beforeUpdate],
    }, { earlier: 'runs/1', after: 'fixed', message })
    expect(run.cases[0]?.previous?.control).toBe('without the deciding step')
    expect(run.cases.map(c => c.answer)).toEqual(['works', 'works', 'works', 'works'])
    const interrupted = { reason: 'effect unknown', details: 'An unexpected dialog interrupted the action.' }
    expect(run.gaps).toMatchObject([interrupted, interrupted])
    expect(exitCode).toBe(2)
  })

  test('a case that goes the same way settles a visit, also past a field that the change adds', async () => {
    await using app = await pantry({}, { copy: 'asks', reason: true })
    const message = 'Discard asks for a reason, and Copy adds a row.'
    const entry = promise('reason', message, { action: 'Discard a jar', sources: [{ from: 'message', words: message }] })
    const as = 'Ida'
    const open = (path: string) => ({ as, do: 'open', path }) as const
    // Each attempt gets another address for the same shelf.
    const way = [open('/latest'), { as, do: 'choose', role: 'combobox', name: 'Reason', option: 'Empty' }] as const
    const discard = { as, do: 'click', role: 'button', name: 'Discard', in: { record: 'Plums' } } as const
    const copy = { as, do: 'click', role: 'button', name: 'Copy' } as const
    const yes = { dialog: 'accept', deciding: true } as const
    const visit = (...steps: object[]): Call[] => [['begin', { build: 'after' }], ['act', { steps }, 'refused'], ['end', {}]]
    const { run, exitCode } = await app.verify({ search: [
      // Whoever opens the own sign-in stays the same person.
      list(entry), ...visit(open('/as?name=ida'), ...way, discard),
      ...visit(open('/copies'), { ...copy, makes: { name: 'job', key: 'Number', where: { File: 'Download' } } }),
      check({
        expectation: 'e1', ifBroken: 'The jar remains', steps: [...way, { ...discard, ...yes }],
        readings: { jars: { as, column: 'Jar' } }, checks: [{ id: 'left', reading: 'jars', equals: ['Beans', 'Pears'] }],
      }),
      // This one reads all rows with the column that the visit asked for.
      check({
        expectation: 'e1', ifBroken: 'The copy is missing', steps: [open('/copies'), { ...copy, ...yes }],
        readings: { copies: { as, column: ['Number', 'File'] } }, checks: [{ id: 'all', reading: 'copies', equals: [['1', 'Sent'], ['2', 'Download']] }],
      }),
    ] }, { message })
    expect(run.attempts.filter(t => t.purpose === 'look' && t.reason === 'effect unknown')).toHaveLength(2)
    expect(run).toMatchObject({ answer: 'works', gaps: [], cases: [{ answer: 'works' }, { answer: 'works' }] })
    expect(exitCode).toBe(0)
  })

  test('Back must return to the same jar and a sign-in still changes who discards it', async () => {
    await using app = await pantry({}, { note: 'Show one jar' })
    const message = 'Discard removes the jar.'
    const entry = promise('discard', message, { action: 'Discard', sources: [{ from: 'message', words: message }] })
    const as = 'Ida'
    const open = (path: string) => ({ as, do: 'open', path }) as const
    const backTo = (jar: number) => [open('/shelf/' + jar), open('/stock'), { as, do: 'back' }] as const
    const discard = { as, do: 'click', role: 'button', name: 'Discard' } as const
    const visit = (jar: number, ...first: object[]): Call[] => [
      ['begin', { build: 'after' }], ['act', { steps: [...first, ...backTo(jar), discard] }, 'refused'], ['end', {}],
    ]
    const remove = check({
      expectation: 'e1', ifBroken: 'The jar remains', steps: [...backTo(1), { ...discard, dialog: 'accept', deciding: true }],
      readings: { jars: { as, column: 'Jar' } }, checks: [{ id: 'left', reading: 'jars', equals: [] }],
    })
    const { run } = await app.verify({ search: [
      list(entry), ...visit(1), ...visit(2), ...visit(1, open('/as?name=per&next=/')),
      ...visit(1, { as, do: 'request', method: 'GET', path: '/as?name=per' }), remove,
    ] }, { message })
    expect(run.cases).toMatchObject([{ answer: 'works' }])
    expect(run.gaps.map(g => g.details)).toEqual(Array(3).fill('An unexpected dialog interrupted the action.'))
  })

  test('the same name can stand for different jars from one delivery', async () => {
    await using app = await pantry({}, { note: 'Unpack both jars' })
    const message = 'Discard removes the chosen jar.'
    const entry = promise('discard', message, { action: 'Discard', sources: [{ from: 'message', words: message }] })
    const as = 'Ida'
    const open = { as, do: 'open', path: '/shelf/1' } as const
    const unpack = (jar: string) => ({
      as, do: 'click', role: 'button', name: 'Unpack', makes: { name: 'jar', key: 'Jar', where: { Jar: jar } },
    } as const)
    const discard = { as, do: 'click', role: 'button', name: 'Discard', in: { record: '{jar}' } } as const
    const visit = (jar: string): Call[] => [
      ['begin', { build: 'after' }], ['act', { steps: [open, unpack(jar), discard] }, 'refused'], ['end', {}],
    ]
    const remove = check({
      expectation: 'e1', ifBroken: 'The jar remains', steps: [open, unpack('Corn'), { ...discard, dialog: 'accept', deciding: true }],
      readings: { jars: { as, column: 'Jar' } }, checks: [{ id: 'left', reading: 'jars', equals: ['Plums', 'Peaches'] }],
    })
    const { run } = await app.verify({ search: [list(entry), ...visit('Peaches'), ...visit('Corn'), remove] }, { message })
    expect(run).toMatchObject({ answer: 'could not check', gaps: [{ details: 'An unexpected dialog interrupted the action.' }], cases: [{ answer: 'works' }] })
  })

  describe('when a visit tries to create a copy', () => {
    const message = 'Copy adds a Download link to the new row.'
    const entry = promise('copy', message, { action: 'Copy', sources: [{ from: 'message', words: message }] })
    const as = 'Ida'
    const open = { as, do: 'open', path: '/copies' } as const
    const copy = { as, do: 'click', role: 'button', name: 'Copy' } as const
    const made = (where: Record<string, string>) => ({ ...copy, dialog: 'accept', makes: { name: 'job', key: 'Number', where } }) as const
    const visit = (step: object): Call[] => [['begin', { build: 'after' }], ['act', { steps: [open, step] }, 'refused'], ['end', {}]]
    const steps = [open, made({}), { as, do: 'wait', row: '{job}', column: 'File', is: 'Download' } as const]
    const link = check({
      expectation: 'e1', ifBroken: 'The copy has no link', steps,
      readings: { link: { as, in: { record: '{job}' }, column: 'File' } },
      checks: [{ id: 'shown', reading: 'link', equals: 'Download' }],
    })
    test('a case that waits for the new row and reads it settles the visit even if only the new build has the button', async () => {
      await using app = await pantry({ copy: 'missing' }, { copy: 'asks' })
      const number = check({
        expectation: 'e1', ifBroken: 'The copy has no number', steps,
        readings: { number: { as, in: { record: '{job}' }, column: 'Number' } }, checks: [{ id: 'number', reading: 'number', equals: '2' }],
      })
      const { run, exitCode } = await app.verify({ search: [list(entry), ...visit(copy), ...visit(made({ File: 'Ready' })), number] }, { message })
      expect(run.attempts.filter(t => t.purpose === 'look' && t.reason === 'effect unknown')).toHaveLength(2)
      expect(run).toMatchObject({ answer: 'works', gaps: [], cases: [{ answer: 'works' }] })
      expect(exitCode).toBe(0)
    })

    test('the case must check the requested column even when the question came first', async () => {
      await using app = await pantry({}, { copy: 'asks' })
      const number = made({ Number: '7' })
      const { run } = await app.verify({ search: [list(entry), ...visit(number), ...visit({ ...copy, makes: number.makes }), link] }, { message })
      expect(run).toMatchObject({ answer: 'could not check', gaps: [{ reason: 'effect unknown' }, { reason: 'effect unknown' }], cases: [{ answer: 'works' }] })
    })

    test('a change in the original row does not prove a new row appeared', async () => {
      await using app = await pantry({ copy: 'marks original' }, { copy: 'marks original', note: 'Label the original' })
      const original = check({
        expectation: 'e1', ifBroken: 'The original is not marked', steps: [open, { ...copy, dialog: 'accept', deciding: true }],
        readings: { file: { as, in: { record: '1' }, column: 'File' } }, checks: [{ id: 'marked', reading: 'file', equals: 'Copied' }],
      })
      const requested = visit({ ...copy, makes: made({ File: 'Download' }).makes })
      const first = await app.verify({ search: [list(entry), ...requested, original] }, { message })
      await app.build('fixed', { copy: 'marks original', note: 'Keep the label' })
      const fixed = await app.verify({ search: [list(entry), ...requested] }, { earlier: 'runs/1', after: 'fixed', message })
      for (const { run, exitCode } of [first, fixed]) {
        expect(run).toMatchObject({ answer: 'could not check', gaps: [{ reason: 'effect unknown' }], cases: [{ answer: 'works' }] })
        expect(exitCode).toBe(2)
      }
    })

    test('reading the link in the new row settles the visit, and so does the same case in a fix', async () => {
      await using app = await pantry({}, { copy: 'asks' })
      const requested = visit({ ...copy, makes: made({}).makes })
      const download = check({
        expectation: 'e1', ifBroken: 'The copy has no link', steps: [open, { ...copy, dialog: 'accept', deciding: true }],
        readings: { link: { as, role: 'link', name: 'Download', in: { record: '2' } } }, checks: [{ id: 'linked', reading: 'link', equals: 'Download' }],
      })
      const first = await app.verify({ search: [list(entry), ...requested, download] }, { message })
      await app.build('fixed', { copy: 'asks', note: 'Copy it all' })
      const fixed = await app.verify({ search: [list(entry), ...requested] }, { earlier: 'runs/1', after: 'fixed', message })
      for (const { run, exitCode } of [first, fixed]) {
        expect(run.attempts).toContainEqual(expect.objectContaining({ purpose: 'look', reason: 'effect unknown' }))
        expect(run).toMatchObject({ answer: 'works', gaps: [], cases: [{ answer: 'works' }] })
        expect(exitCode).toBe(0)
      }
    })

    test('waiting for a row and checking only the page title leaves the result open', async () => {
      await using app = await pantry({}, { copy: 'asks' })
      const title = check({
        expectation: 'e1', ifBroken: 'The page lost its title', steps,
        readings: { title: { as, role: 'heading' } }, checks: [{ id: 'heading', reading: 'title', equals: 'Copies' }],
      })
      const { run } = await app.verify({ search: [list(entry), ...visit(copy), title] }, { message })
      expect(run).toMatchObject({ answer: 'could not check', gaps: [{ reason: 'effect unknown' }], cases: [{ answer: 'works' }] })
    })

    test('a literal extension input that matches the name of the new row does not check that row', async () => {
      await using app = await pantry({}, { copy: 'asks' })
      const folder = join(app.path, 'old', '.vostride/extensions')
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'mail.ts'), `
        export default api => api.registerReading('template', {
          description: 'Subject template', parameters: { field: 'Label' },
          execute: ({ field }) => field === '{job}' ? 'Queued' : 'Other',
        })
      `)
      const subject = check({
        expectation: 'e1', ifBroken: 'The subject is wrong', steps,
        readings: { title: { as, role: 'heading' }, subject: { as, read: 'mail template', with: { field: '{job}' } } },
        checks: [{ id: 'heading', reading: 'title', equals: 'Copies' }, { id: 'subject', reading: 'subject', equals: 'Queued' }],
      })
      const requested = visit({ ...copy, makes: made({}).makes })
      const { run, exitCode } = await app.verify({ search: [list(entry), ...requested, subject] }, { message })
      expect(run).toMatchObject({ answer: 'could not check', gaps: [{ reason: 'effect unknown' }], cases: [{ answer: 'works' }, { answer: 'works' }] })
      expect(exitCode).toBe(2)
    })

    test('two matching buttons on the old build leave the comparison unfinished', async () => {
      await using app = await pantry({ copy: 'ambiguous' }, { copy: 'asks' })
      const { run } = await app.verify({ search: [list(entry), ...visit(copy), link] }, { message })
      expect(run.attempts.find(t => t.purpose === 'before')?.reason).toBe('does not fit')
      expect(run).toMatchObject({ answer: 'could not check', gaps: [{ reason: 'effect unknown' }], cases: [{ answer: 'works' }] })
    })
  })

  test('a page that is a file or greets with a message leaves nothing open, but a failed write does', async () => {
    const greeting = 'Welcome to the pantry'
    await using app = await pantry({ greeting }, { greeting, note: 'All the jars' })
    const visit = (step: object): Call[] => [
      ['begin', { build: 'after' }], ['act', { steps: [step] }, 'refused'], ['end', {}],
    ]
    const file = { do: 'open', path: '/copy.csv' }
    const download = await app.verify({ search: [
      list(stock), ...visit({ as: 'Ida', ...file }), ...visit({ as: 'visitor', ...file }), ...visit({ as: 'Ida', do: 'open', path: '/' }), wholeStock,
    ] })
    expect(download.run.attempts).toContainEqual(expect.objectContaining({ purpose: 'look', reason: 'effect unknown' }))
    expect(download.run).toMatchObject({ answer: 'works', gaps: [] })
    const crash = await app.verify({ search: [list(stock), ...visit({ as: 'Ida', do: 'request', method: 'PUT', path: '/jars/1' }), wholeStock] })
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

describe('a case that works on the new build', () => {
  const as = 'Ida'
  const open = (path: string) => ({ as, do: 'open', path }) satisfies Step
  const discard = { as, do: 'click', role: 'button', name: 'Discard' } satisfies Step
  const way = [open('/shelf'), { as, do: 'choose', role: 'combobox', name: 'Reason', option: 'Empty' }] satisfies Step[]
  const done = { outcome: 'done' } as const
  const because = 'It did not go on.'
  const hash = 'a'.repeat(64)

  // The visit ended with a question. The case took these steps and answered yes.
  function settles(visited: Step[], steps: Step[], old: StepResult[], failures?: Failure[]) {
    const recording: Recording = {
      version: 1, expectation: 'e1', ifBroken: 'The jar remains', steps: [...steps, { ...discard, dialog: 'accept', deciding: true }],
      readings: { jars: { as, column: 'Jar' } }, checks: [{ id: 'c1', reading: 'jars', equals: ['Beans'] }],
    }
    const of = { expectation: 'e1', check: 'c1' }
    const dialog = { text: 'Discard jar?', answer: 'dismiss' } as const
    const results = (list: StepResult[]) => list.map((result, i) => ({ number: i + 1, result }))
    const trace: Trace = {
      id: 'visit', purpose: 'look', build: 'after', readings: [], reason: 'effect unknown',
      steps: [...visited, discard].map((step, i) => ({
        number: i + 1, step, result: step === discard ? { outcome: 'unknown', because, dialog } : done,
      })),
    }
    const first: Trace = {
      id: 'first', purpose: 'first', build: 'after', ...of, eligible: true, readings: ['f'],
      steps: results([...steps.map(() => done), { ...done, dialog: { ...dialog, answer: 'accept' } }]),
    }
    const control: Trace = { ...first, id: 'control', purpose: 'control', control: 'without the deciding step', readings: ['c'], steps: first.steps.slice(0, -1) }
    const eligible = old.every(r => r.outcome === 'done')
    const before: Trace = {
      id: 'before', purpose: 'before', build: 'before', ...of, eligible, reason: eligible ? undefined : 'does not fit',
      readings: eligible ? ['b'] : [], steps: results(old), failures,
    }
    const readings = [first, before, control].flatMap(({ id, build, purpose, control, readings, steps }) => readings.map(reading => ({
      id: reading, attempt: { id, purpose, control }, build, ...of, person: as, place: '/shelf', field: ['Jar'], state: 'read',
      value: control ? '["Plums","Beans"]' : '["Beans"]', step: steps.length,
    }) as Reading))
    return checkedVisit({ trace, last: [discard] }, {
      builds: { before: { folder: 'builds/before', hash }, after: { folder: 'builds/after', hash } },
      attempts: [first, before, control], readings, recordings: [recording], cases: [{ ...of, answer: 'works', restsOn: ['f'] }],
    }, { Ida: '/as?name=ida', Per: '/as?name=per' })
  }

  const after = (status: number) => ({ path: '/shelf', status })
  const error = (step: number): Failure => ({ id: 'error', kind: 'response', step, status: 500, place: '/shelf', details: 'The app returned HTTP 500.' })
  test.for<[string, boolean, StepResult[], Failure?]>([
    ['lacks the field', true, [{ outcome: 'not sent', because, absentUnder: 'Shelf' }]],
    ['lacks the page', true, [{ outcome: 'not sent', because, after: after(404) }]],
    ['shows something else on the way', true, [{ outcome: 'unknown', because, mismatch: true }]],
    ['fails at the click', true, [done, { outcome: 'unknown', because, after: after(500) }], error(3)],
    ['has the field twice', false, [{ outcome: 'not sent', because }]],
    ['has the button twice', false, [done, { outcome: 'not sent', because }]],
    ['does not answer on the way', false, [{ outcome: 'unknown', because }]],
    ['fails before the click', false, [{ outcome: 'not sent', because, after: after(500) }], error(2)],
  ])('and an old build that %s: settled is %s', ([, settled, old, failure]) => {
    expect(settles(way, way, [done, ...old], failure && [failure])).toBe(settled)
  })

  const own = open('/as?name=ida')
  const other = open('/as?name=per&next=/')
  test.for<[string, boolean, Step[], Step[]]>([
    ['the visit opened the own sign-in', true, [own], []],
    ['both opened the sign-in of Per', true, [other], [other]],
    ['only the visit opened the sign-in of Per', false, [other], []],
    ['the return address comes before the user in the sign-in of Per', false, [open('/as?next=/&name=per')], []],
    ['only the case went back to the own sign-in', false, [other], [other, own]],
  ])('and %s: settled is %s', ([, settled, visited, steps]) => {
    expect(settles([...visited, ...way], [...steps, ...way], [...steps, ...way, discard].map(() => done))).toBe(settled)
  })
})
