import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import type { Check, Proposal, Recording, Step } from '@vostride/protocol/cases'
import type { PlayedStep, Reading, Run, StepResult, Trace } from '@vostride/protocol/facts'
import { groupKind, groups, omittedStep, releaseOrder } from '@vostride/protocol/timing'
import { type Call, check, list, pantry } from '../../../../tests/pantry.ts'
import { checkedVisit } from './visits.ts'

const when = 'at the same moment'
const early = 'before the answer'

type Desk = { slow?: 'everybody' | 'per', asks?: boolean, changed?: boolean }
// A loan is written down before it counts if it is slow. Everything that changed has a pale title.
const desk = ({ slow, asks, changed = true }: Desk) => `
import { appendFile } from 'node:fs/promises'
import { createServer } from 'node:http'
let loans = 0
createServer(async (request, reply) => {
  const { pathname, searchParams } = new URL(request.url, 'http://desk')
  const who = /as=(\\w+)/.exec(request.headers.cookie ?? '')?.[1]
  const page = (html, status = 200) => reply.writeHead(status, { 'Content-Type': 'text/html' })
    .end('<!doctype html><html lang="en"><title>Desk</title><main><h1${changed ? ' style="color: #ccc"' : ''}>Desk</h1>' + html + '</main></html>')
  for await (const _ of request) { /* The whole form */ }
  if (pathname === '/as') return reply.writeHead(303, { 'Set-Cookie': 'as=' + searchParams.get('name') + '; Path=/', Location: '/' }).end()
  if (pathname === '/borrow') {
    if (loans) return page('<p role="alert">Already on loan.</p>', 409)
    if (['everybody', who].includes('${slow}')) await appendFile('/tmp/journal', 'One more loan')
    loans++
    return page('<p>Collect the camera</p>')
  }
  if (pathname === '/loans') return page('<p role="status">' + loans + '</p>')
  if (pathname === '/code') return page('<label>Shelf <input type="${changed ? 'password' : 'text'}"></label>')
  page('<form method="post" action="/borrow"${asks ? ' onsubmit="return confirm(&quot;Borrow it for a week?&quot;)"' : ''}><button>Borrow</button></form>')
}).listen(8080, '127.0.0.1', () => console.log('Pantry is open'))
`

describe('pnpm verify with timed visits', { timeout: 180_000 }, () => {
  const loan = 'Only one person can borrow the camera and the other sees Already on loan.'
  const promise: Proposal = {
    version: 1, id: 'camera', says: loan, as: 'Ida', surface: 'page', setup: 'The camera is in.', action: 'Both borrow it', sources: [{ from: 'request', words: loan }],
  }
  const open = (as: string) => ({ as, do: 'open', path: '/' }) as const
  const borrow = (as: string) => ({ as, do: 'click', role: 'button', name: 'Borrow' }) as const
  const opens = [open('Ida'), { ...open('Per'), when }] satisfies Step[]
  const both = [...opens, borrow('Ida'), { ...borrow('Per'), when }] satisfies Step[]
  const readings = {
    first: { as: 'Ida', role: 'alert', all: true }, second: { as: 'Per', role: 'alert', all: true }, loans: { as: 'Ida', path: '/loans', role: 'status' },
  } satisfies Recording['readings']
  const loaned = (steps: Step[]) => check({
    expectation: 'e1', ifBroken: 'The camera is lent twice', steps, readings,
    checks: [{ id: 'warning', reading: 'first', or: 'second', says: 'Already on loan.' }, { id: 'count', reading: 'loans', equals: '1' }],
  })
  async function play(now: Desk, search: Call[]) {
    await using app = await pantry({}, {})
    await writeFile(join(app.path, 'old/server.mjs'), desk({ changed: false }))
    await writeFile(join(app.path, 'new/server.mjs'), desk(now))
    const result = await app.verify({ search: [list(promise), ...search] }, { request: loan })
    return { ...result, journal: await readFile(join(app.path, 'runs', result.run.id, 'events.jsonl'), 'utf8') }
  }
  // Each failed check gets a second reader, and both visit the builds at the same time.
  const looks = ({ attempts }: Run) => new Set(attempts.filter(t => t.purpose === 'look').map(t => [t.build, releaseOrder(t), t.steps.length].join(' ')))

  test('what two people saw in a visit is played again with its timing when the shorter case misses it', async () => {
    const { run, output, exitCode } = await play({ slow: 'everybody' }, [
      ['begin', { build: 'after' }], ['act', { steps: both }], ['read', { readings }], ['end', {}],
      [loaned([])[0], { ...loaned([open('Ida'), open('Per'), borrow('Ida'), { ...borrow('Per'), deciding: true }])[1], seen: true }],
    ])
    expect(exitCode, output).toBe(1)
    expect(run.cases.map(c => [c.answer, c.failed, c.tried])).toEqual([['works', 0, 1], ['works', 0, 1], ['broken', 5, 5], ['broken', 5, 5]])
    // Ida’s page has to be read before it shows the loans.
    expect(run.recordings[1]).toMatchObject({
      steps: [...both.slice(0, 3), { ...both[3], deciding: true }, { as: 'Ida', do: 'open', path: '/loans' }], readAfter: { first: 4, second: 4, loans: 5 },
    })
    expect(output).toMatch(/4\. At the same moment Per clicks button “Borrow”\./)
    expect(looks(run)).toEqual(new Set(['after forward 5', 'before forward 5']))
  })

  test('a bug with Per first is confirmed with Per first, and the old build is looked at in the same order', async () => {
    const { run, output, exitCode } = await play({ slow: 'per' }, [loaned([...both.slice(0, 3), { ...both[3]!, deciding: true }])])
    expect(exitCode, output).toBe(1)
    expect(run.cases.map(c => [c.answer, c.failed, c.tried])).toEqual([['broken', 2, 5], ['broken', 2, 5]])
    expect(looks(run)).toEqual(new Set(['after reverse 5', 'before reverse 5']))
  })

  test('a case that answers the question settles the visit that stopped there, and a hidden code stays hidden', async () => {
    const accept = both.map(step => step.do === 'click' ? { ...step, dialog: 'accept' as const } : step)
    const { run: { attempts, answer, gaps }, output, exitCode, journal } = await play({ asks: true }, [
      ['begin', { build: 'after' }], ['act', { steps: both }, 'refused'], ['end', {}],
      ['begin', { build: 'after' }], ['act', { steps: [
        { as: 'Ida', do: 'open', path: '/code' }, { as: 'Ida', do: 'type', role: 'textbox', name: 'Shelf', text: 'mock-shelf' },
      ] }], ['end', {}],
      loaned([...accept.slice(0, 3), { ...accept[3]!, deciding: true }]),
    ])
    expect({ answer, gaps, exitCode }, output).toEqual({ answer: 'works', gaps: [], exitCode: 0 })
    expect(attempts.filter(t => t.reason === 'effect unknown')).toMatchObject([{ purpose: 'look', steps: [{}, {}, {}, {}] }])
    expect(attempts.filter(t => t.purpose === 'look' && t.build === 'before').map(t => t.steps.at(-1)!.step)).toContainEqual(
      expect.objectContaining({ do: 'type', text: '[private]' }),
    )
    expect(journal).not.toContain('mock-shelf')
  })
})

describe('a stopped visit with timed actions', () => {
  const done = { outcome: 'done' } as const
  const because = 'It did not go on.'
  const unknown = { outcome: 'unknown', because } as const
  const missing = { outcome: 'not sent', because } as const
  const hash = 'a'.repeat(64)
  const people = { Ida: '/as?name=ida', Per: '/as?name=per', Kim: '/as?name=kim' }
  const question = { text: 'Borrow it for a week?', answer: 'dismiss' } as const
  const asked = { ...unknown, dialog: question } as const

  const open = (as: string, path = '/loans') => ({ as, do: 'open', path }) as const
  const click = (as: string, name = 'Borrow') => ({ as, do: 'click', role: 'button', name }) as const
  const opens = [open('Ida'), open('Per')]
  const borrow = { ...click('Per'), when } as const
  const pair = [click('Ida'), borrow]
  const deciding = [click('Ida'), { ...borrow, deciding: true }]

  type Options = {
    visited?: Step[]
    last?: Step[]
    results?: StepResult[]
    // Who is asked in the case, as the position of their step
    question?: number
    // Whether the check fails without the deciding step
    fails?: boolean
    readAfter?: number
    missed?: boolean
    old?: StepResult[]
    readings?: Recording['readings']
    originalRecords?: string[]
  }

  // The visit stopped at its last actions. A case then took these steps and worked on the new build.
  function settles(steps: Step[], {
    visited = opens, last = pair, results = [unknown, done], question: who, fails = true, readAfter = steps.length, missed, old,
    readings: selectors = { loans: { as: 'Ida', role: 'status' } }, originalRecords,
  }: Options = {}) {
    const checks: Check[] = Object.keys(selectors).map(reading => ({ id: reading, reading, equals: '1' }))
    const recording: Recording = { version: 1, expectation: 'e1', ifBroken: 'It is lent twice', steps, readings: selectors, checks }
    const trace: Trace = {
      id: 'visit', purpose: 'look', build: 'after', readings: [], reason: 'effect unknown',
      steps: [...visited.map(() => done), ...results].map((result, i) => ({ number: i + 1, step: [...visited, ...last][i]!, result })),
    }
    const of = { expectation: 'e1', check: checks[0]!.id }
    const all: Reading[] = []
    function attempt(purpose: 'first' | 'again' | 'before' | 'control', number: number, stopped?: StepResult[]) {
      const id = purpose + number
      const control = purpose === 'control' ? 'without the deciding step' as const : undefined
      const omitted = omittedStep(steps, control)
      const played: PlayedStep[] = []
      let at = 0
      for (const group of groups(steps, omitted)) {
        for (const [i, step] of group.entries()) {
          at += at + 1 === omitted ? 2 : 1
          const kind = i === group.length - 1 && groupKind(group)
          // Whoever clicks twice turns the second question down.
          const answer = kind === 'double click' ? 'dismiss' as const : 'accept' as const
          const accepted = who === at - 1 - visited.length && 'dialog' in step && step.dialog === 'accept'
          const result = stopped ? stopped[at - 1] ?? done : accepted ? { ...done, dialog: { ...question, answer } } : done
          const timing = kind === 'two people' ? number % 2 ? 'forward' as const : 'reverse' as const : kind === 'late answer' ? 'late' as const : 'one request' as const
          const cause = { details: 'The page was cached.', remedy: 'Try a fresh visit.' }
          played.push({ number: at, result, ...kind && !stopped && (missed ? { missed: cause } : { timing }) })
        }
        if (played.some(s => s.result.outcome !== 'done')) break
      }
      const ended = played.some(s => s.result.outcome !== 'done')
      const trial: Trace = {
        id, purpose, control, build: purpose === 'before' ? 'before' : 'after', ...of, eligible: !ended, steps: played, readings: [],
        ...ended && { reason: 'does not fit' },
      }
      if (!ended) for (const [key, { as }] of Object.entries(selectors)) {
        const reading = id + key
        trial.readings.push(reading)
        all.push({
          id: reading, attempt: { id, purpose, control }, build: trial.build, expectation: 'e1', check: key, person: as, place: '/loans',
          record: '', field: [key], state: 'read', value: control && fails ? '"0"' : '"1"', step: Math.min(readAfter, played.at(-1)!.number),
        })
      }
      return trial
    }
    const numbers = [1, 2, 3, 4, 5]
    const attempts = [
      ...numbers.map(n => attempt(n > 1 ? 'again' : 'first', n)), ...numbers.map(n => attempt('before', n, old)),
      ...steps.some(s => 'deciding' in s && s.deciding) ? [attempt('control', 1)] : [],
    ]
    return checkedVisit({ trace, last, originalRecords: originalRecords && new Set(originalRecords) }, {
      builds: { before: { folder: 'builds/before', hash }, after: { folder: 'builds/after', hash } }, attempts, readings: all, recordings: [recording],
      cases: checks.map(({ id }) => ({ expectation: 'e1', check: id, answer: 'works', restsOn: ['first1' + id] })),
    }, people)
  }

  test.for<[string, boolean, Step[], Options?]>([
    ['the same pair', true, [...opens, ...deciding]],
    ['the same pair after the second click had no answer', true, [...opens, ...deciding], { results: [done, unknown] }],
    ['the same pair after neither click had an answer', true, [...opens, ...deciding], { results: [unknown, unknown] }],
    ['the same pair on pages that opened at once', true, [open('Ida'), { ...open('Per'), when }, ...deciding]],
    ['the same clicks one after the other', false, [...opens, click('Ida'), { ...click('Per'), deciding: true }]],
    ['the clicks the other way round', false, [...opens, click('Per'), { ...click('Ida'), when, deciding: true }]],
    ['somebody else as the second person', false, [open('Ida'), open('Kim'), click('Ida'), { ...click('Kim'), when, deciding: true }]],
    ['another button for the second person', false, [...opens, click('Ida'), { ...click('Per', 'Return'), when, deciding: true }]],
    ['one click alone', false, [...opens, { ...click('Ida'), deciding: true }]],
    ['no deciding click', false, [...opens, ...pair]],
    ['a check that holds without the second click', false, [...opens, ...deciding], { fails: false }],
    ['a check from before the clicks', false, [...opens, ...deciding], { readAfter: 2 }],
    ['clicks that never met', false, [...opens, ...deciding], { missed: true }],
    ['an old build where the button is there twice', false, [...opens, ...deciding], { old: [done, done, missing, missing] }],
    ['an old build where only Ida has the button', true, [...opens, ...deciding], { old: [done, done, done, missing] }],
    ['an old build where only Per has the button', true, [...opens, ...deciding], { old: [done, done, missing, done] }],
  ])('is settled by a case with %s: %s', ([, settled, steps, options]) => {
    expect(settles(steps, options)).toBe(settled)
  })

  test('a click that stopped alone needs a case in which it is alone, after the same moments before it', () => {
    const alone = { last: [click('Ida')], results: [unknown] }
    const ending = { ...click('Ida'), deciding: true } as const
    expect(settles([...opens, ending], alone)).toBe(true)
    expect(settles([...opens, ending, borrow], alone)).toBe(false)
    const moved = [click('Ida', 'Move'), { ...open('Per', '/summary'), when }] as const
    const later = { ...alone, visited: [...opens, ...moved] }
    expect(settles([...opens, ...moved, ending], later)).toBe(true)
    expect(settles([...opens, moved[0], open('Per', '/summary'), ending], later)).toBe(false)
  })

  test('a question to either person needs a case in which that person accepted it', () => {
    type Answer = { dialog?: 'accept' | 'dismiss' }
    const answers = (question: number, first: Answer, second: Answer = {}) => settles([
      ...opens, { ...click('Ida'), ...first }, { ...borrow, ...second, deciding: true },
    ], { results: [asked, done], question })
    expect(answers(0, { dialog: 'accept' })).toBe(true)
    expect(answers(0, { dialog: 'accept' }, { dialog: 'accept' })).toBe(true)
    expect(answers(1, { dialog: 'accept' }, { dialog: 'accept' })).toBe(false)
    expect(answers(0, { dialog: 'dismiss' })).toBe(false)
  })

  test('a second action that was never sent can be corrected, but not left out or taken later', () => {
    const slip = { last: [click('Ida'), { ...click('Per', 'Borow'), when }] satisfies Step[], results: [unknown, missing] }
    expect(settles([...opens, ...deciding], slip)).toBe(true)
    const visited = [...opens, open('Kim')]
    const other = { ...click('Kim'), when, deciding: true } as const
    expect(settles([...visited, click('Ida'), other], { ...slip, visited })).toBe(false)
    const tabs = [...opens, { ...open('Per'), tab: 'another' }]
    expect(settles([...tabs, click('Ida'), { ...borrow, tab: 'another', deciding: true }], { ...slip, visited: tabs })).toBe(false)
    expect(settles([...opens, click('Ida'), { ...open('Per'), when, deciding: true }], slip)).toBe(false)
    expect(settles([...opens, { ...click('Ida'), deciding: true }], slip)).toBe(false)
    expect(settles([...opens, { ...click('Ida'), deciding: true }, click('Per')], slip)).toBe(false)
  })

  test('a double click has no deciding click and needs the same two clicks', () => {
    const twice = [click('Ida'), { ...click('Ida'), when }] as const
    const double = { visited: [open('Ida')], last: [...twice], results: [done, unknown] }
    expect(settles([open('Ida'), ...twice], double)).toBe(true)
    expect(settles([open('Ida'), { ...click('Ida'), deciding: true }], double)).toBe(false)
    expect(settles([open('Ida'), click('Ida'), { ...click('Ida'), deciding: true }], double)).toBe(false)
  })

  test('a question after the first or the second of two quick clicks has to come again in the case', () => {
    const visited = [open('Ida')]
    const plain: Step[] = [click('Ida'), { ...click('Ida'), when }]
    const twice: Step[] = [{ ...click('Ida'), dialog: 'accept' }, { ...click('Ida'), dialog: 'accept', when }]
    // The second click was never made after the first one had met a question that nobody expected.
    expect(settles([...visited, ...twice], { visited, last: plain, results: [asked], question: 0 })).toBe(true)
    expect(settles([...visited, ...plain], { visited, last: plain, results: [asked], question: 0 })).toBe(false)
    const lost = { visited, last: twice, results: [{ ...done, dialog: { ...question, answer: 'accept' } }, asked] satisfies StepResult[] }
    expect(settles([...visited, ...twice], { ...lost, question: 1 })).toBe(true)
    expect(settles([...visited, ...twice], lost)).toBe(false)
  })

  test('what is typed before the answer, and nothing more, has to be the same', () => {
    const type = (text: string) => ({ as: 'Ida', do: 'type', role: 'textbox', name: 'Days', text, when: early }) as const
    const save = { ...click('Ida', 'Save'), when: early } as const
    const late = { visited: [open('Ida')], last: [click('Ida', 'Change'), type('7'), save], results: [done, done, unknown] }
    const steps = (...more: Step[]) => [open('Ida'), click('Ida', 'Change'), ...more]
    expect(settles(steps(type('7'), { ...save, deciding: true }), late)).toBe(true)
    expect(settles(steps(type('5'), { ...save, deciding: true }), late)).toBe(false)
    expect(settles(steps({ ...save, deciding: true }), late)).toBe(false)
    expect(settles(steps(type('7'), { ...save, deciding: true }, save), late)).toBe(false)
    // The last one never had its turn.
    expect(settles(steps(type('7'), { ...click('Ida', 'Send'), when: early, deciding: true }), { ...late, results: [done, unknown] })).toBe(true)
  })

  test('two new rows at once can be listed instead of named, with every column that the visit asked for', () => {
    const copy = (as: string, name: string) => ({ ...click(as, 'Copy'), makes: { name, key: 'Number', where: { File: 'Ready' } } }) as const
    const last: Step[] = [copy('Ida', 'one'), { ...copy('Per', 'two'), when }]
    const rows = { last, results: [unknown, unknown], originalRecords: ['1', 'Sent'] }
    const steps = [...opens, click('Ida', 'Copy'), { ...click('Per', 'Copy'), when, deciding: true }] satisfies Step[]
    const listed = (column: string | string[]) => ({ ...rows, readings: { jobs: { as: 'Ida', column } } })
    expect(settles(steps, listed(['Number', 'File']))).toBe(true)
    expect(settles(steps, listed('File'))).toBe(false)
    expect(settles(steps, listed('Number'))).toBe(false)
    expect(settles(steps, { ...rows, readings: { first: { as: 'Ida', in: { record: '1' }, column: ['Number', 'File'] } } })).toBe(false)
    // A single new row has a name of its own.
    const single = { ...rows, last: last.slice(0, 1), results: [unknown], readings: { jobs: { as: 'Ida', column: ['Number', 'File'] } } }
    expect(settles([...opens, { ...click('Ida', 'Copy'), deciding: true }], single)).toBe(false)
    expect(settles([...opens, ...last], { ...rows, readings: { theirs: { as: 'Per', in: { record: '{two}' }, column: 'File' } } })).toBe(true)
    // The visit knows the row of the first person.
    expect(settles(steps, { ...listed('Number'), last: [last[0]!, steps[3]!], results: [done, unknown] })).toBe(true)
  })
})
