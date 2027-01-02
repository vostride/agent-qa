import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assess } from '@vostride/answers/attempts'
import { Recording, type AppRead, type Proposal, type Step } from '@vostride/protocol/cases'
import type { Run } from '@vostride/protocol/facts'
import { ToolCall, type Job, type ToolResult } from '@vostride/protocol/session'
import { talk } from '@vostride/protocol/talk'
import { describe, expect, test, vi } from 'vitest'
import { play } from './attempt.ts'
import { restore } from './repairs.ts'
import { replay } from './replay.ts'
import { docker, findImage } from './rooms/docker.ts'
import { sessionJobs } from './search/jobs.ts'
import { startSession } from './session.ts'
import { loadRun, startRun } from './store.ts'
import { handleTool } from './tools.ts'
import type { AssessCase } from './tools/cases.ts'

const words = 'Each reservation appears in the catalogue.'
const message = 'Reserving a book is faster.'
const promise: Proposal = {
  version: 1, id: 'book', says: words, action: 'Read reservations', setup: 'One book is reserved.',
  surface: 'api', as: 'Paz', sources: [{ from: 'before', file: 'README.md', words, line: 1, through: 1 }],
}
const list = { entries: [promise], exclusions: [] }
const recording = Recording.parse({
  version: 1, expectation: 'e1', ifBroken: 'The reservation is missing',
  steps: [
    { as: 'Ren', do: 'request', method: 'POST', path: '/reserve', deciding: true, result: 'sent' },
    { as: 'Paz', do: 'request', method: 'GET', path: '/count', result: 'count' },
  ],
  readings: { sent: { as: 'Ren', result: 'sent', field: 'body' }, total: { as: 'Paz', result: 'count', field: 'body' } },
  checks: [{ id: 'setup', reading: 'sent', given: true, equals: 'Reserved' }, { id: 'rows', reading: 'total', equals: '1', kind: 'number' }],
})
const open = { do: 'open', as: 'Paz', path: '/start' } as const
const reserve = { do: 'click', as: 'Paz', role: 'button', name: 'Reserve', deciding: true } as const
const notice = { as: 'Paz', role: 'status' }
type Request = Extract<Step, { do: 'request' }>
const speed: Proposal = { ...promise, id: 'speed', says: message, sources: [{ from: 'message', words: message }] }
const gap = { expectation: 'e2', reason: 'cannot measure', details: 'No duration recorded.', remedy: 'Time a reservation.' }
const app = (changed: boolean) => `
import { createServer } from 'node:http'
let visited = false
let count = 0
let shelf = 'Emma'
const slips = []
let mail = 'paz@example.test'
let note = 'None'
createServer((request, response) => {
  if (request.url === '/start') visited = true
  if (request.url === '/reset') count = 0
  if (request.url === '/sort' && ${changed}) shelf = ''
  if (request.url.startsWith('/shelf')) return response.end(JSON.stringify(shelf))
  if (request.url === '/cancel' && request.method === 'POST') count--
  if (request.url === '/reserve' && request.method === 'POST') {
    count++
    slips.push(crypto.randomUUID())
    return response.end(JSON.stringify('Reserved'))
  }
  if (request.url === '/latest') return response.end(JSON.stringify(slips.at(${changed ? 0 : -1})))
  if (request.url === '/count') return response.end(JSON.stringify(visited && ${changed} ? 0 : count))
  const state = request.url === '/mine' && !${changed} ? 'Reserved' : 'Available'
  response.setHeader('Content-Type', 'text/html')
  if (request.url === '/perks') return response.end('<h1>Perks</h1><img src="https://logo.example/logo.png" alt="">' +
    '<button onclick="this.outerHTML=&quot;&lt;p role=alert&gt;Reserved&lt;/p&gt;&quot;">Reserve</button>')
  if (request.url === '/slips') return response.end('<h1>Slips</h1><table><tr><th>Number</th></tr>' +
    slips.map(slip => '<tr><td>' + slip + '</td></tr>').join('') + '</table><a href="/slips">Slips</a>')
  if (request.url === '/badge') return response.end('<label>Code <input type="${changed ? 'text' : 'password'}"></label>')
  if (request.url === '/pickup') return response.end('<p role="status">Closed</p><label>Code <input></label>')
  if (request.url === '/address') return response.end('<label>PIN code <input></label>')
  if (request.url === '/note' && request.method === 'POST') note = 'Keep for Sol'
  if (request.url === '/tidy' && request.method === 'POST') note = 'None'
  if (request.url === '/pins') return response.end('<p role="status">' + note + '</p>')
  if (request.url === '/desk') return response.end('<form method="post" action="/note"><button>${changed ? 'Pin' : 'Sort'}</button></form>')
  if (request.url === '/account') {
    if (request.method === 'POST' && ${changed}) mail = 'None'
    return response.end('<p role="status">' + mail + '</p><form method="post"><label>Password <input type="password"></label><button>Save</button></form>')
  }
  response.end('<h1>Catalogue</h1><p>Check availability <a href="/">before reserving.</a></p>' +
    '<p role="status" id="notice">' + state + '</p><button onclick="alert(1)">Pay</button>' +
    '<button onclick="notice.textContent=&quot;${changed ? 'Reserved' : 'Pending'}&quot;">Reserve</button>' +
    '<button onclick="notice.textContent=&quot;Reserved&quot;">Confirm</button>')
}).listen(8080, '127.0.0.1', () => console.log('Books ready'))`

// The recipe names it, so every visit has it.
const desk = `import { createServer } from 'node:http'
export default api => {
  api.on('test_start', ({ port }) => createServer((_, reply) => reply.end()).listen(port))
  api.registerReading('total', { description: 'How many books are reserved', execute: async (_, { app }) => (await fetch(app.url + '/count')).json() })
}`

async function library(change = message, environment?: Record<string, string>, request?: string) {
  await using stack = new AsyncDisposableStack()
  const { path } = stack.use(await mkdtempDisposable(join(tmpdir(), 'books-')))
  const folders = { before: join(path, 'old'), after: join(path, 'new') }
  for (const [build, folder] of Object.entries(folders)) {
    await mkdir(join(folder, '.vostride/extensions'), { recursive: true })
    await writeFile(join(folder, '.vostride/extensions/desk.ts'), desk)
    await writeFile(join(folder, 'README.md'), words)
    await writeFile(join(folder, 'app.mjs'), app(build === 'after'))
    const skill = join(folder, '.agents/skills/lend')
    await mkdir(skill, { recursive: true })
    await writeFile(join(skill, 'SKILL.md'), 'Lend a book on the ' + build)
  }
  const people = { Paz: '/paz', Ren: '/ren', Sol: '/sol' }
  const recipe = { image: 'node:24', ready: 'Books ready', start: ['node', 'app.mjs'], people, environment }
  const input = JSON.stringify({ version: 1, recipe, message: change, request, before: 'old', after: 'new' })
  const { signal } = new AbortController()
  const run = await startRun(path, input, folders, signal)
  const { registry, saved: base } = await restore(run, signal)
  const image = await findImage(recipe.image, signal, () => {})
  const saved: Run = {
    ...base, version: 1, rules: 1, id: run.id, input: 'asked.json', answer: 'could not check', elapsedMs: 1,
    attempts: [], readings: [], files: [], warnings: [], questions: [], oldBugs: [], omissions: [], image, builds: run.builds,
  }
  const workerPath = fileURLToPath(import.meta.resolve('@vostride/worker/main'))
  const child = spawn(process.execPath, [workerPath], { stdio: ['pipe', 'pipe', 'inherit'] })
  const ended = once(child, 'close')
  const worker = { ...talk({ input: child.stdout, output: child.stdin }), pairs: new Map() }
  stack.defer(async () => {
    await worker.close()
    await ended
    expect(await docker(['ps', '--all', '--filter', 'label=vostride.run=' + run.folder, '--format', '{{.Names}}'])).toBe('')
  })
  const assessVisit = vi.fn(async () => {})
  const assessCase = vi.fn<AssessCase>(async () => ({ cases: [] }))
  const detail = { seconds: 120, people: ['Paz', 'Ren', 'visitor'], ...await registry.initial() }
  const job: Job = { mode: 'discover', ...detail }
  const options = { run, registry, signal, job, saved, worker, image, seed: undefined, assessCase, assessVisit }
  const resources = stack.move()
  return {
    ...options, detail, path, [Symbol.asyncDispose]: () => resources.disposeAsync(),
    async finish() {
      await run.finish(saved)
      return loadRun(run.folder)
    },
  }
}

function call(tool: ReturnType<typeof handleTool>, name: ToolCall['name'], input: unknown, signal = new AbortController().signal) {
  return tool({ ...ToolCall.parse({ name, input, id: crypto.randomUUID() }), signal })
}

function accepted(result: ToolResult) {
  if ('refused' in result) throw new Error(result.refused)
  return result.text
}

test('the list keeps valid entries and their IDs, local to its session, with a reason for each inability', async () => {
  await using options = await library()
  await using tool = handleTool(options)
  const { run, saved, assessCase } = options
  for (const [name, input] of [
    ['act', { steps: [open] }], ['begin', { build: 'after' }], ['expect', { recording }], ['cannot', gap],
    ['validate', { word: 'unsure', old: false, because: 'No visit.' }],
  ] as const) expect(await call(tool, name, input)).toHaveProperty('refused')
  const source = { build: 'before', file: 'README.md' }
  expect(accepted(await call(tool, 'source', source))).toContain('1\t' + words)
  expect(await call(tool, 'source', { ...source, file: 'asked.json' })).toHaveProperty('refused')
  expect(accepted(await call(tool, 'diff', {}))).not.toContain('kill')
  expect(await call(tool, 'promises', { entries: [], exclusions: [] })).toHaveProperty('refused')
  const wrong = { ...speed, sources: [{ from: 'message', words: 'Reserving a book' }, ...speed.sources] }
  expect(await call(tool, 'promises', { entries: [wrong, promise], exclusions: [] })).toMatchObject({
    refused: expect.stringMatching(/\{"book":"e1"\}.*\nspeed, “Reserving a book”/),
  })
  expect(saved.expectations).toMatchObject([{ id: 'e1', says: words }])
  expect(tool.submitted.promises).toBeUndefined()
  expect(await readFile(join(run.folder, 'events.jsonl'), 'utf8')).toContain('"kind":"expectation"')
  expect(await call(tool, 'begin', { build: 'after' })).toHaveProperty('refused')
  expect(JSON.parse(accepted(await call(tool, 'promises', { entries: [speed], exclusions: [] })))).toEqual({ speed: 'e2' })
  expect(tool.submitted.promises).toBeDefined()
  expect(JSON.parse(accepted(await call(tool, 'promises', { ...list, entries: [speed, promise] })))).toEqual({ speed: 'e2', book: 'e1' })
  expect(await call(tool, 'promises', { irrelevant: true, entries: [], exclusions: [{ says: 'None', reason: 'A typo', sources: [] }] })).toHaveProperty('refused')
  expect(await call(tool, 'cannot', { ...gap, proof: { readings: ['invented'] } })).toHaveProperty('refused')
  accepted(await call(tool, 'cannot', { ...gap, proof: { sources: speed.sources } }))
  expect(saved.gaps).toMatchObject([{ ...gap, untried: [message] }])
  expect(await readFile(join(run.folder, 'events.jsonl'), 'utf8')).toContain('"proof":{"sources":[{"from":"message"')
  expect(await call(tool, 'expect', { recording: { ...recording, expectation: 'book' } })).toHaveProperty('refused')
  for (const as of ['Sol', 'visitor', 'Ali']) {
    const other = structuredClone(recording)
    other.steps[1] = { do: 'request', as, path: '/count', method: 'GET', result: 'count' }
    other.readings.total!.as = as
    expect(await call(tool, 'expect', { recording: other })).toHaveProperty('refused')
  }
  expect(await call(tool, 'expect', { recording: { ...recording, readings: {
    ...recording.readings, total: { as: 'Paz', path: '/', lines: true },
  } } })).toHaveProperty('refused')
  expect(await call(tool, 'expect', { recording: { ...recording, checks: [{ ...recording.checks[1], replaces: 'unknown' }] } })).toHaveProperty('refused')
  expect(assessCase).not.toHaveBeenCalled()
  accepted(await call(tool, 'expect', { recording }))
  expect(assessCase).toHaveBeenCalledOnce()
  expect(assessCase.mock.calls[0]![0].recording.checks.map(c => c.id)).toEqual(['c1', 'c2'])
  expect(saved.attempts).toEqual([])
  await using next = handleTool(options)
  accepted(await call(next, 'promises', { ...list, entries: [speed] }))
  expect(await call(next, 'expect', { recording })).toHaveProperty('refused')
  const loaded = await options.finish()
  expect(loaded.expectations).toHaveLength(2)
  expect(loaded.cases).toMatchObject([{ answer: 'could not check', check: 'c2' }])
})

test('an unquoted request and a wrong exclusion leave the valid entries in the journal', async () => {
  const request = 'Send a reservation by post.'
  await using options = await library(message, undefined, request)
  await using tool = handleTool(options)
  const local = { says: 'Print a list.', reason: 'Outside the change.', sources: [] }
  const skipped = { says: 'Send a letter.', reason: 'No postal service.', sources: [{ from: 'message', words: 'Wrong.' }] }
  expect(await call(tool, 'promises', { entries: [promise, speed], exclusions: [local, skipped] })).toMatchObject({
    refused: expect.stringMatching(/\{"book":"e1","speed":"e2"\}.*\nSend a letter\..*Wrong\..*\nInclude the request/),
  })
  expect(tool.submitted.promises).toBeUndefined()
  expect(options.saved.expectations).toHaveLength(2)
  expect(options.saved.exclusions).toEqual([local])
  const corrected = { ...skipped, sources: [{ from: 'request', words: request }] }
  expect(accepted(await call(tool, 'promises', { entries: [], exclusions: [corrected] }))).toBe('{}')
  expect(tool.submitted.promises).toBeDefined()
  expect(await options.finish()).toMatchObject({ expectations: [{ id: 'e1' }, { id: 'e2' }], exclusions: [local, corrected] })
})

test('a scripted session keeps the first page and the failed reading when its shorter replay passes', async () => {
  await using options = await library()
  const { path, saved, signal, job, assessCase, assessVisit } = options
  const entry = pathToFileURL(join(path, 'reader.mjs'))
  await writeFile(entry, `
    import assert from 'node:assert/strict'
    import { serveSession } from '${import.meta.resolve('@vostride/session/channel')}'
    await serveSession(async (_job, { tools, signal }) => {
      const accepted = []
      async function send(name, input, id, refused = false) {
        const result = await tools.find(t => t.name === name).call(input, { id, signal })
        if (refused) return assert.ok(result.refused)
        assert.ok(!result.refused, result.refused)
        accepted.push(id)
        return result
      }
      try {
        const recording = ${JSON.stringify(recording)}
        recording.control = { number: 1, step: { ...recording.steps[0], path: '/cancel' } }
        await send('expect', { recording }, 'early', true)
        const ids = await send('promises', ${JSON.stringify(list)}, 'list')
        recording.expectation = JSON.parse(ids.text).book
        const { text: attempt } = await send('begin', { build: 'after' }, 'visit')
        await send('read', { readings: { first: { as: 'Paz', path: '/start', lines: true } } }, 'first')
        const picture = await send('look', { as: 'Paz', search: 'Catalogue', picture: true }, 'look')
        assert.match(picture.pictures[0].data, /^iVBORw0KGgo/)
        assert.match(picture.text, /Catalogue/)
        assert.doesNotMatch(picture.text, /preview.png|availability|scan/)
        const { deciding, ...write } = recording.steps[0]
        const actions = { steps: [write] }
        await send('act', actions, 'reserve')
        await send('act', actions, 'reserve', true)
        const setup = await send('read', { readings: { sent: recording.readings.sent } }, 'setup')
        const { sent } = JSON.parse(setup.text)
        await send('act', { steps: [recording.steps[1]] }, 'check')
        const { text } = await send('read', { readings: recording.readings }, 'results')
        const { total } = JSON.parse(text)
        assert.equal(total.value, 0)
        const seen = { attempt, readings: { sent: sent.id, total: total.id } }
        const reply = await send('expect', { recording, seen }, 'replay')
        const result = JSON.parse(reply.text)
        assert.equal(result.cases[0].next[0].ask, 'full recording')
        assert.deepEqual(result.readings.filter(r => r.check === result.ids.rows).map(r => r.value), [1, 1])
        assert.doesNotMatch(reply.text, /kept|files\\/|pending\\//)
        await send('end', { attempt }, 'end')
        return { accepted }
      } catch (error) {
        return { accepted, reason: 'unusable', detail: error.stack }
      }
    })
  `)
  assessCase.mockImplementation(async ({ expectation, recording, seen, signal }) => {
    expect(seen?.recording.steps.map(s => s.do)).toEqual(['open', 'request', 'request'])
    expect(seen?.observations.map(r => r.step)).toEqual([2, 3])
    const full = await play({ ...options, signal, recording: seen!.recording, purpose: 'look', build: 'after' })
    expect(full.trace.reason, full.trace.details).toBeUndefined()
    expect(full.readings[1]).toMatchObject({ value: '0' })
    saved.attempts.push(full.trace)
    saved.readings.push(...full.readings)
    for (const build of ['after', 'before'] as const) {
      const result = await play({ ...options, signal, recording, purpose: build === 'after' ? 'first' : 'before', build })
      saved.attempts.push(result.trace)
      saved.readings.push(...result.readings)
    }
    return assess({ expectation, recording, seen }, saved)
  })
  await using tool = handleTool(options)
  const result = await startSession({ entry, job, signal, handleTool: tool })
  if ('reason' in result) throw new Error(result.detail)
  expect(result.accepted).toContain('replay')
  expect(assessVisit).toHaveBeenCalledOnce()
  expect(assessCase).toHaveBeenCalledOnce()
  const replay = assessCase.mock.calls[0]![0].seen!.recording
  expect(replay.control).toMatchObject({ number: 2 })
  expect(replay.steps[1]).toMatchObject({ deciding: true })
  const loaded = await options.finish()
  expect(loaded.cases[0]).toMatchObject({ answer: 'could not check', tried: 1, next: [{ ask: 'full recording' }] })
  expect(loaded.attempts[0]).toMatchObject({ purpose: 'look', eligible: false, steps: [{ step: open }, {}, {}] })
  expect(loaded.files.some(file => file.path.endsWith('.png'))).toBe(true)
  expect(loaded.files.some(file => file.path.endsWith('.body'))).toBe(true)
}, 150_000)

test('the promised person takes part in a case, and one effect is read where it was promised', async () => {
  await using options = await library()
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', list))
  const hand = (change: Partial<Recording>) => call(tool, 'expect', { recording: { ...recording, ...change } })
  expect(await hand({ control: { as: { Paz: 'Ira' } } })).toMatchObject({
    refused: expect.stringContaining('Add “Ira” and their sign-in path to recipe.people.'),
  })
  const [send, count] = recording.steps as [Request, Request]
  const { deciding, result, ...reserve } = send
  const { sent, total } = recording.readings as Record<string, AppRead>
  const byRen = (first: Step) => ({
    steps: [first, { ...send, path: '/cancel' }, { ...count, as: 'Ren' }], readings: { sent: sent!, total: { ...total!, as: 'Ren' } },
  })
  expect(await hand(byRen(open))).toMatchObject({ refused: expect.stringContaining('as Paz') })
  accepted(await hand(byRen({ ...reserve, as: 'Paz' })))
  const page = { as: 'Ren', path: '/', lines: true } as const
  const shown = { readings: { ...recording.readings, page } }
  const effect = { id: 'page', reading: 'page', says: 'Available' }
  expect(await hand({ ...shown, checks: [recording.checks[0]!, effect] })).toMatchObject({ refused: expect.stringContaining('(api)') })
  accepted(await hand({ ...shown, checks: [...recording.checks, effect] }))
  expect(options.assessCase).toHaveBeenCalledTimes(2)
})

test('a case is played alone when the visit given with it does not fit, and the answer says why', async () => {
  await using options = await library()
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', list))
  const attempt = accepted(await call(tool, 'begin', { build: 'after' }))
  accepted(await call(tool, 'act', { steps: recording.steps }))
  const { sent } = JSON.parse(accepted(await call(tool, 'read', { readings: recording.readings })))
  const seen = { attempt, readings: { total: sent.id } }
  const { ids, visit } = JSON.parse(accepted(await call(tool, 'expect', { recording, seen })))
  expect(Object.keys(ids)).toEqual(['setup', 'rows'])
  expect(visit).toMatch(/^Your visit does not fit, .* “total”/)
  expect(options.assessCase).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ seen: undefined }))
})

test('expect names the reading and plays the recording when seen.readings names a check', async () => {
  await using options = await library()
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', list))
  const attempt = accepted(await call(tool, 'begin', { build: 'after' }))
  accepted(await call(tool, 'act', { steps: recording.steps }))
  const { sent, total } = JSON.parse(accepted(await call(tool, 'read', { readings: recording.readings })))
  accepted(await call(tool, 'end', { attempt }))
  const seen = { attempt, readings: { sent: sent.id, rows: total.id } }
  options.assessCase.mockImplementationOnce(async input => ({ cases: await replay(options, options.saved, input) }))
  const { ids, visit, readings } = JSON.parse(accepted(await call(tool, 'expect', { recording, seen })))
  expect(options.assessCase).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ seen: undefined }))
  expect(readings).toContainEqual(expect.objectContaining({ purpose: 'first', check: ids.rows, value: 1 }))
  expect(visit).toContain('In seen.readings, use the reading name “total” for the check “rows”.')
})

test('a value from a visit cannot answer for the one that each attempt saves', async () => {
  await using options = await library()
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', list))
  const attempt = accepted(await call(tool, 'begin', { build: 'after' }))
  const [order] = recording.steps as [Request]
  const steps: Step[] = [
    { ...order, result: undefined, deciding: undefined }, { do: 'open', as: 'Paz', path: '/slips' }, order,
    { do: 'click', as: 'Paz', role: 'link', name: 'Slips', makes: { name: 'slip', key: 'Number', where: {} } },
    { do: 'request', as: 'Paz', method: 'GET', path: '/latest', result: 'latest' },
  ]
  accepted(await call(tool, 'act', { steps }))
  const readings = { latest: { as: 'Paz', result: 'latest', field: 'body' } }
  const { latest } = JSON.parse(accepted(await call(tool, 'read', { readings })))
  const { visit } = JSON.parse(accepted(await call(tool, 'expect', {
    recording: { ...recording, steps, readings, checks: [{ id: 'last', reading: 'latest', equals: '{slip}' }] },
    seen: { attempt, readings: { latest: latest.id } },
  })))
  expect(visit).toMatch(/^Your visit does not fit, .* saves a value of its own/)
  expect(options.assessCase).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ seen: undefined }))
})

test('the reply to a form belongs to its page, and the reply of the API does not', async () => {
  await using options = await library()
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', { ...list, entries: [{ ...promise, surface: 'page' }] }))
  const [order] = recording.steps as [Request]
  const send = (form?: true) => call(tool, 'expect', { recording: {
    ...recording, steps: [{ ...order, as: 'Paz', form, body: { copies: 101 } }],
    readings: { reply: { as: 'Paz', result: 'sent', field: 'body' } }, checks: [{ id: 'reason', reading: 'reply', says: 'At most 5' }],
  } })
  expect(await send()).toMatchObject({ refused: expect.stringContaining('on the promised surface (page)') })
  accepted(await send(true))
})

test('full replay keeps the notice after a click when the setup reading opened the page', async () => {
  await using options = await library()
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', { ...list, entries: [{ ...promise, surface: 'page' }] }))
  const attempt = accepted(await call(tool, 'begin', { build: 'after' }))
  const initial = { ...notice, path: '/start' }
  const first = JSON.parse(accepted(await call(tool, 'read', { readings: { initial } })))
  expect(first.initial.value).toBe('Available')
  accepted(await call(tool, 'act', { steps: [reserve] }))
  const last = JSON.parse(accepted(await call(tool, 'read', { readings: { notice } })))
  expect(last.notice.value).toBe('Reserved')
  accepted(await call(tool, 'end', { attempt }))
  options.assessCase.mockImplementationOnce(async ({ recording, seen }) => {
    expect(recording.readings.initial).toEqual(initial)
    expect(seen!.recording.checks).toEqual(recording.checks)
    const full = Recording.parse(seen!.recording)
    expect(full.readAfter).toEqual({ initial: 1, notice: 2 })
    expect(ToolCall.safeParse({ id: 'early', name: 'expect', input: { recording: full } }).success).toBe(false)
    const result = await play({ ...options, recording: full, purpose: 'look', build: 'after' })
    expect(result.readings).toMatchObject([{ step: 1, value: '"Available"' }, { step: 2, value: '"Reserved"' }])
    options.saved.attempts.push(result.trace)
    options.saved.readings.push(...result.readings)
    return { cases: [] }
  })
  accepted(await call(tool, 'expect', {
    recording: {
      version: 1, expectation: 'e1', ifBroken: 'The book is reserved before confirmation',
      steps: [open, reserve], readings: { initial, notice },
      checks: [{ id: 'page', reading: 'initial', given: true, equals: 'Available' }, { id: 'state', reading: 'notice', equals: 'Available' }],
    },
    seen: { attempt, readings: { initial: first.initial.id, notice: last.notice.id } },
  }))
  expect(options.assessCase).toHaveBeenCalledOnce()
  expect((await options.finish()).attempts[1]?.steps).toHaveLength(2)
})

test('an empty list beside a blocked logo lets a visit read the other person’s alerts', async () => {
  await using options = await library()
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', { ...list, entries: [{ ...promise, surface: 'page' }] }))
  const attempt = accepted(await call(tool, 'begin', { build: 'after' }))
  const steps = [{ ...open, as: 'Ren', path: '/perks' }, { ...open, path: '/perks' }, reserve]
  accepted(await call(tool, 'act', { steps }))
  const alerts = { role: 'alert', all: true }
  const readings = { left: { as: 'Ren', ...alerts }, right: { as: 'Paz', ...alerts } }
  const { left, right } = JSON.parse(accepted(await call(tool, 'read', { readings })))
  expect(left).toMatchObject({ state: 'not read', notFound: 'entries' })
  expect(right.value).toEqual(['Reserved'])
  accepted(await call(tool, 'end', { attempt }))
  const rule = { id: 'alert', reading: 'left', or: 'right', says: 'Reserved' }
  const check = { ...recording, steps, readings, checks: [rule] }
  const seen = { attempt, readings: { left: left.id, right: right.id } }
  accepted(await call(tool, 'expect', { recording: check, seen }))
  expect(options.assessCase.mock.calls[0]![0].seen?.readings).toEqual(seen.readings)
})

test('the last observed notice precedes a new page check and survives omitting the click', { timeout: 120_000 }, async () => {
  await using options = await library()
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', { ...list, entries: [{ ...promise, surface: 'page' }] }))
  const attempt = accepted(await call(tool, 'begin', { build: 'after' }))
  accepted(await call(tool, 'act', { steps: [open, reserve] }))
  const { state } = JSON.parse(accepted(await call(tool, 'read', { readings: { state: notice } })))
  accepted(await call(tool, 'end', { attempt }))
  expect(state.value).toBe('Reserved')
  accepted(await call(tool, 'expect', {
    recording: {
      version: 1, expectation: 'e1', ifBroken: 'The book is not reserved', steps: [open, reserve],
      readings: { heading: { as: 'Paz', path: '/mine', role: 'heading' }, state: notice },
      checks: [{ id: 'page', reading: 'heading', equals: 'Catalogue' }, { id: 'status', reading: 'state', equals: 'Reserved' }],
    },
    seen: { attempt, readings: { state: state.id } },
  }))
  const { expectation, seen, signal } = options.assessCase.mock.calls[0]![0]
  const full = structuredClone(seen!.recording)
  for (const check of full.checks) check.id = 'full-' + check.id
  const { saved } = options
  saved.recordings.push(full)
  const cases = await replay(options, saved, { expectation, recording: full, signal })
  saved.cases.push(...cases)
  const loaded = await options.finish()
  const observations = loaded.readings.filter(r => r.check === full.checks[1]!.id)
  expect(observations.find(r => r.attempt.purpose === 'first')).toMatchObject({ step: 2, place: '/start', value: '"Reserved"' })
  expect(observations.find(r => r.attempt.purpose === 'control')).toMatchObject({ step: 1, place: '/start', value: '"Available"' })
  expect(cases[1]).toMatchObject({ answer: 'works', control: 'without the deciding step' })
})

test('a visit that read an extension before and after its only step is played in the same order, also in the control', { timeout: 120_000 }, async () => {
  await using options = await library(message, { DESK: '{desk.host}' })
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', { ...list, entries: [{ ...promise, surface: 'extension' }] }))
  const steps = [{ ...recording.steps[0], as: 'Paz' }]
  const total = { as: 'Paz', read: 'desk total' }
  const attempt = accepted(await call(tool, 'begin', { build: 'after' }))
  const early = JSON.parse(accepted(await call(tool, 'read', { readings: { before: total } })))
  accepted(await call(tool, 'act', { steps }))
  const late = JSON.parse(accepted(await call(tool, 'read', { readings: { after: total } })))
  accepted(await call(tool, 'end', { attempt }))
  accepted(await call(tool, 'expect', {
    recording: {
      version: 1, expectation: 'e1', ifBroken: 'The reservation is not counted', steps, readings: { before: total, after: total },
      checks: [{ id: 'none', reading: 'before', given: true, equals: '0' }, { id: 'one', reading: 'after', equals: '1' }],
    },
    seen: { attempt, readings: { before: early.before.id, after: late.after.id } },
  }))
  const { expectation, seen, signal } = options.assessCase.mock.calls[0]![0]
  const full = structuredClone(seen!.recording)
  expect(full.readAfter).toEqual({ before: 0, after: 1 })
  for (const check of full.checks) check.id = 'full-' + check.id
  const { saved } = options
  saved.recordings.push(full)
  const cases = await replay(options, saved, { expectation, recording: full, signal })
  expect(cases).toMatchObject([{ answer: 'works', control: 'without the deciding step' }])
  saved.cases.push(...cases)
  const loaded = await options.finish()
  const observations = (purpose: string) => loaded.readings.filter(r => r.check && r.attempt.purpose === purpose)
  expect(observations('first')).toMatchObject([{ value: '"0"' }, { step: 1, value: '"1"' }])
  expect(observations('control')).toMatchObject([{ value: '"0"' }, { value: '"0"' }])
  expect(observations('control').some(r => r.step)).toBe(false)
})

test('a visit can go on after a command that it cannot run, and a case with one is refused by the same words', async () => {
  await using options = await library()
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', { ...list, entries: [{ ...promise, surface: 'command', as: 'visitor' }] }))
  const count = { do: 'run', command: 'node tasks/count.mjs', result: 'job' } as const
  const readings = { printed: { as: 'visitor', result: 'job', field: 'output' } }
  const checks = [{ id: 'one', reading: 'printed', says: '1 book' }]
  const refused = { refused: expect.stringContaining('This version can’t run a command yet.') }
  const inControl = { readings: { total: recording.readings.total }, checks: [recording.checks[1]], control: { number: 1, step: count } }
  for (const change of [{ steps: [count], readings, checks }, inControl]) {
    expect(await call(tool, 'expect', { recording: { ...recording, ...change } })).toMatchObject(refused)
  }
  expect(options.assessCase).not.toHaveBeenCalled()
  const attempt = accepted(await call(tool, 'begin', { build: 'after' }))
  expect(await call(tool, 'act', { steps: [count, open] })).toMatchObject(refused)
  expect(await call(tool, 'read', { readings })).toMatchObject(refused)
  accepted(await call(tool, 'act', { steps: [open] }))
  accepted(await call(tool, 'end', { attempt }))
  const { attempts: [visit] } = await options.finish()
  expect(visit!.steps).toMatchObject([{ step: count, result: { outcome: 'not sent' } }, { step: open, result: { outcome: 'done' } }])
})

test('a visit can correct a missing button and quote only the words that were shown to that person', async () => {
  await using options = await library()
  const { saved, assessVisit } = options
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', list))
  const attempt = accepted(await call(tool, 'begin', { build: 'after' }))
  expect(await call(tool, 'begin', { build: 'before' })).toHaveProperty('refused')
  expect(await call(tool, 'look', { as: 'Sol' })).toMatchObject({ refused: expect.stringContaining('Choose a person in this job') })
  expect(await call(tool, 'look', { as: 'Ira' })).toMatchObject({
    refused: expect.stringContaining('Add “Ira” and their sign-in path to recipe.people.'),
  })
  expect(await call(tool, 'look', { as: 'Paz', tab: 'missing' })).toMatchObject({ refused: expect.stringContaining('missing') })
  expect(await call(tool, 'act', { steps: [open, { ...open, as: 'Sol' }] })).toHaveProperty('refused')
  expect(await call(tool, 'act', { steps: [{ do: 'update' }] })).toHaveProperty('refused')
  expect(await call(tool, 'end', { attempt: 'another' })).toHaveProperty('refused')
  const file = { as: 'Paz', path: '/start', column: 'Title', file: '{unknown}', link: 'Download' }
  expect(await call(tool, 'read', { readings: { books: file } })).toMatchObject({ refused: expect.stringContaining('unknown') })
  expect(saved.attempts[0]?.steps).toHaveLength(0)
  expect(await call(tool, 'read', { readings: { count: recording.readings.total } })).toMatchObject({ refused: expect.stringContaining('count') })
  const absent = { as: 'Paz', do: 'click', role: 'button', name: 'Remove' }
  const stop = await call(tool, 'act', { steps: [open, absent, ...recording.steps] })
  expect(stop).toMatchObject({ refused: expect.stringContaining('Reserve') })
  expect(saved.attempts[0]?.steps).toHaveLength(2)
  const look = async (search?: string) => JSON.parse(accepted(await call(tool, 'look', { as: 'Paz', search }))).observation
  const page = (observation: string, words: string, as = 'Paz') => call(tool, 'promises', {
    entries: [{ ...promise, as, says: words, surface: 'page', sources: [{ from: 'page', build: 'after', observation, words }] }], exclusions: [],
  })
  const search = await look('availability')
  expect(await page(search, 'Catalogue')).toHaveProperty('refused')
  expect(await page(search, 'Check availability')).toHaveProperty('refused')
  const complete = await look()
  const phrase = 'Check availability before reserving.'
  expect(await page(complete, phrase, 'Ren')).toHaveProperty('refused')
  expect(JSON.parse(accepted(await page(complete, phrase)))).toEqual({ book: 'e2' })
  const scoped = (scope?: { heading: string }) => call(tool, 'expect', { recording: {
    version: 1, expectation: 'e2', ifBroken: 'Cannot reserve', steps: [open],
    readings: { button: { as: 'Paz', role: 'button', name: 'Reserve', field: 'clickable', in: scope } },
    checks: [{ id: 'button', reading: 'button', equals: 'true', kind: 'boolean' }],
  } })
  expect(await scoped()).toHaveProperty('refused')
  accepted(await scoped({ heading: 'Catalogue' }))
  accepted(await call(tool, 'act', { steps: [{ ...absent, name: 'Reserve' }] }))
  accepted(await call(tool, 'end', { attempt }))
  expect(assessVisit).toHaveBeenCalledWith(expect.objectContaining({ trace: saved.attempts[0] }))
  const loaded = await options.finish()
  expect(loaded.attempts[0]!.steps.map(s => s.result.outcome)).toEqual(['done', 'not sent', 'done'])
  expect(loaded.expectations[1]!.sources[0]).toMatchObject({ from: 'page', observation: complete, run: options.run.id })
})

test('an interrupted write leaves its complete trace and no second write, even on disposal', async () => {
  await using options = await library()
  const { assessVisit } = options
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', list))
  const first = accepted(await call(tool, 'begin', { build: 'after' }))
  const pay = { do: 'click', as: 'Paz', name: 'Pay', role: 'button' }
  expect(await call(tool, 'act', { steps: [open, pay, pay] })).toEqual({
    refused: expect.stringMatching(/"unknown".*Hand in a case that takes the same steps, the last one with "dialog": "accept", and checks/s),
  })
  expect(await call(tool, 'act', { steps: [pay] })).toHaveProperty('refused')
  accepted(await call(tool, 'end', { attempt: first }))
  const second = accepted(await call(tool, 'begin', { build: 'after' }))
  expect(second).not.toEqual(first)
  const write = { do: 'request', method: 'POST', as: 'Ren', path: '/reserve' }
  const cancel = new AbortController()
  const add = options.run.add
  vi.spyOn(options.run, 'add').mockImplementation(async fact => {
    await add(fact)
    if (fact.kind === 'step' && fact.attempt === second) cancel.abort()
  })
  await expect(call(tool, 'act', { steps: [write, write] }, cancel.signal)).rejects.toThrow()
  expect(await call(tool, 'act', { steps: [write] })).toHaveProperty('refused')
  await tool.close()
  expect(assessVisit).toHaveBeenCalledTimes(2)
  const loaded = await options.finish()
  expect(loaded.attempts[0]).toMatchObject({ eligible: false, reason: 'effect unknown', steps: [{}, { step: pay }] })
  expect(loaded.attempts[1]!.steps).toMatchObject([{ step: write, result: { outcome: 'done', status: 200 } }])
  expect(loaded.gaps.map(g => g.reason)).toEqual(['effect unknown', 'stopped'])
})

test.each([
  ['crash', { answer: 'broken', crash: true, crashTitle: '/count answered with status 503' }],
  ['wrong value that nobody confirmed', { answer: 'could not check', unconfirmed: true }],
] as const)('only an earlier %s can be retried while the repair has no fresh failure', async (_failure, previous) => {
  await using options = await library()
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', list))
  const { ids } = JSON.parse(accepted(await call(tool, 'expect', { recording })))
  const item = options.saved.cases[0]!
  item.previous = { run: '1', failing: 'a'.repeat(64), failed: 2, tried: 5, ...previous }
  const revised = { ...recording, checks: [{ ...recording.checks[1], replaces: ids.rows }] }
  expect(await call(tool, 'cannot', { ...gap, expectation: 'e1' })).toMatchObject({ refused: expect.stringContaining('failure') })
  item.failed = 1
  expect(await call(tool, 'expect', { recording: revised })).toMatchObject({ refused: expect.stringContaining('independent') })
  item.failed = 0
  item.next = [{ ask: 'second look' }]
  expect(await call(tool, 'expect', { recording: revised })).toMatchObject({ refused: expect.stringContaining('independent') })
  item.next = [{ ask: 'another recording' }]
  accepted(await call(tool, 'expect', { recording: revised }))
  expect(options.saved.recordings[1]!.checks[0]!.replaces).toBe(ids.rows)
})

test('a pending independent check cannot be erased by replacing it or declaring it unreachable', async () => {
  await using options = await library()
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', list))
  options.assessCase.mockImplementationOnce(async ({ recording }) => ({
    cases: [{
      expectation: 'e1', check: recording.checks[1]!.id, answer: 'could not check', reason: 'not settled',
      details: 'A reader must explain why the shorter case passed.', restsOn: [], next: [{ ask: 'second look' }],
    }],
  }))
  const { ids } = JSON.parse(accepted(await call(tool, 'expect', { recording })))
  const revised = { ...recording, checks: [{ ...recording.checks[1], replaces: ids.rows, equals: '0' }] }
  expect(await call(tool, 'expect', { recording: revised })).toMatchObject({ refused: expect.stringContaining('independent') })
  expect(await call(tool, 'cannot', { ...gap, expectation: 'e1', reason: 'no way to try it' })).toHaveProperty('refused')
  expect(options.saved.cases).toHaveLength(1)
  options.saved.validations = [{
    version: 1, build: 'after', expectation: 'e1', check: ids.rows, word: 'explained', old: false,
    because: 'The count is now private.', proof: { sources: speed.sources }, shown: [],
  }]
  // An earlier run can have confirmed this check, but what it shows now is something else.
  options.saved.cases[0]!.previous = { run: '1', answer: 'broken' }
  accepted(await call(tool, 'expect', { recording: revised }))
  delete options.saved.cases[0]!.previous
  expect(options.saved.recordings[1]!.checks[0]!.replaces).toBe(ids.rows)
  const controller = new AbortController()
  options.assessCase.mockImplementationOnce(async ({ signal }) => {
    controller.abort()
    signal.throwIfAborted()
    throw new Error('The caller could not stop the case.')
  })
  await expect(call(tool, 'expect', { recording }, controller.signal)).rejects.toThrow()
  const loaded = await options.finish()
  expect(loaded.cases).toMatchObject([{ next: [{ ask: 'second look' }] }, {}, { answer: 'could not check', reason: 'stopped' }])
  expect(loaded.recordings[0]!.checks[1]!.id).not.toBe(loaded.recordings[2]!.checks[1]!.id)
})

async function challenge(options: Awaited<ReturnType<typeof library>>, candidate = recording, subject = promise, actual = '0') {
  const { saved, detail } = options
  const { ifBroken, madeWith, ...test } = candidate
  const steps = [open, ...test.steps]
  const expectation = { ...subject, id: 'e1' }
  saved.expectations.push({ ...expectation, basis: subject.sources.length ? 'existing' : 'idea', writtenBy: 'session' })
  saved.recordings.push({ ...candidate, steps })
  const { trace, readings } = await play({ ...options, recording: saved.recordings[0]!, purpose: 'first', build: 'after' })
  expect(readings.find(r => r.check === 'rows')).toMatchObject({ state: 'read', value: actual })
  saved.attempts.push(trace)
  saved.readings.push(...readings)
  return {
    ...detail, mode: 'challenge' as const, expectation, recording: { ...test, steps }, check: 'rows',
    attempts: [{
      id: trace.id, build: 'after' as const, purpose: 'first' as const, expectation: 'e1',
      steps: trace.steps.map(({ number, result: { kept, scan, ...result } }) => ({ number, step: steps[number - 1]!, result })),
      readings: readings.map(({ kept, scan, expectation, check, attempt, build, ...reading }) => reading),
    }],
  }
}

// A session gets the recording with its private inputs masked.
function maskedJob(options: Awaited<ReturnType<typeof library>>) {
  const { expectations: [expectation], recordings: [recording] } = options.saved
  return sessionJobs(options).challenge({
    expectation: expectation!, recording: recording!,
    item: { expectation: 'e1', check: 'rows', answer: 'could not check', reason: 'not settled', details: 'Look again.', restsOn: [] },
  }, 120)
}

test('a second reader can repeat a private request only in the recorded sequence', async () => {
  await using options = await library()
  const send = { as: 'Ren', do: 'request', method: 'POST', path: '/reserve', result: 'sent', body: { password: 'mock-access' } } as const
  const fill = { as: 'Paz', do: 'type', role: 'textbox', name: 'Code', text: 'mock-badge' } as const
  await challenge(options, { ...recording, steps: [send, { ...open, path: '/badge' }, fill, recording.steps[1]!] })
  const { saved } = options
  // The original field was private, even though the new build displays its contents.
  const before = await play({ ...options, recording: saved.recordings[0]!, purpose: 'before', build: 'before' })
  saved.attempts.push(before.trace)
  saved.readings.push(...before.readings)
  const job = await maskedJob(options)
  expect(JSON.stringify(job)).not.toContain('mock-')
  await using reader = handleTool({ ...options, job })
  const first = accepted(await call(reader, 'begin', { build: 'after' }))
  accepted(await call(reader, 'act', { steps: [{ ...open, path: '/other' }, job.recording.steps[1]] }))
  expect(saved.attempts.at(-1)?.steps[1]?.step).toMatchObject({ body: { password: '[private]' } })
  accepted(await call(reader, 'end', { attempt: first }))
  const claim = async () => {
    const { sent, total } = JSON.parse(accepted(await call(reader, 'read', { readings: job.recording.readings })))
    return call(reader, 'validate', {
      word: 'real', old: false, because: 'The count stayed zero.', proof: { readings: [sent.id, total.id] },
    })
  }
  const incomplete = accepted(await call(reader, 'begin', { build: 'after' }))
  accepted(await call(reader, 'act', { steps: job.recording.steps.filter(s => s.do !== 'type') }))
  const refused = JSON.stringify(await claim())
  expect(refused).toMatch(/has no step 4, .*\[private\]/)
  expect(refused).not.toContain('mock-')
  accepted(await call(reader, 'end', { attempt: incomplete }))
  const moved = accepted(await call(reader, 'begin', { build: 'after' }))
  accepted(await call(reader, 'act', { steps: job.recording.steps.slice(0, 3) }))
  const wait = { do: 'wait', as: 'Paz', reading: { ...notice, path: '/pickup' }, is: 'Open', fail: 'Closed' }
  expect(await call(reader, 'act', { steps: [wait] })).toHaveProperty('refused')
  accepted(await call(reader, 'act', { steps: job.recording.steps.slice(3) }))
  expect(saved.attempts.at(-1)!.steps[3]!.result).toMatchObject({ outcome: 'not sent', changed: true, after: { path: '/pickup' } })
  expect(saved.attempts.at(-1)!.steps[4]!.step).toMatchObject({ text: '[private]' })
  expect(await claim()).toHaveProperty('refused')
  accepted(await call(reader, 'end', { attempt: moved }))
  accepted(await call(reader, 'begin', { build: 'after' }))
  accepted(await call(reader, 'act', { steps: [{ ...open, path: '/other' }, open] }))
  accepted(await call(reader, 'act', { steps: job.recording.steps.slice(1) }))
  const visit = saved.attempts.at(-1)!
  expect(visit.steps[2]?.step).toEqual(send)
  expect(visit.steps[4]?.step).toEqual(fill)
  const page = accepted(await call(reader, 'look', { as: 'Paz' }))
  const field = accepted(await call(reader, 'read', { readings: { code: { as: 'Paz', role: 'textbox', name: 'Code' } } }))
  for (const reply of [page, field]) {
    expect(reply).not.toContain(fill.text)
    expect(reply).toContain('[private]')
  }
  accepted(await claim())
  expect(JSON.stringify(await sessionJobs(options).coverage([visit], 100))).not.toContain('mock-')
  expect(JSON.stringify(await options.finish())).not.toContain('mock-')
  expect(await readFile(join(options.run.folder, 'events.jsonl'), 'utf8')).not.toContain('mock-')
})

test('a second reader can see what will be lost before repeating a private input on the same page', async () => {
  await using options = await library()
  await challenge(options, {
    ...recording, steps: [
      { ...open, path: '/account' }, { as: 'Paz', do: 'type', role: 'textbox', name: 'Password', text: 'mock-change' }, { ...reserve, name: 'Save' },
    ],
    readings: { mail: { ...notice, path: '/account' } }, checks: [{ id: 'rows', reading: 'mail', equals: 'paz@example.test' }],
  }, { ...promise, surface: 'page', sources: [], loss: true }, '"None"')
  const job = await maskedJob(options)
  const { steps, readings } = job.recording
  await using reader = handleTool({ ...options, job })
  accepted(await call(reader, 'begin', { build: 'after' }))
  accepted(await call(reader, 'act', { steps: steps.slice(0, 1) }))
  const early = JSON.parse(accepted(await call(reader, 'read', { readings })))
  accepted(await call(reader, 'act', { steps: steps.slice(1) }))
  const late = JSON.parse(accepted(await call(reader, 'read', { readings })))
  accepted(await call(reader, 'validate', {
    word: 'real', old: false, because: 'Saving the password lost the address.', proof: { readings: [early.mail.id, late.mail.id] },
  }))
})

test('an ordinary field that is called like a secret stays out of looks, but a check can read it', async () => {
  await using options = await library()
  const field = { as: 'Paz', role: 'textbox', name: 'PIN code' } as const
  const steps = [{ ...open, path: '/address' }, { ...field, do: 'type', text: '24680' }]
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', list))
  accepted(await call(tool, 'begin', { build: 'after' }))
  accepted(await call(tool, 'act', { steps }))
  const look = accepted(await call(tool, 'look', { as: 'Paz' }))
  expect(look).toContain('[private]')
  expect(look).not.toContain('24680')
  const { readings } = await play({ ...options, purpose: 'first', build: 'after', recording: Recording.parse({
    ...recording, steps, readings: { area: field }, checks: [{ id: 'area', reading: 'area', equals: '24680' }],
  }) })
  expect(readings).toMatchObject([{ state: 'read', value: '"24680"' }])
})

test('the second reader repeats a saved setup reading before the reservation changes it', async () => {
  await using options = await library()
  const job = await challenge(options, {
    ...recording, steps: [reserve, recording.steps[1]!], readings: { ...recording.readings, sent: notice },
    checks: [{ id: 'setup', reading: 'sent', given: true, equals: 'Available' }, recording.checks[1]!],
    readAfter: { sent: 1 },
  })
  await using reader = handleTool({ ...options, job })
  accepted(await call(reader, 'begin', { build: 'after' }))
  accepted(await call(reader, 'act', { steps: [open] }))
  const { initial } = JSON.parse(accepted(await call(reader, 'read', { readings: { initial: notice } })))
  accepted(await call(reader, 'act', { steps: job.recording.steps.slice(1) }))
  const { sent, total } = JSON.parse(accepted(await call(reader, 'read', { readings: job.recording.readings })))
  const claim = (id: string) => call(reader, 'validate', {
    word: 'real', old: false, because: 'The available book was reserved but the total stayed zero.', proof: { readings: [total.id, id] },
  })
  expect(await claim(sent.id)).toHaveProperty('refused')
  accepted(await claim(initial.id))
  expect((await options.finish()).recordings[0]?.readAfter).toEqual({ sent: 1 })
})

test('the second reader has to read an extension before the first step if the case did', async () => {
  await using options = await library(message, { DESK: '{desk.host}' })
  const job = await challenge(options, {
    ...recording, readings: { sent: { as: 'Ren', read: 'desk total' }, total: recording.readings.total! },
    checks: [{ id: 'setup', reading: 'sent', given: true, equals: '0' }, recording.checks[1]!], readAfter: { sent: 0 },
  })
  await using reader = handleTool({ ...options, job })
  accepted(await call(reader, 'begin', { build: 'after' }))
  const read = async () => JSON.parse(accepted(await call(reader, 'read', { readings: { sent: job.recording.readings.sent } }))).sent
  const early = await read()
  accepted(await call(reader, 'act', { steps: job.recording.steps }))
  const late = await read()
  expect([early.value, late.value]).toEqual(['0', '0'])
  const { total } = JSON.parse(accepted(await call(reader, 'read', { readings: { total: job.recording.readings.total } })))
  const claim = (id: string) => call(reader, 'validate', {
    word: 'real', old: false, because: 'One book was reserved and none was counted.', proof: { readings: [id, total.id] },
  })
  expect(await claim(late.id)).toMatchObject({ refused: expect.stringContaining('Read “sent”') })
  accepted(await claim(early.id))
  await options.finish()
})

test.each([true, undefined] as const)('a status from before the reservations page cannot prove a failure there (given %s)', async given => {
  await using options = await library()
  const job = await challenge(options, {
    ...recording, steps: [],
    readings: { heading: { as: 'Paz', path: '/mine', role: 'heading' }, state: notice },
    checks: [{ id: 'page', reading: 'heading', given, equals: 'Catalogue' }, { id: 'rows', reading: 'state', equals: 'Reserved' }],
  }, { ...promise, surface: 'page' }, '"Available"')
  await using reader = handleTool({ ...options, job })
  const ids: string[] = []
  const { heading, state } = job.recording.readings
  for (const build of ['after', 'before']) {
    const attempt = accepted(await call(reader, 'begin', { build }))
    accepted(await call(reader, 'act', { steps: [open] }))
    const readings = build === 'before' ? { state, heading } : { heading, state }
    const result = JSON.parse(accepted(await call(reader, 'read', { readings })))
    expect(result.state.place).toBe(build === 'before' ? '/start' : '/mine')
    expect(result.state.value).toBe('Available')
    ids.push(result.state.id)
    if (given) ids.push(result.heading.id)
    accepted(await call(reader, 'end', { attempt }))
  }
  const claim = (old: boolean) => call(reader, 'validate', {
    word: 'real', old, because: 'The reservation is missing.', proof: { readings: old ? ids : ids.slice(0, ids.length / 2) },
  })
  expect(await claim(true)).toHaveProperty('refused', expect.stringContaining('after “heading” has opened its page in that tab'))
  accepted(await claim(false))
})

test('a page read at the end cannot also run before counting the reservations', async () => {
  await using options = await library()
  const reset = { ...notice, path: '/reset' }
  const job = await challenge(options, {
    ...recording, readings: { ...recording.readings, sent: reset },
    checks: [{ id: 'setup', reading: 'sent', given: true, equals: 'Available' }, recording.checks[1]!],
  })
  await using reader = handleTool({ ...options, job })
  const proof: string[] = []
  for (const build of ['after', 'before']) {
    const attempt = accepted(await call(reader, 'begin', { build }))
    accepted(await call(reader, 'act', { steps: job.recording.steps.slice(0, -1) }))
    if (build === 'before') accepted(await call(reader, 'read', { readings: { reset } }))
    accepted(await call(reader, 'act', { steps: job.recording.steps.slice(-1) }))
    const { sent, total } = JSON.parse(accepted(await call(reader, 'read', { readings: job.recording.readings })))
    expect(total.value).toBe(0)
    proof.push(sent.id, total.id)
    accepted(await call(reader, 'end', { attempt }))
  }
  expect(await call(reader, 'validate', {
    word: 'real', old: true, because: 'Both counts show zero.', proof: { readings: proof },
  })).toMatchObject({ refused: expect.stringContaining('set old to false') })
})

test('the second reader can read the page of another person after the own one', async () => {
  await using options = await library()
  const theirs = { as: 'Ren', path: '/mine', role: 'heading' }
  const job = await challenge(options, {
    ...recording, steps: [reserve], readings: { theirs, state: notice },
    checks: [{ id: 'page', reading: 'theirs', given: true, equals: 'Catalogue' }, { id: 'rows', reading: 'state', equals: 'Available' }],
  }, { ...promise, surface: 'page' }, '"Reserved"')
  await using reader = handleTool({ ...options, job })
  accepted(await call(reader, 'begin', { build: 'after' }))
  accepted(await call(reader, 'act', { steps: job.recording.steps }))
  const { state } = JSON.parse(accepted(await call(reader, 'read', { readings: { state: notice } })))
  const { page } = JSON.parse(accepted(await call(reader, 'read', { readings: { page: theirs } })))
  accepted(await call(reader, 'validate', {
    word: 'real', old: false, because: 'The book is reserved already.', proof: { readings: [state.id, page.id] },
  }))
})

test('an early effect needs the complete sequence but no unrelated later reading as proof', async () => {
  await using options = await library()
  const job = await challenge(options, {
    ...recording, steps: [reserve, { ...open, path: '/mine' }], readings: { state: notice, later: notice },
    checks: [{ id: 'rows', reading: 'state', equals: 'Pending' }, { id: 'later', reading: 'later', equals: 'Available' }],
    readAfter: { state: 2 },
  }, { ...promise, surface: 'page' }, '"Reserved"')
  await using reader = handleTool({ ...options, job })
  accepted(await call(reader, 'begin', { build: 'after' }))
  accepted(await call(reader, 'act', { steps: [open, reserve] }))
  const { state } = JSON.parse(accepted(await call(reader, 'read', { readings: { state: notice } })))
  const claim = () => call(reader, 'validate', {
    word: 'real', old: false, because: 'The reservation was confirmed immediately.', proof: { readings: [state.id] },
  })
  expect(await claim()).toHaveProperty('refused')
  accepted(await call(reader, 'act', { steps: job.recording.steps.slice(2) }))
  accepted(await claim())
})

test('the second reader can name a reply and look around, but do nothing more before the effect', async () => {
  await using options = await library()
  const [send, count] = recording.steps as [Request, Request]
  const { result, deciding, ...unnamed } = send
  const { total: selector } = recording.readings
  const job = await challenge(options, {
    ...recording, steps: [unnamed, reserve, count], readings: { total: selector! }, checks: [recording.checks[1]!],
  })
  await using reader = handleTool({ ...options, job })
  const shelf: Request = { as: 'Paz', do: 'request', method: 'GET', path: '/shelf', result: 'shelf' }
  const further: string[] = []
  async function claim(early: Step) {
    const attempt = accepted(await call(reader, 'begin', { build: 'after' }))
    accepted(await call(reader, 'act', { steps: [open, send, early, reserve, count, shelf] }))
    const { total, books } = JSON.parse(accepted(await call(reader, 'read', {
      readings: { total: selector, books: { as: 'Paz', result: 'shelf', field: 'body' } },
    })))
    accepted(await call(reader, 'end', { attempt }))
    further.push(total.id, books.id)
    return call(reader, 'validate', { word: 'real', old: false, because: 'The count stayed zero.', proof: { readings: further } })
  }
  const refused = { refused: expect.stringMatching(/without extra actions.* Step 3 is .*"Reserve".* went on with/) }
  expect(await claim({ ...unnamed, path: '/cancel' })).toMatchObject(refused)
  expect(await claim({ ...open, path: '/mine' })).toMatchObject(refused)
  accepted(await claim({ ...open, as: 'Ren', path: '/mine' }))
})

test('a confirmation after the count cannot establish that the reservation was already missing on the old build', async () => {
  await using options = await library()
  const job = await challenge(options, {
    ...recording, steps: [reserve, recording.steps[1]!], readings: { ...recording.readings, sent: notice },
  })
  await using tool = handleTool({ ...options, job })
  const proof: string[] = []
  for (const build of ['after', 'before']) {
    const attempt = accepted(await call(tool, 'begin', { build }))
    accepted(await call(tool, 'act', { steps: job.recording.steps }))
    const { total, sent } = JSON.parse(accepted(await call(tool, 'read', { readings: job.recording.readings })))
    expect(total.value).toBe(0)
    expect(sent.value).toBe(build === 'after' ? 'Reserved' : 'Pending')
    if (build === 'before') {
      accepted(await call(tool, 'act', { steps: [{ ...reserve, name: 'Confirm' }] }))
      const { confirmed } = JSON.parse(accepted(await call(tool, 'read', { readings: { confirmed: notice } })))
      expect(confirmed.value).toBe('Reserved')
      proof.push(total.id, confirmed.id)
    } else proof.push(total.id, sent.id)
    accepted(await call(tool, 'end', { attempt }))
  }
  expect(await call(tool, 'validate', {
    word: 'real', old: true, because: 'Both counts are zero after reserving.', proof: { readings: proof },
  })).toHaveProperty('refused')
})

test('the independent reader must perform the operation and cite its own setup and failure on equivalent builds', async () => {
  await using options = await library()
  const job = await challenge(options)
  const { steps, readings } = job.recording
  await using tool = handleTool({ ...options, job })
  const claim = (readings: string[], old = false) => call(tool, 'validate', {
    word: 'real', because: 'The new reservation is missing.', old, proof: { readings },
  })
  expect(await call(tool, 'promises', list)).toHaveProperty('refused')
  expect(await claim(job.attempts[0]!.readings.map(r => r.id))).toHaveProperty('refused')
  const visit = async (build: 'before' | 'after', actions = steps) => {
    const attempt = accepted(await call(tool, 'begin', { build }))
    accepted(await call(tool, 'act', { steps: actions }))
    const values = JSON.parse(accepted(await call(tool, 'read', { readings })))
    accepted(await call(tool, 'end', { attempt }))
    return { id: values.total.id, setup: values.sent.id, value: values.total.value }
  }
  const wrong = await visit('after', [{ ...open, path: '/other' }, ...recording.steps])
  expect(await claim([wrong.setup, wrong.id])).toHaveProperty('refused')
  const after = await visit('after')
  expect(after.value).toBe(0)
  expect(await call(tool, 'validate', { word: 'open', old: false, question: 'Is this intended?',
    because: 'The count is missing.', proof: { readings: [after.setup, after.id] } })).toHaveProperty('refused')
  expect(await claim([after.id])).toHaveProperty('refused')
  expect(await claim([wrong.setup, after.id])).toHaveProperty('refused')
  expect(await claim([after.setup, after.id], true)).toHaveProperty('refused')
  const old = await visit('before', [{ as: 'Ren', do: 'request', method: 'POST', path: '/cancel' }, ...steps])
  expect(old.value).toBe(0)
  expect(await claim([after.setup, after.id, old.setup, old.id], true)).toHaveProperty('refused')
  const before = accepted(await call(tool, 'begin', { build: 'before' }))
  accepted(await call(tool, 'act', { steps: steps.slice(0, -1) }))
  const { reset } = JSON.parse(accepted(await call(tool, 'read', { readings: { reset: { as: 'Paz', path: '/reset', lines: true } } })))
  accepted(await call(tool, 'act', { steps: [steps.at(-1)] }))
  const { sent, total } = JSON.parse(accepted(await call(tool, 'read', { readings })))
  expect(total.value).toBe(0)
  accepted(await call(tool, 'end', { attempt: before }))
  expect(await claim([after.setup, after.id, reset.id, sent.id, total.id], true)).toHaveProperty('refused')
  expect(await call(tool, 'validate', { word: 'explained', old: false, because: 'An announcement.',
    proof: { sources: [{ from: 'message', words: 'Cancel a reservation.' }] } })).toHaveProperty('refused')
  expect(accepted(await claim([after.setup, after.id]))).toBe('Saved')
  expect(await claim([after.setup, after.id])).toHaveProperty('refused')
  const loaded = await options.finish()
  expect(loaded.validations).toMatchObject([{
    word: 'real', old: false, check: 'rows', expectation: 'e1', proof: { readings: [after.setup, after.id] },
    shown: expect.arrayContaining([after.setup, after.id, ...job.attempts[0]!.readings.map(r => r.id)]),
  }])
}, 120_000)

test('the second reader confirms a wrong value though the right one is new in every attempt', async () => {
  await using options = await library()
  const { sent } = recording.readings
  const [order] = recording.steps as [Request]
  const job = await challenge(options, {
    ...recording,
    steps: [
      { ...order, result: undefined, deciding: undefined }, { do: 'open', as: 'Paz', path: '/slips' }, order,
      { do: 'click', as: 'Paz', role: 'link', name: 'Slips', makes: { name: 'slip', key: 'Number', where: {} } },
      { do: 'request', as: 'Paz', method: 'GET', path: '/latest', result: 'latest' },
    ],
    readings: { sent: sent!, total: { as: 'Paz', result: 'latest', field: 'body' } },
    checks: [recording.checks[0]!, { id: 'rows', reading: 'total', equals: '{slip}' }],
  }, promise, expect.any(String))
  const { steps, readings } = job.recording
  await using tool = handleTool({ ...options, job })
  async function visit(build: 'before' | 'after') {
    const attempt = accepted(await call(tool, 'begin', { build }))
    accepted(await call(tool, 'act', { steps }))
    const values = JSON.parse(accepted(await call(tool, 'read', { readings })))
    accepted(await call(tool, 'end', { attempt }))
    return [values.sent.id, values.total.id]
  }
  const claim = (readings: string[], old = false) => call(tool, 'validate', {
    word: 'real', old, because: 'It is still the number of the first slip.', proof: { readings },
  })
  const [before, after] = [await visit('before'), await visit('after')]
  expect(await claim([...before, ...after], true)).toHaveProperty('refused', expect.stringContaining('same failure on the old build'))
  accepted(await claim(after))
  expect((await options.finish()).validations).toMatchObject([{ word: 'real', old: false, check: 'rows' }])
}, 120_000)

test('the second reader confirms a failure that shows another number in every attempt', async () => {
  await using options = await library()
  const [order] = recording.steps as [Request]
  await challenge(options, {
    ...recording, steps: [order, { ...order, as: 'Paz', deciding: undefined, method: 'GET', path: '/latest', result: 'latest' }],
    readings: { ...recording.readings, total: { as: 'Paz', result: 'latest', field: 'body' } },
    checks: [recording.checks[0]!, { id: 'rows', reading: 'total', equals: 'None' }],
  }, promise, expect.any(String))
  async function claim(early: Step[], builds = ['after']) {
    const job = await maskedJob(options)
    await using reader = handleTool({ ...options, job })
    const readings: string[] = []
    for (const build of builds) {
      const attempt = accepted(await call(reader, 'begin', { build }))
      accepted(await call(reader, 'act', { steps: [...early, ...job.recording.steps] }))
      const { sent, total } = JSON.parse(accepted(await call(reader, 'read', { readings: job.recording.readings })))
      accepted(await call(reader, 'end', { attempt }))
      readings.push(sent.id, total.id)
    }
    return call(reader, 'validate', {
      word: 'real', old: builds.length > 1, because: 'The slip is still there.', proof: { readings },
    })
  }
  const both = ['after', 'before']
  // A single replay can't tell that this number is always another one.
  expect(await claim([], both)).toHaveProperty('refused', expect.stringContaining('differs from the failure under review'))
  expect(await claim([{ ...open, as: 'Ren', path: '/mine' }])).toHaveProperty('refused', expect.stringContaining('without extra actions'))
  accepted(await claim([]))
  options.saved.validations = []
  const again = await play({ ...options, recording: options.saved.recordings[0]!, purpose: 'again', build: 'after' })
  options.saved.attempts.push(again.trace)
  options.saved.readings.push(...again.readings)
  accepted(await claim([], both))
  expect((await options.finish()).validations).toMatchObject([{ word: 'real', old: true, check: 'rows' }])
}, 120_000)

test('the final reader needs the diff, the actual effect and verified sources for missed cases', async () => {
  await using options = await library()
  const original = await challenge(options)
  const job: Job = { ...options.detail, mode: 'coverage', attempts: original.attempts.map(({ purpose, ...attempt }) => attempt) }
  await using tool = handleTool({ ...options, job })
  const [given, effect] = job.attempts[0]!.readings
  const covered = (id: string) => ({ diffRead: true, irrelevant: false, gaps: [], covered: [{ expectation: 'e1', restsOn: [id] }] })
  const submit = (id: string) => call(tool, 'review', covered(id))
  expect(await call(tool, 'begin', { build: 'after' })).toHaveProperty('refused')
  expect(await submit(effect!.id)).toHaveProperty('refused')
  accepted(await call(tool, 'diff', { file: 'app.mjs' }))
  expect(await submit(effect!.id)).toHaveProperty('refused')
  expect(accepted(await call(tool, 'diff', {}))).toMatch(/^Skills or extensions for testing differ in \.agents\/skills\..*\/count/s)
  expect(await submit('made-up')).toHaveProperty('refused')
  expect(await submit(given!.id)).toHaveProperty('refused')
  expect(await call(tool, 'review', { diffRead: true, irrelevant: false, gaps: [], covered: [] })).toHaveProperty('refused')
  const cite = (source: unknown) => call(tool, 'review', {
    diffRead: true, irrelevant: false, gaps: [source], because: 'The speed of the reservation was never measured.',
  })
  expect(await cite({ from: 'after', file: 'app.mjs', line: 3, through: 3, words: 'let visited = false' })).toHaveProperty('refused')
  expect(await cite({ from: 'message', words: 'Reserving a book' })).toHaveProperty('refused')
  accepted(await cite(speed.sources[0]))
  expect(await submit(effect!.id)).toHaveProperty('refused')
  options.saved.coverage = tool.submitted.coverage
  const loaded = await options.finish()
  expect(loaded.coverage?.gaps).toEqual([{ ...speed.sources[0], run: options.run.id }])
})

test('the final reader accounts for every case if nobody can try what it misses', async () => {
  await using options = await library()
  const attempts = (await challenge(options)).attempts.map(({ purpose, ...attempt }) => attempt)
  const [, effect] = attempts[0]!.readings
  await using author = handleTool(options)
  accepted(await call(author, 'promises', { entries: [promise, speed], exclusions: [] }))
  accepted(await call(author, 'cannot', gap))
  await using tool = handleTool({ ...options, job: { ...options.detail, mode: 'coverage', attempts } })
  accepted(await call(tool, 'diff', {}))
  const review = { diffRead: true, irrelevant: false, gaps: speed.sources, because: 'The speed was never measured.' }
  expect(await call(tool, 'review', review)).toHaveProperty('refused', expect.stringContaining('Missing: e1'))
  accepted(await call(tool, 'review', { ...review, covered: [{ expectation: 'e1', restsOn: [effect!.id] }] }))
  expect(options.saved.gaps).toMatchObject([{ expectation: 'e2', reason: 'cannot measure' }])
})

test('both builds may show the same failure after the same actions, with a result read as soon as it arrives', async () => {
  await using options = await library()
  const job = await challenge(options, {
    ...recording, steps: [{ do: 'request', as: 'Ren', method: 'POST', path: '/cancel' }, ...recording.steps],
  })
  const { readings, steps } = job.recording
  await using tool = handleTool({ ...options, job })
  const proof: string[] = []
  for (const build of ['before', 'after']) {
    const attempt = accepted(await call(tool, 'begin', { build }))
    accepted(await call(tool, 'act', { steps: steps.slice(0, -1) }))
    const { sent } = JSON.parse(accepted(await call(tool, 'read', { readings: { sent: readings.sent } })))
    accepted(await call(tool, 'act', { steps: [steps.at(-1)] }))
    const { total } = JSON.parse(accepted(await call(tool, 'read', { readings: { total: readings.total } })))
    expect(total.value).toBe(0)
    accepted(await call(tool, 'end', { attempt }))
    proof.push(total.id, sent.id)
  }
  const claim = () => call(tool, 'validate', {
    word: 'real', old: true, because: 'Both counts are zero after the reservation.', proof: { readings: proof },
  })
  // A run which counted two copies has a different failure, even if both independent counts are wrong.
  const trial = options.saved.readings[1]!
  const shown = job.attempts[0]!.readings[1]!
  if (trial.state !== 'read' || shown.state !== 'read') throw new Error('Missing comparison')
  trial.value = shown.value = '2'
  expect(await claim()).toHaveProperty('refused')
  trial.value = shown.value = '0'
  accepted(await claim())
  expect((await options.finish()).validations).toMatchObject([{ word: 'real', old: true, proof: { readings: proof } }])
})

describe('an old loss that starts with something only the new build has', () => {
  const desk = { as: 'Ren', do: 'open', path: '/desk' } as const
  const pin = { as: 'Ren', do: 'click', role: 'button', name: 'Pin' } as const
  const oldPin = { as: 'Ren', do: 'request', method: 'POST', path: '/note' } as const
  const tidy = { as: 'Paz', do: 'request', method: 'POST', path: '/tidy' } as const
  const note = { as: 'Ren', path: '/pins', role: 'status' } as const

  // The old build plays the recording as far as it can.
  async function lost(options: Awaited<ReturnType<typeof library>>, steps: Step[]) {
    const job: Extract<Job, { mode: 'challenge' }> = await challenge(options, {
      ...recording, steps, readings: { note }, checks: [{ id: 'rows', reading: 'note', equals: 'Keep for Sol' }],
    }, { ...promise, surface: 'page' }, '"None"')
    const { trace } = await play({ ...options, recording: options.saved.recordings[0]!, purpose: 'before', build: 'before' })
    options.saved.attempts.push(trace)
    job.attempts.push({
      id: trace.id, build: 'before', purpose: 'before', readings: [],
      steps: trace.steps.map(({ number, result: { kept, scan, ...result } }) => ({ number, step: job.recording.steps[number - 1]!, result })),
    })
    return job
  }

  // Each part of the steps on the old build ends with a reading.
  async function claim(options: Awaited<ReturnType<typeof library>>, job: Awaited<ReturnType<typeof lost>>, parts: Step[][]) {
    await using reader = handleTool({ ...options, job })
    const proof: string[] = []
    for (const [build, visit] of [['after', [job.recording.steps]], ['before', parts]] as const) {
      const attempt = accepted(await call(reader, 'begin', { build }))
      for (const steps of visit) {
        accepted(await call(reader, 'act', { steps }))
        proof.push(JSON.parse(accepted(await call(reader, 'read', { readings: { note } }))).note.id)
      }
      accepted(await call(reader, 'end', { attempt }))
    }
    return call(reader, 'validate', { word: 'real', old: true, because: 'Tidying up always lost the note.', proof: { readings: proof } })
  }

  test.each([
    ['somebody else', { as: 'Ren' }], ['the same person in another tab', { as: 'Paz', tab: 'desk' }],
  ])('counts as old after the same action, if %s could prepare it there in another way', async (_, tab) => {
    await using options = await library()
    const job = await lost(options, [{ ...desk, ...tab }, { ...pin, ...tab }, { ...tidy, deciding: true }])
    accepted(await claim(options, job, [[open, { ...desk, ...tab }, { ...oldPin, ...tab }], [tidy]]))
    expect((await options.finish()).validations).toMatchObject([{ word: 'real', old: true }])
  })

  test.each([
    ['nobody read the note before the action', [[open, oldPin, tidy]]],
    ['somebody else acted after the reading', [[open, oldPin], [{ ...tidy, as: 'Ren' }, tidy]]],
    ['the same tab did something else too', [[open, oldPin], [{ ...oldPin, as: 'Paz' }, tidy]]],
    ['the action was another one', [[open, oldPin], [{ ...tidy, as: 'Ren' }]]],
  ])('stays new if %s', async (_, parts) => {
    await using options = await library()
    const job = await lost(options, [desk, pin, { ...tidy, deciding: true }])
    expect(await claim(options, job, parts as Step[][])).toMatchObject({ refused: expect.stringContaining('Read “note” right before and after the last step of Paz') })
  })

  test('stays new if the old build lacks what comes before the action in the same tab', async () => {
    await using options = await library()
    const job = await lost(options, [{ ...desk, as: 'Paz' }, { ...pin, as: 'Paz' }, { ...tidy, deciding: true }])
    expect(await claim(options, job, [[open, { ...oldPin, as: 'Paz' }], [tidy]])).toMatchObject({ refused: expect.stringContaining('set old to false') })
  })
})

test('a missing tab reports the preceding write and readings so the session can resume without repeating them', async () => {
  await using options = await library()
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', list))
  const attempt = accepted(await call(tool, 'begin', { build: 'after' }))
  const stopped = await call(tool, 'act', { steps: [recording.steps[0], { ...reserve, tab: 'details' }, recording.steps[0]] })
  expect.soft(stopped).toMatchObject({ refused: expect.stringContaining('"outcome":"done"') })
  const partial = await call(tool, 'read', { readings: { sent: recording.readings.sent, next: { ...notice, tab: 'details' } } })
  expect.soft(partial).toMatchObject({ refused: expect.stringContaining('Reserved') })
  accepted(await call(tool, 'end', { attempt }))
  const loaded = await options.finish()
  expect(loaded.attempts[0]!.steps).toHaveLength(1)
  expect(loaded.readings).toHaveLength(1)
})

test('a disconnected visit keeps the write, the named result and the untried remainder', async () => {
  await using options = await library()
  const tool = handleTool(options)
  accepted(await call(tool, 'promises', list))
  accepted(await call(tool, 'begin', { build: 'after' }))
  const wait = { do: 'wait', as: 'Ren', reading: recording.readings.sent, is: 'Reserved' }
  accepted(await call(tool, 'act', { steps: [recording.steps[0], wait] }))
  const reading = await call(tool, 'read', { readings: { sent: recording.readings.sent, total: recording.readings.total } })
  expect(reading).toMatchObject({ refused: expect.stringContaining('Reserved') })
  await tool[Symbol.asyncDispose]()
  expect(await call(tool, 'act', { steps: [recording.steps[0]] })).toHaveProperty('refused')
  expect(options.assessVisit).toHaveBeenCalledOnce()
  const loaded = await options.finish()
  expect(loaded.attempts[0]).toMatchObject({ reason: 'not settled', eligible: false, steps: [{}, {}] })
  expect(loaded.gaps).toMatchObject([{ reason: 'not settled' }])
})

test('a session that finishes can leave its last visit open', async () => {
  await using options = await library()
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', list))
  accepted(await call(tool, 'begin', { build: 'after' }))
  accepted(await call(tool, 'act', { steps: [recording.steps[0]] }))
  await tool.close()
  expect(options.assessVisit).toHaveBeenCalledOnce()
  const loaded = await options.finish()
  expect(loaded.attempts).toMatchObject([{ eligible: false, steps: [{}] }])
  expect(loaded.attempts[0]).not.toHaveProperty('reason')
  expect(loaded.gaps).toEqual([])
})

test('an old response and a setup reading after the update cannot stand in for the new result', async () => {
  await using options = await library()
  const job = await challenge(options, {
    ...recording, steps: [recording.steps[1]!, { do: 'update' }, recording.steps[0]!],
  })
  await using reader = handleTool({ ...options, job })
  accepted(await call(reader, 'begin', { build: 'after' }))
  accepted(await call(reader, 'act', { steps: job.recording.steps }))
  expect(await call(reader, 'act', { steps: [{ do: 'update' }] })).toHaveProperty('refused')
  const { sent, total } = JSON.parse(accepted(await call(reader, 'read', { readings: job.recording.readings })))
  expect(total.step).toBe(2)
  expect(sent.step).toBe(4)
  expect(await call(reader, 'validate', {
    word: 'real', old: false, because: 'The count is zero.', proof: { readings: [sent.id, total.id] },
  })).toMatchObject({ refused: expect.stringContaining('after the update') })
  accepted(await call(reader, 'validate', { word: 'unsure', old: false, because: 'No new count was read.' }))
  const attempts = job.attempts.map(({ purpose, ...attempt }) => attempt)
  await using last = handleTool({ ...options, job: { ...options.detail, mode: 'coverage', attempts } })
  accepted(await call(last, 'diff', {}))
  const restsOn = attempts[0]!.readings.map(r => r.id)
  expect(await call(last, 'review', {
    diffRead: true, irrelevant: false, gaps: [], covered: [{ expectation: 'e1', restsOn }],
  })).toHaveProperty('refused')
  expect((await options.finish()).validations).toMatchObject([{ word: 'unsure' }])
})

test('only a decision that somebody made can explain a failure, once the reader has tried it', async () => {
  await using options = await library()
  const title = 'Reservations are not counted'
  options.saved.decisions = [{ title, words: 'The count is for the staff.' }]
  const job = await challenge(options)
  await using reader = handleTool({ ...options, job })
  const explain = (decision: string) => call(reader, 'validate', {
    word: 'explained', old: false, because: 'Only the count is gone.', proof: { decision },
  })
  expect(await explain(title)).toMatchObject({ refused: expect.stringContaining('Try the action') })
  accepted(await call(reader, 'begin', { build: 'after' }))
  accepted(await call(reader, 'act', { steps: job.recording.steps }))
  expect(await explain('Reservations are hidden')).toMatchObject({ refused: expect.stringContaining('exact title') })
  const crash = '/reservations answered with status 503'
  options.saved.decisions.push({ title: crash, words: 'Maintenance is expected.' })
  options.saved.accepted = [{ expectation: 'e1', check: 'rows', title: crash, crash: 'sometimes' }]
  expect(await explain(crash)).toMatchObject({ refused: expect.stringContaining('crash') })
  accepted(await explain(title))
  expect(options.saved.validations).toMatchObject([{ word: 'explained', proof: { decision: title } }])
})

test('a verified announcement still requires exercising the action on the new build', async () => {
  const words = 'Hide reservations from the public catalogue.'
  await using options = await library(words)
  const job = await challenge(options)
  await using reader = handleTool({ ...options, job })
  const explain = () => call(reader, 'validate', {
    word: 'explained', old: false, because: 'The public count is now hidden.',
    proof: { sources: [{ from: 'message', words }] },
  })
  expect(await explain()).toHaveProperty('refused')
  accepted(await call(reader, 'begin', { build: 'after' }))
  accepted(await call(reader, 'act', { steps: job.recording.steps }))
  accepted(await explain())
  expect(options.assessVisit).toHaveBeenCalledOnce()
  expect((await options.finish()).validations).toMatchObject([{
    word: 'explained', proof: { sources: [{ from: 'message', run: options.run.id, words }] },
  }])
})

test('a result without a promise can support a question, and cannot confirm a bug by itself', async () => {
  await using options = await library()
  const job = await challenge(options, recording, { ...promise, sources: [] })
  await using reader = handleTool({ ...options, job })
  accepted(await call(reader, 'begin', { build: 'after' }))
  accepted(await call(reader, 'act', { steps: job.recording.steps }))
  const { sent, total } = JSON.parse(accepted(await call(reader, 'read', { readings: job.recording.readings })))
  const evidence = { old: false, because: 'The count stays zero.', proof: { readings: [sent.id, total.id] } }
  expect(await call(reader, 'validate', { ...evidence, word: 'real' })).toHaveProperty('refused')
  accepted(await call(reader, 'validate', { ...evidence, word: 'open', question: 'Should reservations be counted?' }))
  expect((await options.finish()).validations).toMatchObject([{ word: 'open', question: 'Should reservations be counted?' }])
})

test('a broken promise about saved work counts without its earlier value', async () => {
  await using options = await library()
  const job = await challenge(options, recording, { ...promise, loss: true })
  await using reader = handleTool({ ...options, job })
  accepted(await call(reader, 'begin', { build: 'after' }))
  accepted(await call(reader, 'act', { steps: job.recording.steps }))
  const { sent, total } = JSON.parse(accepted(await call(reader, 'read', { readings: job.recording.readings })))
  accepted(await call(reader, 'validate', {
    word: 'real', old: false, because: 'The saved reservation is not counted.', proof: { readings: [sent.id, total.id] },
  }))
  expect((await options.finish()).validations).toMatchObject([{ word: 'real', proof: { readings: [sent.id, total.id] } }])
})

test('a loss that nobody ruled out needs the saved value from an earlier reply to the same request', async () => {
  await using options = await library()
  const shelf = { as: 'Ren', result: 'shelf', field: 'body' } as const
  const list = { as: 'Ren', do: 'request', method: 'GET', path: '/shelf', result: 'shelf' } as const
  const [send] = recording.steps as [Request]
  const job = await challenge(options, {
    ...recording, steps: [send, { as: 'Ren', do: 'request', method: 'POST', path: '/sort' }, list],
    readings: { shelf }, checks: [{ id: 'rows', reading: 'shelf', equals: 'Emma' }],
  }, { ...promise, sources: [], loss: true }, '""')
  await using reader = handleTool({ ...options, job })
  const claim = async (...earlier: string[]) => {
    const attempt = accepted(await call(reader, 'begin', { build: 'after' }))
    const requests = earlier.map(path => ({ ...list, path, result: 'early' }))
    accepted(await call(reader, 'act', { steps: job.recording.steps.toSpliced(2, 0, ...requests) }))
    const readings = { shelf, ...(earlier.length && { early: { ...shelf, result: 'early' } }) }
    const values: { id: string }[] = Object.values(JSON.parse(accepted(await call(reader, 'read', { readings }))))
    accepted(await call(reader, 'end', { attempt }))
    return call(reader, 'validate', {
      word: 'real', old: false, because: 'Sorting the shelf lost its book.', proof: { readings: values.map(v => v.id) },
    })
  }
  expect(await claim()).toMatchObject({ refused: expect.stringContaining('Nobody promised') })
  expect(await claim('/shelf?of=Ren')).toMatchObject({ refused: expect.stringContaining('Nobody promised') })
  accepted(await claim('/shelf'))
  expect((await options.finish()).validations).toMatchObject([{ word: 'real', old: false }])
})

test('a loss that nobody ruled out needs the page from before the click', async () => {
  await using options = await library()
  const job = await challenge(options, {
    ...recording, steps: [reserve], readings: { state: notice }, checks: [{ id: 'rows', reading: 'state', equals: 'Available' }],
  }, { ...promise, surface: 'page', sources: [], loss: true }, '"Reserved"')
  await using reader = handleTool({ ...options, job })
  accepted(await call(reader, 'begin', { build: 'after' }))
  accepted(await call(reader, 'act', { steps: [open] }))
  const { early } = JSON.parse(accepted(await call(reader, 'read', { readings: { early: notice } })))
  accepted(await call(reader, 'act', { steps: [reserve] }))
  const { late } = JSON.parse(accepted(await call(reader, 'read', { readings: { late: notice } })))
  const claim = (...ids: string[]) => call(reader, 'validate', {
    word: 'real', old: false, because: 'The book is not available any more.', proof: { readings: ids },
  })
  expect(await claim(late.id)).toMatchObject({ refused: expect.stringContaining('Nobody promised') })
  accepted(await claim(early.id, late.id))
})

test('typed text that is gone counts as lost with its value from before', async () => {
  await using options = await library()
  const field = { as: 'Paz', role: 'textbox', name: 'Code' } as const
  await challenge(options, {
    ...recording,
    steps: [{ ...open, path: '/pickup' }, { ...field, do: 'type', text: 'Shelf 4' }, { as: 'Paz', do: 'reload', deciding: true }],
    readings: { code: field }, checks: [{ id: 'rows', reading: 'code', equals: 'Shelf 4' }],
  }, { ...promise, surface: 'page', sources: [], loss: true }, '""')
  const job = await maskedJob(options)
  const { steps, readings } = job.recording
  await using reader = handleTool({ ...options, job })
  accepted(await call(reader, 'begin', { build: 'after' }))
  accepted(await call(reader, 'act', { steps: steps.slice(0, 3) }))
  const typed = JSON.parse(accepted(await call(reader, 'read', { readings })))
  accepted(await call(reader, 'act', { steps: steps.slice(3) }))
  const gone = JSON.parse(accepted(await call(reader, 'read', { readings })))
  const claim = (...ids: string[]) => call(reader, 'validate', {
    word: 'real', old: false, because: 'The typed code is gone.', proof: { readings: ids },
  })
  expect(await claim(gone.code.id)).toMatchObject({ refused: expect.stringContaining('Nobody promised') })
  accepted(await claim(typed.code.id, gone.code.id))
})

test('an inability can cite results returned by its own case without a separate visit', async () => {
  await using options = await library()
  const { saved } = options
  await using tool = handleTool(options)
  accepted(await call(tool, 'promises', { entries: [promise, speed], exclusions: [] }))
  options.assessCase.mockImplementationOnce(async ({ recording, signal }) => {
    const result = await play({ ...options, signal, recording, purpose: 'first', build: 'after' })
    saved.attempts.push(result.trace)
    saved.readings.push(...result.readings)
    return { cases: [] }
  })
  const result = JSON.parse(accepted(await call(tool, 'expect', { recording: { ...recording, expectation: 'e2' } })))
  const proof = { readings: [result.readings[0].id] }
  expect(await call(tool, 'cannot', { ...gap, expectation: 'e1', proof })).toHaveProperty('refused')
  await using other = handleTool(options)
  accepted(await call(other, 'promises', { entries: [speed], exclusions: [] }))
  expect(await call(other, 'cannot', { ...gap, proof })).toHaveProperty('refused')
  accepted(await call(tool, 'cannot', { ...gap, proof }))
  expect((await options.finish()).gaps).toMatchObject([gap])
})
