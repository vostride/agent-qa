import type { Run, Sentence, Trace } from '../packages/protocol/src/facts.ts'

export const hash = (letter: string) => letter.repeat(64)
const purposes = ['before', 'first', 'again', 'before'] as const
const covers = 'covers.library.example'

// A change to a library breaks the nightly reminders and adds a button that clears a whole shelf. A team's skills and
// extensions have shown both, and a search of theirs has found two more ways to go wrong.
export function savedRun({ id, builds }: Pick<Run, 'id' | 'builds'> = {
  id: '5', builds: { before: { folder: 'builds/before', hash: hash('a') }, after: { folder: 'builds/after', hash: hash('b') } },
}): Run {
  const readings: Run['readings'] = []
  // Only the old build finishes the job.
  const nights = purposes.map((purpose, i): Trace => {
    const attempt = { id: 'night' + i, purpose }
    const command = { id: 'job' + i, step: 1, command: 'node jobs/remind.mjs --on 2027-03-04' }
    if (purpose !== 'before') return {
      ...attempt, build: 'after', expectation: 'remind', reason: 'effect unknown', details: 'The job ended with 3.', readings: [],
      steps: [{ number: 1, result: { outcome: 'unknown', because: 'The job ended with 3.' } }],
      commands: [{ ...command, exitCode: 3, lastLines: '1 book is due\nTypeError: reader is undefined' }],
      lookups: [{ name: covers, count: 2, step: 1 }],
    }
    readings.push({
      id: 'sent' + i, attempt, build: purpose, expectation: 'remind', check: 'once', step: 1, state: 'read',
      person: 'visitor', place: 'nightly reminders', record: 'nightly', field: ['Reader', 'Book'], value: '[["Kim","Tide tables"]]',
      log: ['1 book is due', 'Reminded Kim'],
    })
    return {
      ...attempt, build: purpose, expectation: 'remind', eligible: true, readings: ['sent' + i],
      steps: [{ number: 1, result: { outcome: 'done' } }],
      commands: [{ ...command, exitCode: 0, lastLines: '1 book is due\nReminded Kim' }],
    }
  })
  // Only the new build has the button.
  const shelves = purposes.map((purpose, i): Trace => {
    const attempt = { id: 'shelf' + i, purpose }
    const opened = { number: 1, result: { outcome: 'done' as const, after: { path: '/shelves/sea' } } }
    if (purpose === 'before') return {
      ...attempt, build: purpose, expectation: 'loan', readings: [],
      steps: [opened, { number: 2, result: { outcome: 'not sent', because: 'There is no button “Clear shelf”.' } }],
    }
    readings.push({
      id: 'books' + i, attempt, build: 'after', expectation: 'loan', check: 'kept', step: 2, state: 'read',
      person: 'Kim', place: '/shelves/sea', record: 'Sea', field: ['Title'], value: '[]', kept: ['shelf.png'],
    })
    return {
      ...attempt, build: 'after', expectation: 'loan', eligible: true, readings: ['books' + i],
      steps: [opened, { number: 2, result: { outcome: 'done' } }],
    }
  })

  const open = { as: 'Kim', do: 'open', path: '/books/7' } as const
  const remove = { as: 'Kim', do: 'click', role: 'button', name: 'Remove', deciding: true } as const
  const example: Extract<Sentence, { word: 'was true' }>['example'] = {
    steps: [open, remove], readings: { answer: { as: 'Kim', role: 'alert' } },
    checks: [{ id: 'refused', reading: 'answer', equals: 'This book is on loan.' }],
  }
  const seen = { build: 'before' as const, person: 'Kim', place: '/books/7', record: '/books/7', field: ['alert'] }
  const visits: Trace[] = [
    { id: 'visit', purpose: 'look', build: 'before', readings: ['refusal'], steps: [
      { number: 1, step: open, result: { outcome: 'done' } }, { number: 2, step: remove, result: { outcome: 'done' } },
    ] },
    { id: 'control', purpose: 'look', build: 'before', readings: ['silence'], steps: [{ number: 1, step: open, result: { outcome: 'done' } }] },
  ]
  readings.push(
    { ...seen, id: 'refusal', attempt: { id: 'visit', purpose: 'look' }, step: 2, state: 'read', value: '"This book is on loan."' },
    { ...seen, id: 'silence', attempt: { id: 'control', purpose: 'look' }, step: 1, state: 'not there' },
  )

  const skill = { from: 'before', file: '.github/skills/lending/SKILL.md' } as const
  const search = { extension: 'shelves', search: 'Shelf moves' }
  const own = { origin: '.vostride/extensions/nightly.ts', name: 'nightly' }
  return {
    version: 1, id, input: 'asked.json', title: 'Clear a shelf at once', message: 'Clear a shelf at once', decisions: [],
    builds, image: 'sha256:' + hash('0'), seeds: { nightly: { path: 'seeds/nightly.tar', hash: hash('f') } },
    rules: 1, answer: 'broken', elapsedMs: 90_000,
    probes: [
      { attempt: { id: 'start0', purpose: 'start' }, build: 'before' },
      { attempt: { id: 'start1', purpose: 'start' }, build: 'after', lookups: [{ name: covers, count: 1 }] },
    ],
    notices: ['The change edits the extension nightly. This run used the one from before.'],
    extensions: [
      { ...own, side: 'before', hash: hash('c'), offers: ['nightly remind', 'nightly reminders'] },
      { ...own, side: 'after', hash: hash('d'), change: 'edited', addresses: [covers] },
      { name: 'shelves', origin: '@library/checks 1.4.0', side: 'before', hash: hash('e'), offers: ['shelves Shelf moves'] },
      { name: 'labels', origin: '.vostride/extensions/labels.ts', side: 'before', problem: 'labels.ts:3 There is no event “print”.' },
    ],
    skills: [
      { file: skill.file, name: 'lending', side: 'before', hash: hash('1'), opened: true, uses: [
        { line: 8, through: 9, action: 'promise' }, { line: 12, through: 12, action: 'command' },
        { line: 20, through: 24, action: 'not done', reason: 'Nobody can print a label here.' },
      ] },
      { file: '.github/skills/moving-house/SKILL.md', name: 'moving-house', side: 'before', hash: hash('2'), manual: true },
    ],
    expectations: [
      { version: 1, id: 'remind', says: 'Everybody gets one reminder on the day before a book is due.', writtenBy: 'session', basis: 'skill',
        sources: [{ ...skill, line: 8, through: 9, words: 'Everybody gets one reminder on the day before a book is due.' }] },
      { version: 1, id: 'loan', says: 'Nobody can remove a book that is on loan.', writtenBy: 'session', basis: 'skill',
        sources: [{ ...skill, line: 15, through: 15, words: 'Nobody can remove a book that is on loan.' }] },
      { version: 1, id: 'place', says: 'A book stands on one shelf.', writtenBy: 'extension', basis: 'rule', foundBy: search,
        sources: [{ from: 'extension', ...search, words: 'A book stands on one shelf.' }] },
    ],
    recordings: [
      {
        version: 1, expectation: 'remind', ifBroken: 'Nobody hears that a book is due',
        steps: [{ as: 'visitor', do: 'nightly remind', with: { on: '2027-03-04' }, deciding: true }],
        readings: { sent: { as: 'visitor', read: 'nightly reminders', column: ['Reader', 'Book'] } },
        checks: [{ id: 'once', reading: 'sent', equals: [['Kim', 'Tide tables']] }],
      },
      {
        version: 1, expectation: 'loan', ifBroken: 'Clear shelf removes a book that is on loan',
        steps: [{ as: 'Kim', do: 'open', path: '/shelves/sea' }, { as: 'Kim', do: 'click', role: 'button', name: 'Clear shelf', deciding: true }],
        readings: { books: { as: 'Kim', column: 'Title' } },
        checks: [{ id: 'kept', reading: 'books', equals: ['Tide tables'] }],
      },
      {
        version: 1, expectation: 'place', ifBroken: 'A book stands on two shelves',
        steps: [open, { as: 'Kim', do: 'choose', role: 'combobox', name: 'Shelf', option: 'Sea', deciding: true }],
        readings: { shelf: { as: 'Kim', term: 'Shelf' } }, checks: [{ id: 'single', reading: 'shelf', equals: 'Sea' }],
      },
    ],
    attempts: [...nights, ...shelves, ...visits], readings,
    files: [1, 2].map(i => ({ path: 'files/shelf' + i + '/shelf.png', hash: hash(String(i)) })),
    cases: [
      {
        expectation: 'remind', check: 'once', answer: 'broken', title: 'Nobody hears that a book is due', failed: 2, tried: 2, old: false,
        restsOn: ['job1', 'job2'], before: ['sent0', 'sent3'], heldBefore: true, failing: { ...builds.after },
      },
      {
        expectation: 'loan', check: 'kept', answer: 'broken', title: 'Clear shelf removes a book that is on loan', failed: 2, tried: 2, old: false,
        restsOn: ['books1', 'books2'], before: [], picture: 'files/shelf1/shelf.png', failing: { ...builds.after },
      },
      { expectation: 'place', check: 'single', answer: 'could not check', reason: 'out of time', details: 'Time ran out before this case.', restsOn: [] },
    ],
    searches: [{
      ...search, tried: '24 orders of three moves', starts: 24, requests: 96, found: 2, played: 1, unplayed: 0,
      refused: ['There is no shelf “Harbour”.'], unseen: ['A book stands on two shelves'],
    }],
    sentences: [
      { expectation: 'loan', check: 'kept', because: 'I have not found where a book is removed.', word: 'cannot tell' },
      {
        expectation: 'loan', check: 'kept', because: 'Only the page of a book can remove it, and that refuses.', word: 'was true',
        example, shown: { answer: 'refusal' }, control: { answer: 'silence' },
      },
    ],
    listFinished: true, lastLook: false, warnings: [], questions: [], oldBugs: [], gaps: [], omissions: ['how it looks'],
  }
}
