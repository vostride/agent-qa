import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtempDisposable, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import type { Asked, Proposal, Recording, Source } from '@vostride/protocol/cases'
import { Event } from '@vostride/protocol/facts'
import { describe, expect, test, vi } from 'vitest'
import { fakeClaude } from '../../../tests/claude/fake.ts'
import { loadRun } from './store.ts'

const promises = [
  'The stock list shows every jar, also the opened ones.',
  'A jar that somebody else has changed in the meantime is not overwritten.',
  'The start page counts the jars that are still closed.',
]

type Pantry = { stock?: 'all' | 'closed', count?: string, opens?: boolean, again?: boolean, note?: string, pale?: string[], fadeCopy?: boolean }
const server = ({ stock = 'all', count = '2 closed jars', opens = false, again = false, note = 'The jars', pale = [], fadeCopy }: Pantry) => `
// ${note}
import { createServer } from 'node:http'
const jars = [
  { id: 1, name: 'Plums', left: 3, opened: false, version: 1 },
  { id: 2, name: 'Beans', left: 9, opened: true, version: 1 },
  { id: 3, name: 'Pears', left: 4, opened: false, version: 1 },
]
const refused = new Set()
let count = ${JSON.stringify(count)}
createServer(async (request, reply) => {
  const { pathname } = new URL(request.url, 'http://pantry')
  const page = (body, status = 200) => {
    if (${JSON.stringify(pale)}.includes(pathname)) body = body.replace('<h1>', '<h1 style="color: #ccc">')
    reply.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
    reply.end('<!doctype html><html lang="en"><title>Pantry</title><main>' + body + '</main></html>')
  }
  const row = cells => '<tr>' + cells.map(c => '<td>' + c + '</td>').join('') + '</tr>'
  if (pathname.startsWith('/as/')) return reply.writeHead(303, { 'Set-Cookie': 'as=' + pathname.slice(4), Location: '/' }).end()
  let sent = ''
  for await (const part of request) sent += part
  const jar = jars.find(j => pathname.endsWith('/jars/' + j.id))
  if (pathname === '/copy.csv') {
    reply.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="copy.csv"' })
    return reply.end('Jar,Left\\r\\nPlums,3\\r\\n')
  }
  if (pathname === '/copies') return page('<h1>Copies</h1>' +
    '<button onclick="copies.insertRow().innerHTML=entry.innerHTML">Copy</button>' +
    '<table><thead><tr><th>Number</th><th>File</th></tr></thead><tbody id="copies"><tr><td>1</td><td>Sent</td></tr></tbody></table>' +
    '<template id="entry"><td>2</td><td><a href="/copy.csv" onclick="this.style.color=\\'${fadeCopy ? '#bbb' : '#111'}\\'">Download</a></td></template>')
  if (pathname === '/stock') {
    const listed = jars.filter(j => ${stock === 'all'} || !j.opened)
    if (${opens}) count = '1 closed jar'
    return page('<h1>Stock list</h1><table><tr><th>Jar</th><th>Left</th></tr>' + listed.map(j => row([j.name, j.left])).join('') + '</table>')
  }
  if (jar && request.method === 'PUT') {
    jar.left = JSON.parse(sent).left
    return reply.end('{}')
  }
  if (jar && request.method === 'POST') {
    const form = new URLSearchParams(sent)
    const key = request.headers.cookie + sent
    if (Number(form.get('version')) !== jar.version && !(${again} && refused.has(key))) {
      refused.add(key)
      return page('<h1>Not saved</h1><p>Somebody else has changed this jar.</p>', 409)
    }
    jar.left = Number(form.get('left'))
    jar.version++
    return reply.writeHead(303, { Location: '/jars/' + jar.id }).end()
  }
  if (jar) return page('<h1>' + jar.name + '</h1><form method="post"><input type="hidden" name="version" value="' + jar.version + '">' +
    '<label>Left <input name="left" value="' + jar.left + '"></label> <button>Save</button></form>')
  page('<h1>Pantry</h1><p role="status">' + count + '</p><p><a href="/stock">Stock list</a></p>')
}).listen(8080, '127.0.0.1', () => console.log('Pantry is open'))
`

const recipe = { image: 'node:24', start: ['node', 'server.mjs'], ready: 'Pantry is open', people: { Ida: '/as/ida', Per: '/as/per' } }

type Call = [name: 'promises' | 'expect' | 'cannot' | 'begin' | 'act' | 'read' | 'look' | 'end', input: object]
type Script = {
  search?: Call[]
  atSearch?: string
  rest?: Call[]
  dropped?: Call[0] // The answer to it never reaches Claude
  word?: object
  hangs?: { when: 'before' | 'after' | 'review', file: string }
  missed?: { source: Source, until?: string }[]
  silent?: boolean
  comparison?: object
}

// Each session starts anew and sees only its job. The first follows a lead with one more case, the second reader
// repeats the case that it gets, and the last one names what it saw for each promise.
const claude = (script: Script, problems: string) => fakeClaude(async ({ tools, request, init, call, finish }, { script, problems }) => {
  const { appendFile, copyFile } = await import('node:fs/promises')
  async function ask(name: string, input: object): Promise<any> {
    const lost = name === script.dropped && !request.includes('"remaining"')
    const { content, isError } = await call(name, input as Record<string, unknown>, undefined, lost ? { is_error: true } : {})
    if (isError) throw new Error(name + ': ' + content[0]!.text)
    return content[0]!.text
  }
  async function pause(when: 'before' | 'after' | 'review') {
    if (script.hangs?.when !== when) return
    await appendFile(script.hangs.file, '')
    await new Promise(resolve => setTimeout(resolve, 60_000))
  }
  try {
    const sent = JSON.parse(request)
    const job = JSON.parse(sent.message?.content[0].text ?? request)
    init()
    if (tools.includes('promises')) {
      if (script.atSearch) await copyFile(script.atSearch, script.atSearch + '.before')
      const seen = { attempt: '', readings: {} }
      for (const [name, input] of (job.remaining && !job.brief ? script.rest : script.search) ?? []) {
        const answer = await ask(name, name === 'end' ? { attempt: seen.attempt } : 'seen' in input ? { ...input, seen } : input)
        if (name === 'begin') seen.attempt = answer
        if (name === 'read') seen.readings = Object.fromEntries(Object.entries<{ id: string }>(JSON.parse(answer)).map(([key, { id }]) => [key, id]))
        const [lead] = name === 'expect' ? JSON.parse(answer).leads : []
        if (!lead) continue
        const { recording } = input as { recording: Recording }
        await ask(name, { recording: { ...recording, steps: recording.steps.toSpliced(lead.afterStep, 0, ...lead.added) } })
      }
    } else if (tools.includes('validate')) {
      await pause('before')
      const { steps, readings } = job.recording
      await ask('begin', { build: 'after' })
      if (steps.length) await ask('act', { steps })
      const seen: { id: string }[] = Object.values(JSON.parse(await ask('read', { readings })))
      await ask('validate', { old: false, proof: { readings: seen.map(r => r.id) }, word: 'real', because: 'It is not there.', ...script.word })
      await pause('after')
    } else if (tools.includes('review') && script.silent) return finish()
    else if (tools.includes('review')) {
      await ask('diff', {})
      if (job.messages.length > 1) await ask('diff', { since: 'previous' })
      const attempts: { expectation?: string, readings: { id: string }[] }[] = job.attempts
      const covered = Object.entries(Object.groupBy(attempts.filter(a => a.expectation), a => a.expectation!))
        .map(([expectation, tried]) => ({ expectation, restsOn: tried!.flatMap(a => a.readings.map(r => r.id)) }))
      const gaps = (script.missed ?? []).filter(m => !covered.some(c => c.expectation === m.until)).map(m => m.source)
      const irrelevant = !covered.length && !gaps.length
      await ask('review', { diffRead: true, irrelevant, gaps, covered, because: irrelevant ? 'Only a comment changed.' : 'It has to hold as well.' })
      await pause('review')
    } else return finish(script.comparison)
    finish()
  } catch (error) {
    await appendFile(problems, (error as Error).stack + '\n')
    throw error
  }
}, { script, problems })

async function pantry(before: Pantry, after: Pantry) {
  const { path, remove } = await mkdtempDisposable(join(await realpath(tmpdir()), 'pantry-'))
  async function build(name: string, options: Pantry) {
    await mkdir(join(path, name))
    await writeFile(join(path, name, 'README.md'), promises.join('\n\n') + '\n')
    await writeFile(join(path, name, 'server.mjs'), server(options))
  }
  await build('old', before)
  await build('new', after)
  let checks = 0
  async function verify(script: Script | 'signed out', options: Partial<Omit<Asked, 'recipe'>> = {}, during?: (child: ChildProcess) => Promise<void>) {
    const id = ++checks
    const problems = join(path, `problems-${id}`)
    await using fake = script === 'signed out' ? undefined : await claude(script, problems)
    const file = join(path, `check-${id}.json`)
    await writeFile(file, JSON.stringify({ version: 1, before: 'old', after: 'new', message: 'Tidy up the queries', recipe, ...options }))
    const child = spawn(process.execPath, [join(import.meta.dirname, 'main.ts'), file], {
      cwd: path, env: { ...process.env, ...fake && { PATH: fake.PATH } }, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const done = Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')])
    try {
      await during?.(child)
    } catch (error) {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGINT')
      await done
      throw error
    }
    const [output, progress, [exitCode]] = await done
    const folder = join(path, `runs/${id}`)
    expect(existsSync(problems) ? await readFile(problems, 'utf8') : '').toBe('')
    expect(execFileSync('docker', ['ps', '--all', '--quiet', '--filter', 'label=vostride.run=' + folder], { encoding: 'utf8' })).toBe('')
    if (fake) expect(execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).includes(fake.PATH.split(':')[0]!)).toBe(false)
    return { output, progress: progress.replaceAll(/^\d+:\d\d {2}/gm, '').trimEnd().split('\n'), exitCode, run: await loadRun(folder) }
  }
  return { build, verify, path, [Symbol.asyncDispose]: remove }
}

function promise(id: string, says: string, more: Partial<Proposal> = {}): Proposal {
  const line = promises.indexOf(says) * 2 + 1
  return {
    version: 1, id, says, as: 'Ida', surface: 'page', setup: 'Three jars, one of them open.', action: 'Open the page',
    sources: [{ from: 'before', file: 'README.md', line, through: line, words: says }], ...more,
  }
}
const list = (...entries: Proposal[]): Call => ['promises', { entries, exclusions: [] }]
const check = (recording: Omit<Recording, 'version'>): Call => ['expect', { recording: { version: 1, ...recording } }]

const stock = promise('stock', promises[0]!)
const stockIs = (jars: string[]) => ({
  readings: { jars: { as: 'Ida', path: '/stock', in: { heading: 'Stock list' }, column: 'Jar' } },
  checks: [{ id: 'all', reading: 'jars', equals: jars }] as Recording['checks'],
})
const missing = 'Opened jars are missing from the stock list'
const allJars = { ifBroken: missing, steps: [], ...stockIs(['Plums', 'Beans', 'Pears']) }
const wholeStock = check({ expectation: 'e1', ...allJars })

const count = promise('count', promises[2]!)
const wrongCount = 'The start page counts the closed jars wrong'
const closed = { closed: { as: 'Ida', path: '/', role: 'status' } }
const counted = (expectation: string, comparison: object = { equals: '2 closed jars' }) => check({
  expectation, ifBroken: wrongCount, steps: [], readings: closed,
  checks: [{ id: 'closed', reading: 'closed', ...comparison }] as Recording['checks'],
})

// Per saves first, and then Ida sends what she has typed into the page that she opened before.
const kept = promise('kept', promises[1]!, { setup: 'Per has changed the jar.', action: 'Save an older page' })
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

// These tests start several runs or replay a visit many times. Leave Docker room for the other suites.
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

  test('a case that opens the page cannot stand in for the speed that nobody could measure', async () => {
    await using app = await pantry({}, { note: 'Faster' })
    const message = 'The stock list loads faster.'
    const speed = promise('speed', message, { sources: [{ from: 'message', words: message }] })
    const reason = { expectation: 'e1', reason: 'cannot measure', details: 'There is no way to measure speed.', remedy: 'Open it on both builds.' }
    await app.verify({ search: [list(speed), ['cannot', reason]] }, { message })

    const details = 'Nothing here can tell which build is faster.'
    const { exitCode, run } = await app.verify({
      search: [list(speed), wholeStock], rest: [list({ ...speed, sources: [] }), ['cannot', { ...reason, details }]],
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

describe.concurrent('pnpm verify with a search', () => {
  test('a supplied case runs on both builds before the search can find a different failure', async () => {
    await using app = await pantry({}, { stock: 'closed' })
    const atSearch = join(app.path, 'runs/1/events.jsonl')
    const search = [list(stock), check({ expectation: 'e2', ...allJars })]
    const { run, exitCode } = await app.verify({ search, atSearch }, { cases: [{
      expectation: { version: 1, id: 'count', says: count.says, sources: count.sources },
      recording: {
        version: 1, expectation: 'count', ifBroken: wrongCount, steps: [], readings: closed,
        checks: [{ id: 'total', reading: 'closed', equals: '2 closed jars' }],
      },
    }] })
    const lines = (await readFile(atSearch + '.before', 'utf8')).trim().split('\n')
    const readings = lines.map(line => Event.parse(JSON.parse(line))).filter(e => e.kind === 'reading')
    expect(readings.map(e => e.reading.build).toSorted()).toEqual(['after', 'before'])
    expect(run.cases).toMatchObject([{ check: 'total', answer: 'works' }, { answer: 'broken' }])
    expect(exitCode).toBe(1)
  })

  test('a comment alone needs the last reader too before there is nothing to check', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const source = { from: 'before' as const, file: 'server.mjs', line: 2, through: 2, words: '// The jars' }
    const { output, exitCode, run } = await app.verify({
      search: [['promises', { entries: [], irrelevant: true, exclusions: [{ says: 'Everything', reason: 'Only a comment has changed.', sources: [source] }] }]],
    })
    expect(output).toMatch(/^NOTHING TO CHECK {2}Tidy up the queries\n/)
    expect(output).toContain('Only a comment changed.')
    expect(exitCode).toBe(0)
    expect(run).toMatchObject({ answer: 'nothing to check', lastLook: true, attempts: [], coverage: { irrelevant: true } })
  })

  test('a new pale title is a warning that changes nothing, and an old one is never listed', async () => {
    await using app = await pantry({ pale: ['/stock'] }, { pale: ['/stock', '/'] })
    const visit: Call[] = [['begin', { build: 'after' }], ['act', { steps: [{ as: 'Ida', do: 'open', path: '/stock' }] }], ['end', {}]]
    const { output, exitCode, run } = await app.verify({ search: [list(count), counted('e1'), ...visit] })
    expect(output).toMatch(/^WORKS {2}Tidy up the queries\n\nwarning +Text is too pale — “Pantry”\n/)
    expect(output).not.toContain('“Stock list”')
    expect(output).toContain('\nNot checked: how it looks\n')
    expect(run.attempts.filter(t => t.purpose === 'look').map(t => t.build)).toEqual(['after', 'before'])
    expect(exitCode).toBe(0)
  })

  test('an exploratory download can make the link too pale even when no case takes that route', async () => {
    await using app = await pantry({}, { fadeCopy: true })
    const as = 'Ida'
    const steps = [
      { as, do: 'open', path: '/copies' },
      { as, do: 'click', role: 'button', name: 'Copy', makes: { name: 'copy', key: 'Number', where: {} } },
    ]
    const readings = { jar: { as, file: '{copy}', column: 'Jar', link: 'File' } }
    const { run, output } = await app.verify({
      search: [list(count), counted('e1'), ['begin', { build: 'after' }], ['act', { steps }], ['read', { readings }], ['end', {}]],
    }, { accessibility: 'error' })
    expect(run.answer).toBe('broken')
    expect(run.errors).toHaveLength(1)
    expect(output).toContain('Text is too pale — “Download”')
    expect(run.gaps).toEqual([])
  })

  test('what nobody has promised becomes a question without a second reader', async () => {
    await using app = await pantry({}, { stock: 'closed' })
    const { output, exitCode, run } = await app.verify({
      search: [list({ ...stock, sources: [] }, count), wholeStock, counted('e2')],
    })
    expect(output).toMatch(new RegExp('^WORKS .*\\n\\nnobody said ' + missing + '\\n {12}Should this hold\\? ' + promises[0]))
    expect(run.validations ?? []).toEqual([])
    expect(exitCode).toBe(0)
  })

  test('the same case with a source for its promise is judged again and not played again', async () => {
    await using app = await pantry({}, { stock: 'closed' })
    const { output, exitCode, run } = await app.verify({
      search: [list({ ...stock, sources: [] }), wholeStock, list(stock), wholeStock],
    })
    expect(output.split('broken  ' + missing)).toHaveLength(2)
    expect(exitCode).toBe(1)
    expect(run.recordings).toHaveLength(1)
    expect(run.cases).toMatchObject([{ check: 'c1', answer: 'broken', failed: 2, tried: 2 }])
    expect(run.validations).toMatchObject([{ check: 'c1', word: 'real' }])
  })

  test('a promised speed stays open by name, and the last reader does not send it back', async () => {
    await using app = await pantry({}, { note: 'Faster' })
    const message = 'The stock list loads faster.'
    const speed = promise('speed', message, { sources: [{ from: 'message', words: message }] })
    const reason = { expectation: 'e2', reason: 'cannot measure', details: 'There is no way to measure speed.', remedy: 'Open it on both builds.' }
    const { output, exitCode, run } = await app.verify({
      search: [list(count, speed), counted('e1'), ['cannot', reason]], missed: [{ source: { from: 'message', words: message } }],
    }, { message })
    expect(output).toMatch(/^COULD NOT CHECK {2}The stock list loads faster\.\n\nopen {4}The stock list loads faster\.\n {8}Missing {4}There is no way to measure speed\.\n/)
    expect(exitCode).toBe(2)
    expect(run.gaps).toHaveLength(1)
    expect(run.coverage?.gaps).toEqual([])
  })

  test('a doubt of the second reader leaves the finding open', async () => {
    await using app = await pantry({}, { stock: 'closed' })
    const because = 'The opened jars may have moved to another page.'
    const { output, progress, exitCode } = await app.verify({
      search: [list(stock), wholeStock], word: { word: 'unsure', because, proof: undefined }, rest: [],
    })
    expect(output).toMatch(/^COULD NOT CHECK /)
    expect(output).toContain('Missing    ' + because)
    expect(progress).not.toContain('Broken so far: ' + missing)
    expect(exitCode).toBe(2)
  })

  test('a wrong check is explained, corrected and compared before it is gone', async () => {
    await using app = await pantry({}, { count: 'Closed jars: 2' })
    const { exitCode, run } = await app.verify({
      search: [list(count), counted('e1'), counted('e1', { says: '2', replaces: 'c1' })],
      word: { word: 'explained', because: 'The number is still there in other words.' },
      comparison: { answer: 'whole', why: 'Only the words around the number are gone.' },
    })
    expect(run.answer).toBe('works')
    expect(run.cases).toMatchObject([{ check: 'c2', answer: 'works' }])
    expect(run.replacements).toMatchObject([{ expectation: 'e1', check: 'c2', answer: 'whole' }])
    expect(exitCode).toBe(0)
  })

  test('when an answer gets lost, another session goes on with what is left', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const { exitCode, run } = await app.verify({
      search: [list(stock, count), wholeStock], dropped: 'expect',
      rest: [list({ ...count, sources: [] }), counted('e2')],
    })
    expect(run.gaps).toEqual([])
    expect(run.answer).toBe('works')
    expect(run.expectations.map(e => e.id)).toEqual(['e1', 'e2'])
    expect(run.cases.map(c => c.expectation)).toEqual(['e1', 'e2'])
    expect(exitCode).toBe(0)
  })

  test('losing the last answer cannot stand in for a finished search', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const { exitCode, run } = await app.verify({ search: [list(stock), wholeStock], dropped: 'expect' })
    expect(run).toMatchObject({ answer: 'could not check', listFinished: false, cases: [{ answer: 'works' }] })
    expect(run.gaps).toMatchObject([{ reason: 'list not finished' }])
    expect(exitCode).toBe(2)
  })

  test('another search can replace a wrong check after its explanation was lost in transit', async () => {
    await using app = await pantry({}, { count: 'Closed jars: 2' })
    const { run } = await app.verify({
      search: [list(count), counted('e1')], dropped: 'expect',
      word: { word: 'explained', because: 'The number is still there in other words.' },
      rest: [list({ ...count, sources: [] }), counted('e1', { equals: 'Closed jars: 2', replaces: 'c1' })],
      comparison: { answer: 'whole', why: 'The number is still checked.' },
    })
    expect(run.answer).toBe('works')
    expect(run.replacements).toMatchObject([{ check: 'c2', answer: 'whole' }])
  })

  test('what the last reader misses is tried once, and then it looks again', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const { sources: [source] } = count
    const { exitCode, run } = await app.verify({
      search: [list(stock), wholeStock], missed: [{ source: source!, until: 'e2' }], rest: [list(count), counted('e2')],
    })
    expect(run).toMatchObject({ answer: 'works', coverage: { gaps: [], covered: [{ expectation: 'e1' }, { expectation: 'e2' }] } })
    expect(exitCode).toBe(0)
  })

  test('what the last reader misses stays open by name if nobody tries it', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const { output, exitCode } = await app.verify({ search: [list(stock), wholeStock], missed: [{ source: count.sources[0]! }], rest: [] })
    expect(output).toMatch(/^COULD NOT CHECK /)
    expect(output).toContain('open    The search for other promises\n        Missing    Claude Code finished without an accepted promises call.\n')
    expect(output).toContain('open    ' + promises[2] + '\n        Missing    The final review found promises that were missed.\n')
    expect(output).not.toContain('No last look')
    expect(exitCode).toBe(2)
  })

  test('a later review cannot forget a missed promise when the new case checked something else', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const { run } = await app.verify({
      search: [list(stock), wholeStock], missed: [{ source: kept.sources[0]!, until: 'e2' }], rest: [list(count), counted('e2')],
    })
    expect(run.answer).toBe('could not check')
    expect(run.coverage?.gaps).toMatchObject([kept.sources[0]!])
  })

  test('an old promise that nobody can try goes back once and is then left out by name', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const { sources: [source] } = kept
    const cannot: Call = ['cannot', { expectation: 'e2', reason: 'no way to try it', details: 'Nobody else can sign in.', remedy: 'Try it with two people.' }]
    const { output, run } = await app.verify({
      search: [list(stock, kept), wholeStock, cannot], missed: [{ source: source! }], rest: [list({ ...kept, sources: [] }), cannot],
    })
    expect(run.answer).toBe('works')
    expect(output).toContain('Nobody else can sign in.')
  })

  test('without the last reader nothing works, however well every case has gone', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const { output, exitCode } = await app.verify({ search: [list(stock), wholeStock], silent: true })
    expect(output).toMatch(/^COULD NOT CHECK .*\n\nopen {4}The independent final review\n {8}Missing {4}Claude Code finished without an accepted review call\.\n/)
    expect(output).toContain('works   ' + promises[0])
    expect(exitCode).toBe(2)
  })

  test('without a sign-in the report says what is missing and how to get it', async () => {
    await using app = await pantry({}, { stock: 'closed' })
    const { output, exitCode, run } = await app.verify('signed out')
    expect(output).toMatch(/^COULD NOT CHECK .*\n\nopen {4}The search for other promises, the independent final review\n {8}Missing {4}Claude Code needs a valid sign-in\./)
    expect(exitCode).toBe(2)
    expect(run.gaps).toMatchObject([{ reason: 'no model' }])
  })

  test('a browser that closes too early leaves the search open', async () => {
    await using app = await pantry({}, { stock: 'closed' })
    const { output, exitCode } = await app.verify({ search: [list(stock), wholeStock] }, {}, async child => {
      await vi.waitFor(() => expect(existsSync(join(app.path, 'runs/1'))).toBe(true), { timeout: 30_000 })
      const browser = execFileSync('pgrep', ['-P', String(child.pid), '-f', 'worker/src/main.ts'], { encoding: 'utf8' })
      process.kill(Number(browser), 'SIGKILL')
    })
    expect(output).toMatch(/^COULD NOT CHECK .*\n\nopen {4}The search for other promises, the independent final review\n {8}Missing {4}The browser closed too early\.\n/)
    expect(exitCode).toBe(2)
  })

  test('Ctrl+C after the final reader has named a missing case keeps that case open', async () => {
    await using app = await pantry({}, { note: 'All the jars' })
    const file = join(app.path, 'last-reader')
    const source = count.sources[0]!
    const { run } = await app.verify({
      search: [list(stock), wholeStock], missed: [{ source }], hangs: { when: 'review', file },
    }, {}, async child => {
      await vi.waitFor(() => expect(existsSync(file)).toBe(true), { timeout: 30_000 })
      process.kill(-child.pid!, 'SIGINT')
    })
    expect(run).toMatchObject({ answer: 'could not check', stop: 'stopped', lastLook: false, coverage: { gaps: [source] } })
  })

  test.each(['before', 'after'] as const)('Ctrl+C %s confirmation keeps the evidence and leaves nothing running', async when => {
    await using app = await pantry({}, { stock: 'closed' })
    const hangs = { when, file: join(app.path, 'second-reader') }
    let children: number[] = []
    const { exitCode, run } = await app.verify({ search: [list(stock), wholeStock], hangs }, {}, async child => {
      await vi.waitFor(() => expect(existsSync(hangs.file)).toBe(true), { timeout: 30_000 })
      // The browser worker and the two sessions are direct children, each reader with its own model.
      const pids = execFileSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' })
      children = pids.trim().split(/\s+/).map(Number)
      process.kill(-child.pid!, 'SIGINT')
      process.kill(-child.pid!, 'SIGINT')
    })
    expect(children.length).toBeGreaterThanOrEqual(3)
    for (const pid of children) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    const answer = when === 'after' ? 'broken' : 'could not check'
    expect(run).toMatchObject({ answer, stop: 'stopped', cases: [{ answer, failed: 2, tried: 2 }] })
    expect(run.validations?.map(v => v.word) ?? []).toEqual(when === 'after' ? ['real'] : [])
    expect(exitCode).toBe(when === 'after' ? 1 : 2)
  })
})
