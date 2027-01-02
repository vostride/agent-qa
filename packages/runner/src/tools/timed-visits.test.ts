import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Recording, type Proposal, type Step } from '@vostride/protocol/cases'
import type { Order } from '@vostride/protocol/facts'
import { ToolCall, type Job, type ToolResult } from '@vostride/protocol/session'
import { describe, expect, test, vi } from 'vitest'
import { publicRecording } from '../inputs.ts'
import { restore } from '../repairs.ts'
import { findImage } from '../rooms/docker.ts'
import { startRun } from '../store.ts'
import { handleTool } from '../tools.ts'
import { startWorker } from '../worker.ts'
import { submitCase, type AssessCase } from './cases.ts'
import { visits } from './visits.ts'

// Each page has one button. What the click does is what differs.
const server = `
import { createServer } from 'node:http'
const clicks = {
  '/': "book()",
  '/ask': "if (confirm('Only Friday is left. Book it?')) book()",
  '/next': "say('Loading'); say(await (await fetch('/friday')).text())",
  '/phone': "if (document.cookie.includes('as=ines')) await fetch('/number', { method: 'POST' }); book()",
  '/still': "say('Soon')",
}
const posts = []
const jobs = ['1']
const both = Promise.withResolvers()
createServer(async (request, reply) => {
  const { pathname, searchParams } = new URL(request.url, 'http://kiln')
  const who = /as=(\\w+)/.exec(request.headers.cookie ?? '')?.[1]
  const page = html => reply.writeHead(200, { 'Content-Type': 'text/html' })
    .end('<!doctype html><html lang="en"><title>Kiln</title><main><h1>Kiln</h1>' + html + '</main></html>')
  let sent = ''
  for await (const part of request) sent += part
  if (pathname === '/as') return reply.writeHead(303, { 'Set-Cookie': 'as=' + searchParams.get('name') + '; Path=/', Location: '/' }).end()
  if (pathname === '/posts') return reply.end(posts.join(', '))
  if (pathname === '/friday') return reply.end('Friday')
  if (pathname === '/hello') return page('<script>alert("Welcome")</script>')
  if (request.method === 'POST') posts.push(who + ' ' + pathname)
  if (pathname === '/wait') return
  if (pathname === '/copy') {
    jobs.push(String(jobs.length + 1))
    if (jobs.length > 2) both.resolve()
    await both.promise
    return reply.end(jobs.map(job => '<tr><td>' + job + '</td></tr>').join(''))
  }
  if (pathname === '/book') return reply.writeHead(posts.length > 1 ? 409 : 200).end(posts.length > 1 ? 'Taken' : 'Booked')
  const script = body => '<script>const say = text => { document.querySelector("p").textContent = text };' +
    'const book = async () => say(await (await fetch("/book", { method: "POST" })).text());' + body + '</script>'
  if (pathname === '/jobs') return page('<table><thead><tr><th>Number</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table><button>Copy</button>' +
    script('document.querySelector("button").onclick = async () => { ' +
      'document.querySelector("tbody").innerHTML = await (await fetch("/copy", { method: "POST" })).text() }'))
  const click = clicks[pathname]
  page('<p role="alert">Free</p>' + (click ? '<button>Book</button><label>Password <input type="password"></label>' +
    script('document.querySelector("button").onclick = async () => { ' + click + ' }') : ''))
}).listen(8080, () => console.log('Warm'))
`

const people = { Ines: '/as?name=ines', Olaf: '/as?name=olaf' }
const when = 'at the same moment'
const words = 'Only one person can book the kiln. The other sees Taken.'
const promise: Proposal = {
  version: 1, id: 'kiln', says: words, action: 'Both book at once', setup: 'The kiln is free.', surface: 'page', as: 'Ines',
  sources: [{ from: 'message', words }],
}
type Action = Step extends infer S ? S extends { as: string } ? Omit<S, 'as' | 'when'> : never : never
const pair = (action: Action, other = action) => [{ as: 'Ines', ...action }, { as: 'Olaf', ...other, when }] as Step[]
const visit = (path: string, other = path) => pair({ do: 'open', path }, { do: 'open', path: other })
const click = { do: 'click', role: 'button', name: 'Book' } as const
const twice = (action: Action) => [{ as: 'Ines', ...action }, { as: 'Ines', ...action, when }] as Step[]
const alerts = { first: { as: 'Ines', role: 'alert' }, second: { as: 'Olaf', role: 'alert' } } as const
const recording = Recording.parse({
  version: 1, expectation: 'e1', ifBroken: 'Both book the kiln', steps: [...visit('/'), ...pair(click)], readings: alerts,
  checks: [{ id: 'taken', reading: 'first', or: 'second', equals: 'Taken' }],
})

async function kiln() {
  await using opened = new AsyncDisposableStack()
  const { path } = opened.use(await mkdtempDisposable(join(tmpdir(), 'kiln-')))
  const folders = { before: join(path, 'old'), after: join(path, 'new') }
  for (const folder of Object.values(folders)) {
    await mkdir(folder)
    await writeFile(join(folder, 'server.mjs'), server)
  }
  const recipe = { image: 'node:24', ready: 'Warm', start: ['node', 'server.mjs'], people }
  const input = JSON.stringify({ version: 1, recipe, message: words, before: 'old', after: 'new' })
  const { signal } = new AbortController()
  const run = await startRun(path, input, folders, signal)
  const { registry, saved } = await restore(run, signal)
  const image = await findImage(recipe.image, signal, () => {})
  const worker = opened.use(startWorker(signal))
  const assessCase = vi.fn<AssessCase>(async () => ({ cases: [] }))
  const assessVisit = vi.fn<Parameters<typeof handleTool>[0]['assessVisit']>(async () => {})
  const detail = { seconds: 120, people: ['Ines', 'Olaf', 'visitor'], ...await registry.initial() }
  const job: Job = { mode: 'discover', ...detail }
  const options = { run, registry, signal, job, saved, worker, image, seed: undefined, assessCase, assessVisit }
  const resources = opened.move()
  return {
    ...options, detail, journal: () => readFile(join(run.folder, 'events.jsonl'), 'utf8'),
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  }
}

type Tool = ReturnType<typeof handleTool>
function call(tool: Tool, name: ToolCall['name'], input: unknown, signal = new AbortController().signal): Promise<ToolResult> {
  return tool({ ...ToolCall.parse({ name, input, id: crypto.randomUUID() }), signal })
}

async function ask(tool: Tool, name: ToolCall['name'], input: unknown) {
  const result = await call(tool, name, input)
  if ('refused' in result) throw new Error(result.refused)
  return name === 'begin' || name === 'end' ? result.text : JSON.parse(result.text)
}

async function refuse(tool: Tool, name: ToolCall['name'], input: unknown) {
  const result = await call(tool, name, input)
  if (!('refused' in result)) throw new Error('Not refused: ' + result.text)
  return result.refused
}

async function session(options: Awaited<ReturnType<typeof kiln>>) {
  const tool = handleTool(options)
  await ask(tool, 'promises', { entries: [promise], exclusions: [] })
  return Object.assign(tool, { begin: (): Promise<string> => ask(tool, 'begin', { build: 'after' }) })
}

const results = (refused: string): { outcome: string }[] => JSON.parse(/\[.*\]/.exec(refused)![0])

test('two people act in one call, and what each of them sees can be handed in with the same timing', async () => {
  await using options = await kiln()
  await using tool = await session(options)
  const attempt = await tool.begin()
  const missing = { as: 'Ines', do: 'click', role: 'button', name: 'Cancel' }
  const refused = await refuse(tool, 'act', { steps: [...recording.steps, missing] })
  const played = results(refused)
  expect(played).toMatchObject([{ number: 1 }, { number: 2, timing: 'forward' }, { number: 3 }, { number: 4, timing: 'forward' }, { number: 5, outcome: 'not sent' }])
  expect(refused).not.toMatch(/"(kept|scan)":/)
  const { first, second } = await ask(tool, 'read', { readings: alerts })
  expect([first, second]).toMatchObject([{ value: 'Booked', step: 5 }, { value: 'Taken', step: 5 }])
  await ask(tool, 'expect', { recording, seen: { attempt, readings: { first: first.id, second: second.id } } })
  const { seen } = options.assessCase.mock.calls[0]![0]
  expect(seen?.recording).toMatchObject({ steps: recording.steps, readAfter: { first: 4, second: 4 } })
  expect(seen?.observations.map(r => r.id)).toEqual([first.id, second.id])
  expect(await options.journal()).not.toMatch(/"(sent|live)":/)
})

test('a mistake in a pair sends nothing, and the visit goes on', async () => {
  await using options = await kiln()
  await using tool = await session(options)
  const attempt = await tool.begin()
  const [ines, olaf] = visit('/')
  const [first, second] = pair(click)
  await ask(tool, 'act', { steps: [ines] })
  expect(await refuse(tool, 'act', { steps: [first, second] })).toMatch(/^Stopped at step 2\. \[\]\nOpen tab “main” as Olaf first/)
  await ask(tool, 'act', { steps: [{ ...olaf, when: undefined }, first] })
  // Alone, the second click can’t reach back to one that an earlier call has sent.
  expect(ToolCall.safeParse({ id: 'alone', name: 'act', input: { steps: [second] } }).success).toBe(false)
  await ask(tool, 'act', { steps: [{ as: 'visitor', do: 'request', method: 'GET', path: '/posts', result: 'posts' }] })
  expect(await ask(tool, 'read', { readings: { posts: { as: 'visitor', result: 'posts', field: 'body' } } })).toMatchObject({ posts: { value: 'ines /book' } })
  await ask(tool, 'end', { attempt })
  expect(options.saved.gaps).toEqual([])
})

const copy = (name: string) => ({ do: 'click', role: 'button', name: 'Copy', makes: { name, key: 'Number', where: {} } }) as const
const another = '"observation":.*Free.*end this visit and begin another\\.'
const settle = (how = '') => `\nHand in a case that takes the same steps with the same timing${how} and checks what comes of it\\. Until then the result stays open\\.`
const accept = ', every page action of the timed group with "dialog": "accept",'
const unexpected = 'An unexpected dialog interrupted the action.'
test.for<[string, Step[], Step[], string[], number, string, string?]>([
  ['Olaf has no button', visit('/', '/full'), pair(click), ['done', 'not sent'], 4, another],
  ['Ines has no button', visit('/full', '/'), pair(click), ['not sent', 'done'], 3, another],
  ['the app asks Ines something', visit('/ask', '/'), pair(click), ['unknown', 'done'], 3, settle(accept), unexpected],
  ['Ines has no button and the app asks Olaf something', visit('/full', '/ask'), pair(click), ['not sent', 'unknown'], 4, settle(accept), unexpected],
  ['two new rows come at once', visit('/jobs'), pair(copy('one'), copy('two')), ['unknown', 'unknown'], 3, settle(), 'Could not identify one new row'],
  ['the app asks Ines after the first of two quick clicks', visit('/ask').slice(0, 1), twice(click), ['unknown'], 2, settle(accept), unexpected],
  ['the page greets Olaf', visit('/'), visit('/', '/hello'), ['done', 'unknown'], 4, 'Welcome.*'],
])('when %s, both results count, nothing follows and the reply says how to go on', async ([, pages, steps, outcomes, stopped, advice, gap]) => {
  await using options = await kiln()
  await using tool = await session(options)
  const attempt = await tool.begin()
  const refused = await refuse(tool, 'act', { steps: [...pages, ...steps, ...pair(click)] })
  expect(results(refused).map(r => r.outcome)).toEqual([...pages.map(() => 'done'), ...outcomes])
  expect(refused).toMatch(new RegExp(`^Stopped at step ${stopped}\\..*${advice}$`, 's'))
  expect(await refuse(tool, 'read', { readings: alerts })).toBe('The visit stopped. End it before starting again.')
  await ask(tool, 'end', { attempt })
  expect(options.saved.gaps).toMatchObject(gap ? [{ reason: 'effect unknown', details: expect.stringContaining(gap) }] : [])
  expect(options.assessVisit).toHaveBeenLastCalledWith(expect.objectContaining({ last: steps, gap: options.saved.gaps[0] }))
})

test('a double click sends two requests, and without the button the visit goes on', async () => {
  await using options = await kiln()
  await using tool = await session(options)
  const attempt = await tool.begin()
  const [open] = visit('/')
  const refused = await refuse(tool, 'act', { steps: [open, ...twice({ ...click, name: 'Cancel' })] })
  expect(results(refused).map(r => r.outcome)).toEqual(['done', 'not sent'])
  expect(await ask(tool, 'act', { steps: twice(click) })).toMatchObject([{ number: 3, outcome: 'done' }, { number: 4, outcome: 'done', timing: 'two requests' }])
  const { first } = await ask(tool, 'read', { readings: { first: alerts.first } })
  const double = { ...recording, steps: [open, ...twice(click)], readings: { first: alerts.first }, checks: [{ id: 'taken', reading: 'first', equals: 'Taken' }] }
  await ask(tool, 'expect', { recording: double, seen: { attempt, readings: { first: first.id } } })
  expect(options.assessCase.mock.calls[0]![0].seen?.recording).toMatchObject({ steps: double.steps, readAfter: { first: 3 } })
  await ask(tool, 'end', { attempt })
  expect(options.saved.gaps).toEqual([])
})

test('two clicks that could not meet stop nothing, but what they show is no proof', async () => {
  await using options = await kiln()
  await using tool = await session(options)
  const attempt = await tool.begin()
  const played = await ask(tool, 'act', { steps: [...visit('/still'), ...pair(click)] })
  expect(played[3]).toMatchObject({ outcome: 'done', missed: { details: 'Ines’s click sent no matching HTTP request.' } })
  const { first, second } = await ask(tool, 'read', { readings: alerts })
  expect(first.value).toBe('Soon')
  const still = { ...recording, steps: [...visit('/still'), ...pair(click)] }
  const reply = await ask(tool, 'expect', { recording: still, seen: { attempt, readings: { first: first.id, second: second.id } } })
  expect(JSON.stringify(reply)).toContain('Step 4 missed its timing there.')
  expect(options.assessCase.mock.calls[0]![0].seen).toBeUndefined()
  await ask(tool, 'end', { attempt })
  expect(options.saved.gaps).toEqual([])
})

test('if one of them saves something first, the next visit brings the two bookings together', async () => {
  await using options = await kiln()
  await using tool = await session(options)
  async function play(steps: Step[]) {
    const attempt = await tool.begin()
    const played = await ask(tool, 'act', { steps })
    await ask(tool, 'end', { attempt })
    return played.at(-1)
  }
  const booked = [...visit('/phone'), ...pair(click)]
  const post = (path: string) => ({ do: 'request', method: 'POST', path }) as const
  expect(await play(booked)).toMatchObject({ missed: { details: 'An extra write kept the two matching requests from arriving together.' } })
  expect(await play([...visit('/phone'), ...pair(post('/number'), post('/book'))])).toMatchObject({ timing: 'forward' })
  expect(await play(booked)).toMatchObject({ timing: 'forward' })
})

test('a visit stopped while one of them still waits keeps the answer of the other', async () => {
  await using options = await kiln()
  const { worker, saved } = options
  const cancel = new AbortController()
  const original = worker.call
  vi.spyOn(worker, 'call').mockImplementation(async (...args) => {
    const reply = await original(...args)
    const { step } = args[1] as { step?: { as: string } }
    if (step?.as === 'Ines') cancel.abort()
    return reply
  })
  await using tool = await session(options)
  await tool.begin()
  const steps = pair({ do: 'request', method: 'POST', path: '/book' }, { do: 'request', method: 'POST', path: '/wait' })
  await expect(call(tool, 'act', { steps }, cancel.signal)).rejects.toThrow()
  await tool.close()
  expect(saved.attempts[0]).toMatchObject({
    reason: 'stopped', steps: [{ number: 1, result: { outcome: 'done', status: 200 } }, { number: 2, result: { outcome: 'unknown' } }],
  })
  expect(saved.gaps).toMatchObject([{ reason: 'stopped' }])
})

describe('a timed visit handed in with a recording', () => {
  const [ines, olaf] = visit('/') as [Step, Step]
  const [first, second] = pair(click) as [Step, Step]
  const alone = (step: Step) => ({ ...step, when: undefined })
  const deciding = (step: Step) => ({ ...step, deciding: true }) as Step

  // Every pair of the visit met. Both alerts were read after its last step, or the replies were read by their names.
  async function seen(steps: Step[], visited: Step[], changes: Partial<Recording> = {}, missed?: number) {
    const asked = Recording.parse({ ...recording, steps, ...changes })
    const assessCase = vi.fn<AssessCase>(async () => ({ cases: [] }))
    const saved = { expectations: [], cases: [], decisions: [], gaps: [], recordings: [], attempts: [], readings: [] }
    const options = {
      saved, assessCase, job: { mode: 'discover', people: Object.keys(people) }, run: { add: async () => {}, asked: { recipe: { people } } },
    } as unknown as Parameters<typeof handleTool>[0]
    const own = visits(options)
    const miss = { details: 'The page was cached.', remedy: 'Try a fresh visit.' }
    own.traces.set('visit', { id: 'visit', purpose: 'look', build: 'after', readings: [], steps: visited.map((step, i) => ({
      number: i + 1, step, result: { outcome: 'done' }, ...'when' in step && step.when && (i + 1 === missed ? { missed: miss } : { timing: 'forward' }),
    })) })
    for (const [id, selector] of Object.entries(asked.readings)) {
      const at = 'result' in selector ? visited.findIndex(s => 'result' in s && s.result === selector.result) + 1 : visited.length
      own.measured.set(id, { at: visited.length, selector, reading: {
        id, attempt: { id: 'visit', purpose: 'look' }, build: 'after', person: selector.as, step: at, place: '/', record: '', field: [id], state: 'read', value: '"Taken"',
      } })
    }
    const readings = Object.fromEntries(Object.keys(asked.readings).map(id => [id, id]))
    const surface = Object.values(asked.readings).some(r => 'result' in r) ? 'api' as const : 'page' as const
    const entry = { ...promise, id: 'e1', surface, basis: 'current', writtenBy: 'session' } as const
    const { text } = await submitCase(options, own, entry, new Set(), { recording: asked, seen: { attempt: 'visit', readings } }, new AbortController().signal)
    return assessCase.mock.calls[0]![0].seen?.recording ?? text
  }

  test('keeps the timing, both readings and the deciding click if the recording leaves out the timing', async () => {
    expect(await seen([ines, alone(olaf), first, deciding(alone(second))], [ines, olaf, first, second])).toMatchObject({
      steps: [ines, olaf, first, deciding(second)], readAfter: { first: 4, second: 4 },
    })
  })

  test('does not take an earlier click for the one of the pair', async () => {
    const visited = [ines, olaf, alone(second), first, second]
    expect(await seen([ines, olaf, first, deciding(second)], visited)).toMatchObject({ steps: visited.with(4, deciding(second)) })
    const cancel = { ...first, name: 'Cancel' } as Step
    expect(await seen([ines, olaf, first, second], [ines, olaf, first, first, second], { control: { number: 3, step: cancel } })).toMatchObject({
      control: { number: 4, step: cancel },
    })
    const twice = [ines, olaf, cancel, second, first, second]
    expect(await seen([ines, olaf, first, deciding(second)], twice)).toMatchObject({ steps: twice.with(5, deciding(second)) })
    // Without its timing nobody can tell which of the two was meant.
    expect(await seen([ines, olaf, first, deciding(alone(second))], visited)).toContain('Identify the same deciding action')
  })

  test('keeps the deciding click when the control replaces the other click', async () => {
    const cancel = { ...first, name: 'Cancel' } as Step
    const control = { number: 3, step: cancel }
    const visited = [ines, olaf, cancel, first, second]
    expect(await seen([ines, olaf, first, deciding(second)], visited, { control })).toMatchObject({
      steps: visited.with(4, deciding(second)), control: { ...control, number: 4 },
    })
    const again = [ines, olaf, first, second, deciding(first), second]
    expect(await seen(again, [...visited, deciding(first), second], { control })).toMatchObject({
      steps: [...visited, deciding(first), second], control: { ...control, number: 4 },
    })
  })

  test('takes each reply from the request that the recording names', async () => {
    const send = (result: string, day: string) => ({ do: 'request', method: 'POST', path: '/book', body: { day }, result }) as const
    const readings = { first: { as: 'Ines', result: 'one', field: 'body' }, second: { as: 'Olaf', result: 'two', field: 'body' } } as const
    const visited = pair(send('one', 'Friday'), send('two', 'Friday'))
    expect(await seen([visited[0]!, alone(visited[1]!)], visited, { readings })).toMatchObject({ steps: visited })
    expect(await seen(pair(send('one', 'Friday'), send('two', 'Monday')), visited, { readings })).toContain('“second” came from a different action')
  })

  test('counts only if the clicks met, while the pages can have opened one after the other', async () => {
    const steps = [ines, olaf, first, second]
    expect(await seen(steps, steps, {}, 4)).toContain('Step 4 missed its timing there.')
    expect(await seen(steps, steps, {}, 2)).toMatchObject({ steps })
  })
})

// A second reader gets the recording with its private inputs masked.
function challenge(options: Awaited<ReturnType<typeof kiln>>, changes: Partial<Recording> = {}, order?: Order) {
  const { saved, detail } = options
  const original = Recording.parse({ ...recording, ...changes })
  const { ifBroken, ...asked } = publicRecording(original, [], {})
  saved.expectations.push({ ...promise, id: 'e1', basis: 'current', writtenBy: 'session' })
  saved.recordings.push(original)
  const job = { ...detail, mode: 'challenge', expectation: saved.expectations[0]!, recording: asked, check: 'taken', attempts: [], order } satisfies Job
  return Object.assign(handleTool({ ...options, job }), { steps: asked.steps })
}

test('a second reader sends both requests in the order of the failed attempt, on both builds', async () => {
  await using options = await kiln()
  await using tool = challenge(options, {}, 'reverse')
  for (const build of ['after', 'before']) {
    const attempt = await ask(tool, 'begin', { build })
    expect(await ask(tool, 'act', { steps: tool.steps })).toMatchObject([{}, { timing: 'reverse' }, {}, { timing: 'reverse' }])
    expect(await ask(tool, 'read', { readings: alerts })).toMatchObject({ first: { value: 'Taken' }, second: { value: 'Booked' } })
    await ask(tool, 'end', { attempt })
  }
})

test('private requests are sent only if both people send the same ones together', async () => {
  await using options = await kiln()
  const send = (password: string) => ({ do: 'request', method: 'POST', path: '/book', body: { password } }) as const
  await using tool = challenge(options, {
    steps: pair(send('mock-ines'), send('mock-olaf')), readings: { first: { ...alerts.first, path: '/' }, second: { ...alerts.second, path: '/' } },
  })
  const [first, second] = tool.steps as [Step, Step]
  const alone = { ...second, when: undefined }
  async function bodies(...calls: Step[][]) {
    const attempt = await ask(tool, 'begin', { build: 'after' })
    for (const steps of calls) await ask(tool, 'act', { steps })
    await ask(tool, 'end', { attempt })
    return options.saved.attempts.at(-1)!.steps.map(({ step }) => step?.do === 'request' && step.body)
  }
  expect(await bodies([first, second])).toEqual([{ password: 'mock-ines' }, { password: 'mock-olaf' }])
  expect(options.assessVisit).toHaveBeenLastCalledWith(expect.objectContaining({ last: pair(send('mock-ines'), send('mock-olaf')) }))
  const masked = { password: '[private]' }
  expect(await bodies([{ ...first, as: 'Olaf' } as Step, { ...second, as: 'Ines' } as Step])).toEqual([masked, masked])
  expect(await bodies([first, { ...second, body: { ...masked, day: 'Friday' } } as Step])).toEqual([masked, { ...masked, day: 'Friday' }])
  expect(await bodies([alone, { ...first, when } as Step])).toEqual([masked, masked])
  expect(await bodies([first], [alone])).toEqual([masked, masked])
  expect(await options.journal()).not.toContain('mock-')
})

test('a password typed before the answer stays hidden, and is typed only then', async () => {
  await using options = await kiln()
  const as = 'Ines'
  const type = { as, do: 'type', role: 'textbox', name: 'Password', text: 'mock-key' } as const
  await using tool = challenge(options, {
    steps: [{ as, do: 'open', path: '/next' }, { as, ...click }, { ...type, when: 'before the answer' }],
    readings: { first: alerts.first }, checks: [{ id: 'taken', reading: 'first', equals: 'Friday' }],
  })
  const [open, next, hidden] = tool.steps as [Step, Step, Step]
  const attempt = await ask(tool, 'begin', { build: 'after' })
  expect(await ask(tool, 'act', { steps: [open, next, hidden] })).toMatchObject([{}, {}, { outcome: 'done', timing: 'late' }])
  const look = JSON.stringify(await ask(tool, 'look', { as }))
  expect(look).toContain('[private]')
  expect(look).not.toContain('mock-key')
  await ask(tool, 'end', { attempt })
  expect(options.saved.attempts.at(-1)!.steps[2]!.step).toMatchObject({ text: 'mock-key' })
  await ask(tool, 'begin', { build: 'after' })
  await ask(tool, 'act', { steps: [open, next] })
  await ask(tool, 'act', { steps: [{ ...hidden, when: undefined }] })
  expect(options.saved.attempts.at(-1)!.steps[2]!.step).toMatchObject({ text: '[private]' })
  expect(await options.journal()).not.toContain('mock-key')
})
