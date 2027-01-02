import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { Proposal, Source } from '@vostride/protocol/cases'
import { acceptPromises, announcement, cited, sources, unavailable, type Observations } from './sources.ts'

const request = 'Find books by author and language.'
const change = 'Borrowers can now renew their own loans.'
const later = 'Language follows later.'
const speed = 'The catalogue loads faster.'
const context = 'Nothing changes for readers.'
const original = { run: '4', from: 'message' as const, words: [change, later, speed, context].join(' ') }
const renewed = 'Renewing a book twice has no effect.'
const old = 'A loan lasts fourteen days.'
const moved = 'Readers can see their loans.'
const wrapped = 'Readers may renew a loan, unless someone has reserved it.'
const before = [
  '# Loans',
  '**Period.** ' + old + ' Renewal is not available.',
  '',
  moved,
  '',
  'Readers may renew a loan,',
  '  unless someone has reserved it.',
].join('\r\n')
const after = [
  '# Catalogue',
  moved,
  '',
  '**Period.** ' + old + ' ' + renewed,
].join('\n')

async function library() {
  const { path, remove } = await mkdtempDisposable(join(tmpdir(), 'library-'))
  const input = {
    before: join(path, 'before'), after: join(path, 'after'), previous: join(path, 'previous'),
    messages: [original], signal: new AbortController().signal,
  }
  for (const folder of [input.before, input.after, input.previous]) await mkdir(folder)
  await writeFile(join(input.before, 'README.md'), before)
  await writeFile(join(input.after, 'README.md'), after)
  await writeFile(join(input.before, 'loans.test.js'), renewed)
  await writeFile(join(input.after, 'loans.js'), 'return false')
  return { input, registry: await sources(input), [Symbol.asyncDispose]: remove }
}

function passage(from: 'before' | 'after', words: string, line: number, through = line) {
  return { from, file: 'README.md', words, line, through }
}

function proposal(id: string, ...sources: Source[]): Proposal {
  return { version: 1, id, says: 'A reader can renew a loan.', sources, as: 'Pat', surface: 'page', setup: 'An open loan.', action: 'Renew.' }
}

test('a handwritten case keeps its words but the runner assigns the ID, author and basis', async () => {
  await using app = await library()
  const entry = { version: 1 as const, id: 'local', says: old, sources: [{ ...passage('before', old, 2), under: 'Period' }] }
  const result = await acceptPromises(app.registry, { writtenBy: 'hand', entries: [entry] })
  expect(result.ids.get('local')).toBe('e1')
  expect(result.expectations).toEqual([{
    ...entry, id: 'e1', writtenBy: 'hand', basis: 'existing', sources: [{ ...entry.sources[0], run: '4' }],
  }])
  const forged = { ...entry, basis: 'current' }
  await expect(acceptPromises(app.registry, { writtenBy: 'hand', entries: [forged] })).rejects.toThrow(/basis/)
  const selfCertified = { ...proposal('local'), writtenBy: 'hand' }
  await expect(acceptPromises(app.registry, { writtenBy: 'session', entries: [selfCertified] })).rejects.toThrow(/writtenBy/)
})

test('a sentence can move or get a new neighbour without becoming new', async () => {
  await using app = await library()
  const { verify } = app.registry
  expect((await verify(passage('after', moved, 2))).basis).toBe('existing')
  expect((await verify(passage('after', old, 4))).basis).toBe('existing')
  expect((await verify(passage('before', 'Renewal is not available.', 2))).basis).toBe('existing')
  // Even a failing test in the earlier build does not make this an old promise.
  expect((await verify(passage('after', renewed, 4))).basis).toBe('current')
  expect((await verify({ ...passage('before', renewed, 1), file: 'loans.test.js' })).basis).toBe('idea')
})

test('line wrapping is allowed without losing a condition, line number or heading', async () => {
  await using app = await library()
  const { verify } = app.registry
  const source = { ...passage('before', wrapped, 6, 7), under: 'Loans' }
  expect((await verify(source)).basis).toBe('existing')
  for (const change of [
    { line: 4 }, { line: 7 }, { through: 6 }, { through: 8 }, { under: 'Period' },
    { words: 'Readers may renew a loan,' }, { words: 'unless someone has reserved it.' },
    { words: wrapped.toLowerCase() }, { words: wrapped.replace('a loan', 'a  loan') },
    { words: wrapped.slice(0, -1) }, { words: wrapped.replace('unless', 'when') },
  ]) {
    await expect(verify({ ...source, ...change })).rejects.toThrow(/README.md.*complete sentence/)
  }
  await expect(verify({ from: 'message', words: 'their own loans.' })).rejects.toThrow(/complete sentence/)
  await expect(verify({ from: 'request', words: change })).rejects.toThrow(/request/)
  await expect(verify({ from: 'fix', words: change })).rejects.toThrow(/fix/)
})

test('a wrapped number is part of the promise, even when it ends with a full stop', async () => {
  await using app = await library()
  const limit = 'The maximum number of loans is'
  await writeFile(join(app.input.before, 'README.md'), limit + '\n10.')
  await writeFile(join(app.input.after, 'README.md'), limit + '\n30.')
  const request = limit + '\n30. Renewals count too.\n\nTasks\n1. Borrow a book\n2. Reserve a book'
  const { verify } = await sources({ ...app.input, request })
  expect((await verify(passage('after', limit + ' 30.', 1, 2))).basis).toBe('current')
  await expect(verify(passage('after', limit, 1))).rejects.toThrow(/complete sentence/)
  await expect(verify({ from: 'request', words: limit })).rejects.toThrow(/complete sentence/)
  expect((await verify({ from: 'request', words: limit + ' 30.' })).basis).toBe('current')
  expect((await verify({ from: 'request', words: 'Borrow a book' })).basis).toBe('current')
})

test('moving a limit into a list keeps it old, but changing the wrapped number makes it new', async () => {
  await using app = await library()
  const before = 'Staff can borrow up to 30.\n\n- Readers can borrow up to\n  10. Renewals count too.'
  const after = '1. Readers can borrow up to\n   30. Renewals count too.\n2. Staff can borrow up to\n   30. Renewals count too.'
  await writeFile(join(app.input.before, 'README.md'), before)
  await writeFile(join(app.input.after, 'README.md'), after)
  const { verify } = await sources(app.input)
  const raised = await verify(passage('after', 'Readers can borrow up to 30.', 1, 2))
  const moved = await verify(passage('after', 'Staff can borrow up to 30.', 3, 4))
  expect([raised.basis, moved.basis]).toEqual(['current', 'existing'])
  await expect(verify(passage('after', 'Readers can borrow up to', 1))).rejects.toThrow(/complete sentence/)
})

test('wrapping a comparison cannot add or remove its greater-than sign', async () => {
  await using app = await library()
  const request = 'Allow renewals for balances\n> 10.'
  await writeFile(join(app.input.after, 'README.md'), request + '\n\n> ' + old)
  const { verify } = await sources({ ...app.input, request })
  await expect(verify({ from: 'request', words: 'Allow renewals for balances 10.' })).rejects.toThrow(/complete sentence/)
  expect((await verify({ from: 'request', words: 'Allow renewals for balances > 10.' })).basis).toBe('current')
  await expect(verify({ from: 'message', words: '> ' + change })).rejects.toThrow(/complete sentence/)
  await expect(verify(passage('after', 'Allow renewals for balances 10.', 1, 2))).rejects.toThrow(/complete sentence/)
  expect((await verify(passage('after', old, 4))).basis).toBe('existing')
})

test('a request still counts when the message defers part of it', async () => {
  await using app = await library()
  const registry = await sources({ ...app.input, request })
  const ask: Source = { from: 'request', words: request }
  const defer: Source = { from: 'message', words: later }
  const book = proposal('mine', ask, defer, passage('after', moved, 2))
  const result = await acceptPromises(registry, { writtenBy: 'session', entries: [book] })
  const saved = result.expectations[0]!
  expect(saved.basis).toBe('current')
  expect(saved.sources.map(s => s.words)).toEqual([request, later, moved])
  await expect(announcement(registry, saved, defer, false)).rejects.toThrow(/cannot be withdrawn/)
  const missing = await acceptPromises(registry, { writtenBy: 'session', entries: [proposal('first', defer)] })
  expect(missing.wrong).toEqual([expect.stringMatching(/Include the request/)])
  expect(missing.ids.get('first')).toBe('e1')
  await expect(registry.verify({ from: 'request', words: 'Find books by author' })).rejects.toThrow(/complete sentence/)
})

test('a replacement needs an announcement, and only a human can dismiss a known finding', async () => {
  await using app = await library()
  const entries = [proposal('renew', passage('before', 'Renewal is not available.', 2))]
  const { expectations } = await acceptPromises(app.registry, { writtenBy: 'session', entries })
  const saved = expectations[0]!
  const message: Source = { from: 'message', words: change }
  expect(await announcement(app.registry, saved, message, false)).toEqual({ ...message, run: '4' })
  await expect(announcement(app.registry, saved, message, true)).rejects.toThrow(/cannot be withdrawn/)
  await expect(announcement(app.registry, saved, passage('after', renewed, 4), false)).rejects.toThrow(/announces/)
  await expect(announcement(app.registry, saved, { from: 'message', words: context }, false)).rejects.toThrow(/announces/)
})

test('page statements and old abilities need runner evidence for the right build and person', async () => {
  await using app = await library()
  const page: Source = { from: 'page', observation: 'view', build: 'after', words: 'You have two loans.' }
  const button: Source = { from: 'page', observation: 'click', build: 'before', words: 'Renew loan' }
  const action = { number: 2, step: { do: 'click', as: 'Pat', role: 'button', name: 'Renew loan' }, result: { outcome: 'done' } } as const
  const observations: Observations = new Map([
    ['view', { as: 'Pat', build: 'after', text: 'Account\n\nYou have two loans.' }],
    ['click', { as: 'Pat', build: 'before', action }],
    ['covered', { as: 'Pat', build: 'before', action: { ...action, result: { outcome: 'not sent', because: 'covered' } } }],
  ] as const)
  const list = { writtenBy: 'session' as const, entries: [proposal('x', page, button)], observations }
  const result = await acceptPromises(app.registry, list)
  expect(result.expectations[0]?.basis).toBe('existing')
  for (const entry of [
    proposal('x', { ...page, observation: 'missing' }), proposal('x', { ...page, build: 'before' }),
    proposal('x', { ...button, observation: 'covered' }),
    proposal('x', { ...button, words: 'Renew all loans' }), { ...proposal('x', button), as: 'Kai' },
  ]) {
    const refused = await acceptPromises(app.registry, { ...list, entries: [entry] })
    expect(refused.wrong).toEqual([expect.stringMatching(/observation|observed action/)])
    expect(refused.expectations).toEqual([])
  }
})

test('a page wrap cannot turn a conditional benefit into a general one', async () => {
  await using app = await library()
  const quote: Source = { from: 'page', observation: 'policy', build: 'after', words: 'Delivery is free' }
  const observations = new Map([['policy', { as: 'visitor', build: 'after' as const, text: 'Delivery is free\nonly on weekends.' }]])
  await expect(app.registry.verify(quote, { observations })).rejects.toThrow(/complete sentence/)
  const full = await app.registry.verify({ ...quote, words: 'Delivery is free only on weekends.' }, { observations })
  expect(full.basis).toBe('existing')
})

test('a bold condition in a document stays part of the sentence', async () => {
  await using app = await library()
  const sentence = '**Only librarians** can remove a book.'
  const condition = '**For librarians:** You can publish.'
  await writeFile(join(app.input.after, 'README.md'), [sentence, condition].join('\n\n'))
  const registry = await sources(app.input)
  await expect(registry.verify(passage('after', 'can remove a book.', 1))).rejects.toThrow(/complete sentence/)
  await expect(registry.verify(passage('after', 'You can publish.', 3))).rejects.toThrow(/complete sentence/)
  expect((await registry.verify(passage('after', sentence, 1))).basis).toBe('current')
})

test('a point of a list, a cell and a bold sentence can each be quoted alone', async () => {
  await using app = await library()
  const words = [
    'Loans', '', '## Summary', 'Loans have a page.', '', '- Readers can renew a loan', '- A fine is shown,', '  unless it is paid', '1. **Search:** Finds authors',
  ].join('\n')
  const table = ['| Who | May |', '| --- | --- |', '| Reader | renew a loan. If nothing changes, the date stays |']
  await writeFile(join(app.input.after, 'README.md'), ['**Your loans stay private.** Nobody else sees them.', '', '- **Fines.** A fine is shown.', ...table, '- **Search:** Finds authors'].join('\n'))
  const { verify } = await sources({ ...app.input, request: 'Loans need:\n- a fine\n- a page', messages: [{ ...original, words }] })
  for (const words of [
    'Loans', 'Summary', 'Loans have a page.', 'Readers can renew a loan', '- Readers can renew a loan',
    'A fine is shown,\nunless it is paid', '**Search:** Finds authors', '- Readers can renew a loan\n- A fine is shown,\n  unless it is paid',
  ]) expect((await verify({ from: 'message', words })).basis, words).toBe('current')
  for (const words of ['a fine', '- a page', 'Loans need:\n- a fine\n- a page']) expect((await verify({ from: 'request', words })).basis, words).toBe('current')
  for (const [words, line, under] of [
    ['**Your loans stay private.**', 1], ['Nobody else sees them.', 1], ['A fine is shown.', 3, 'Fines.'], ['**Fines.** A fine is shown.', 3],
    ['**Search:** Finds authors', 7, 'Search'], ['**Search:** Finds authors', 7, '**Search:**'],
    ['If nothing changes, the date stays', 6], ['Reader', 6], [table[2]!, 6],
  ] as const) expect((await verify({ ...passage('after', words, line), under })).basis, words).toBe('current')
  for (const words of ['A fine is shown,', 'unless it is paid', 'Finds authors']) await expect(verify({ from: 'message', words }), words).rejects.toThrow(/complete sentence/)
  await expect(verify(passage('after', 'the date stays', 6))).rejects.toThrow(/complete sentence/)
})

test('a sentence stays old when its list, its full stop or its label changes', async () => {
  await using app = await library()
  await writeFile(join(app.input.before, 'README.md'), ['Readers can:', '- renew a loan', '- see a fine', '', '| Who | May |', '| Kai | lend a book |', '', 'Nobody else sees a loan.'].join('\n'))
  await writeFile(join(app.input.after, 'README.md'), [
    '1. renew a loan', '2. see a fine', '3. **Privacy.** Nobody else sees a loan.', '4. **Only today.** Books are free.', '', '| Kai | lend a book. A reader can not |',
  ].join('\n'))
  const { verify } = await sources(app.input)
  for (const [words, line] of [
    ['1. renew a loan', 1], ['see a fine', 2], ['3. **Privacy.** Nobody else sees a loan.', 3], ['lend a book.', 6],
  ] as const) expect((await verify(passage('after', words, line))).basis, words).toBe('existing')
  expect((await verify(passage('after', '1. renew a loan\n2. see a fine', 1, 2))).basis).toBe('existing')
  for (const [words, line] of [['**Only today.**', 4], ['A reader can not', 6], ['Kai | lend a book. A reader can not |', 6]] as const) {
    expect((await verify(passage('after', words, line))).basis, words).toBe('current')
  }
})

test('consecutive labelled lines keep their own labels when a promise moves', async () => {
  await using app = await library()
  await writeFile(join(app.input.after, 'README.md'), '**Loans.** ' + moved + '\n**Duration.** ' + old)
  const { verify } = await sources(app.input)
  const quote = passage('after', old, 2)
  await expect(verify({ ...quote, under: 'Loans' })).rejects.toThrow(/heading/)
  expect((await verify({ ...quote, under: 'Duration' })).basis).toBe('existing')
  expect((await verify(passage('after', '**Duration.** ' + old, 2))).basis).toBe('existing')
})

test('sentences without spaces between them can be quoted one by one', async () => {
  await using app = await library()
  const [first, second] = ['本は延長できます。', '予約された本は延長できません。']
  await writeFile(join(app.input.before, 'README.md'), second)
  await writeFile(join(app.input.after, 'README.md'), first + second)
  const { verify } = await sources(app.input)
  expect((await verify(passage('after', first, 1))).basis).toBe('current')
  expect((await verify(passage('after', second, 1))).basis).toBe('existing')
  await expect(verify(passage('after', '延長できます。', 1))).rejects.toThrow(/complete sentence/)
})

test('a refactor, code, styling and deferral give no new commitment on their own', async () => {
  await using app = await library()
  const internal = 'Both call the same function.'
  const look = 'Overdue dates are grey.'
  const save = 'Nothing changes when you save an unmodified record.'
  const condition = 'Books can be renewed when the light is green.'
  const neutral = 'No behavior changes.'
  const words = [context, change, save, internal, look, later, condition, neutral].join(' ')
  const { verify } = await sources({ ...app.input, messages: [{ ...original, words }] })
  for (const words of [internal, look, context, later, neutral]) expect((await verify({ from: 'message', words })).basis).toBe('idea')
  for (const words of [context + ' ' + change, save, condition]) expect((await verify({ from: 'message', words })).basis).toBe('current')
})

test('code can be quoted by its lines but promises nothing, also in a README', async () => {
  await using app = await library()
  const call = 'curl -X POST \\\n\n  /loans/3/renew'
  const code = 'function renew(loan) {\n  // Only once.\n\n  return !loan.renewed\n}'
  const readme = [
    'Renew a loan:', '```sh', call, '```', 'It lasts longer.', '', '- Return it:', '', '    Bring the book.', '', 'Or all of them:', '',
    '    curl /loans', '    curl -X DELETE /loans', '', 'Then ask Kai.',
  ]
  await writeFile(join(app.input.after, 'README.md'), readme.join('\n'))
  await writeFile(join(app.input.after, 'loans.js'), code)
  const { verify } = await sources(app.input)
  const lines = passage('after', call, 3, 5)
  for (const source of [
    lines, passage('after', '/loans/3/renew', 5), { ...passage('after', code, 1, 5), file: 'loans.js' },
    passage('after', 'curl -X DELETE /loans', 16), passage('after', 'curl /loans\n    curl -X DELETE /loans', 15, 16),
    { ...passage('after', 'Only once.', 2), file: 'loans.js' },
  ]) expect((await verify(source)).basis, source.words).toBe('idea')
  for (const change of [{ line: 2 }, { line: 4 }, { through: 4 }, { through: 6 }, { words: call.replace('3', '4') }]) {
    await expect(verify({ ...lines, ...change })).rejects.toThrow(/README.md.*first and last lines/)
  }
  for (const [words, line] of [['It lasts longer.', 7], ['Bring the book.', 11], ['Then ask Kai.', 18]] as const) {
    expect((await verify(passage('after', words, line))).basis, words).toBe('current')
  }
})

test('one answer names every wrong quote of a list with its entry', async () => {
  await using app = await library()
  const entries = [
    proposal('loans', { from: 'message', words: 'can now renew' }, { from: 'message', words: change }),
    proposal('period', passage('before', old, 3)),
  ]
  const exclusions = [{ says: 'Faster', reason: 'Not measured.', sources: [{ from: 'message' as const, words: 'loads at once.' }] }]
  const result = await acceptPromises(app.registry, { writtenBy: 'session', entries, exclusions })
  expect(result.wrong.join('\n')).toMatch(
    /^loans, “can now renew”: .*message.*\nperiod, “A loan lasts fourteen days.”: .*README.*\nFaster, “loads at once.”: .*message.*$/,
  )
  expect(result.expectations).toEqual([])
  expect(result.exclusions).toEqual([])
})

test('code, a general assurance, an idea and a loss claim never prove a bug', async () => {
  await using app = await library()
  const entries = [
    proposal('a', { from: 'after', file: 'loans.js', words: 'return false', line: 1, through: 1 }),
    { ...proposal('b', { from: 'message', words: context }), as: 'Kai' },
    { ...proposal('c'), surface: 'api' as const },
    { ...proposal('d'), setup: 'A renewal was saved.', loss: true as const },
  ]
  const { expectations } = await acceptPromises(app.registry, { writtenBy: 'session', entries })
  expect(expectations.map(p => p.basis)).toEqual(['idea', 'idea', 'idea', 'idea'])
  expect(expectations[3]?.loss).toBe(true)
})

test('preserve distinct roles, actions, conditions and surfaces when adding evidence', async () => {
  await using app = await library()
  const book = proposal('first', passage('before', wrapped, 6, 7))
  const entries = [
    book, { ...book, id: 'second', as: 'Kai' }, { ...book, id: 'third', surface: 'file' as const },
    { ...book, id: 'fourth', action: 'Renew all.' }, { ...book, id: 'fifth', setup: 'The book is reserved.' },
  ]
  const accepted = await acceptPromises(app.registry, { writtenBy: 'session', entries })
  expect(accepted.expectations).toHaveLength(5)
  const initial = accepted.expectations[0]!
  const update = proposal('second', { from: 'message', words: change })
  const more = await acceptPromises(app.registry, { writtenBy: 'session', entries: [update] }, accepted)
  expect(more.ids.get('second')).toBe(accepted.ids.get('first'))
  expect(more.expectations[0]?.sources.map(s => s.words)).toEqual([wrapped, change])
  const later = await acceptPromises(app.registry, { writtenBy: 'session', entries: [proposal('y'), book] }, more)
  expect(later.expectations.map(e => e.basis)).toEqual(['current', 'existing', 'existing', 'existing', 'existing'])
  expect(later.expectations[0]?.sources).toHaveLength(2)
  expect(initial.basis).toBe('existing')
  await expect(acceptPromises(app.registry, { writtenBy: 'session', entries: [book, book] }, accepted)).rejects.toThrow(/Duplicate/)
  const partial = await acceptPromises(app.registry, { writtenBy: 'session', entries: [update, proposal('bad', { from: 'message', words: 'Wrong.' })] }, accepted)
  expect(partial.wrong).toEqual([expect.stringMatching(/message/)])
  expect(Object.fromEntries(partial.ids)).toEqual({ second: 'e1' })
  expect(initial.sources).toHaveLength(1)
})

test('two handwritten cases with the same masked steps keep their own IDs when offered again', async () => {
  await using app = await library()
  const entries = ['e1', 'e2'].map(id => ({ ...proposal(id), action: 'Pat types “[private]” into textbox “PIN” and renews the loan.' }))
  const expectations = entries.map(entry => ({ ...entry, writtenBy: 'hand' as const, basis: 'existing' as const }))
  const result = await acceptPromises(app.registry, { writtenBy: 'session', entries }, { expectations, exclusions: [] })
  expect(Object.fromEntries(result.ids)).toEqual({ e1: 'e1', e2: 'e2' })
})

test('what the change cannot reach is listed with its reason and any part of a sentence', async () => {
  await using app = await library()
  const comment = 'Say in a comment why a loan is sorted by its day.'
  const registry = await sources({ ...app.input, request: comment })
  const exclusions = [
    { says: 'A comment explains the order of loans.', reason: 'Nobody meets it in the app.', sources: [{ from: 'request' as const, words: comment }] },
    { says: 'A loan has a length.', reason: 'The change touches no dates.', sources: [{ ...passage('after', 'lasts fourteen days', 4), under: 'Period' }] },
  ]
  expect(await acceptPromises(registry, { writtenBy: 'session', entries: [], exclusions })).toEqual({
    ids: new Map(), expectations: [], exclusions: exclusions.map(e => ({ ...e, sources: [{ ...e.sources[0], run: '4' }] })), wrong: [],
  })
  const hand = (reason: string, ...sources: Source[]) =>
    acceptPromises(registry, { writtenBy: 'session', entries: [], exclusions: [{ says: 'Nothing to try.', reason, sources }] })
  await expect(hand(' ')).rejects.toThrow(/why/)
  expect((await hand('Only a comment.')).wrong[0]).toMatch(/Include the request/)
  expect((await hand('Only a comment.', passage('after', 'lasts a month', 4))).wrong[0]).toMatch(/README/)
  expect((await hand('Only a comment.', passage('after', 'lasts fourteen days', 2))).wrong[0]).toMatch(/README/)
})

test('a new measurement that nobody can take stays open while an unreachable old condition is set aside', async () => {
  await using app = await library()
  const entries = [{ ...proposal('a', { from: 'message', words: speed }), says: speed }, { ...proposal('b', passage('after', old, 4)), says: old }]
  const { expectations } = await acceptPromises(app.registry, { writtenBy: 'session', entries })
  const measurement = { reason: 'cannot measure' as const, details: 'Speed was not measured.', remedy: 'Time a large catalogue.' }
  expect(unavailable(expectations[0]!, measurement)).toEqual({ ...measurement, expectation: 'e1', untried: [speed] })
  const time = { reason: 'no way to try it' as const, details: 'No way to advance two weeks.', remedy: 'Try a book that is due.' }
  expect(unavailable(expectations[1]!, time)).toEqual({ expectation: 'e2', says: old, sources: expectations[1]!.sources, reason: time.details })
  expect(unavailable(expectations[1]!, { ...time, reason: 'out of time' })).toHaveProperty('untried', [old])
  // A guess holds nothing back, whatever kept it from being tried. Saved work that may be gone does.
  const guess = { ...expectations[0]!, basis: 'idea' as const }
  expect(unavailable(guess, { ...time, reason: 'out of time' })).toEqual({ expectation: 'e1', says: speed, sources: guess.sources, reason: time.details })
  expect(unavailable({ ...guess, loss: true }, time)).toHaveProperty('untried', [speed])
})

test('promises can cite a missed passage sentence by sentence, but not only a part of it', async () => {
  await using app = await library()
  const quote = (...words: string[]): Source => ({ from: 'message', words: words.join(' ') })
  const entries = [proposal('a', quote(change)), { ...proposal('b', quote(later, speed)), says: speed }]
  const { expectations } = await acceptPromises(app.registry, { writtenBy: 'session', entries })
  expect(cited(quote(change, later), expectations, new Set(['e1', 'e2']))).toBe(true)
  expect(cited(quote(change, later), expectations, new Set(['e1']))).toBe(false)
  expect(cited(quote(speed, context), expectations, new Set(['e1', 'e2']))).toBe(false)
})

test('a chain of fixes retains the request, original message, earlier fix and empty last message', async () => {
  await using app = await library()
  const repair = 'Readers can\n  renew a book online.'
  const messages = [original, { run: '5', from: 'fix' as const, words: repair }, { run: '8', from: 'fix' as const, words: '' }]
  const registry = await sources({ ...app.input, request, messages })
  messages.pop()
  expect((await registry.initial()).messages).toEqual([
    { from: 'message', words: original.words }, { from: 'fix', words: repair }, { from: 'fix', words: '' },
  ])
  const entry = proposal('x', { from: 'message', words: change }, { from: 'fix', words: 'Readers can renew a book online.' },
    { from: 'request', words: request }, passage('before', old, 2), passage('after', renewed, 4))
  const result = await acceptPromises(registry, { writtenBy: 'session', entries: [entry] })
  expect(result.expectations[0]?.sources.map(s => s.run)).toEqual(['4', '5', '4', '4', '8'])
  await expect(registry.verify({ from: 'fix', words: change })).rejects.toThrow(/fix/)
  await expect(registry.verify({ from: 'message', words: repair })).rejects.toThrow(/message/)
})
