import { mkdir, mkdtempDisposable, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Asked, Recording } from '@vostride/protocol/cases'
import { Event } from '@vostride/protocol/facts'
import { expect, test } from 'vitest'
import { render } from './report.ts'
import { docker } from './rooms/docker.ts'
import { verify } from './run.ts'
import { loadRun } from './store.ts'

const site = (changed: boolean) => String.raw`
import { createServer } from 'node:http'
const changed = ${changed}
let packed = false
let forecast
createServer(async (request, reply) => {
  const path = request.url
  if (path === '/pack') packed = true
  if (path === '/dispatch') {
    const count = changed ? 4 : 6
    return reply.writeHead(200, { 'Content-Type': 'text/html' }).end(
      '<h1>Dispatch</h1><dl><dt>Packages</dt><dd>' + count + '</dd></dl>' +
      '<table><tr><th>Route</th><th>Count</th></tr><tr><td>North</td><td>' + count + '</td></tr>' +
      (changed ? '' : '<tr><td>South</td><td>0</td></tr>') + '</table>' +
      '<h2>Summary</h2><p>' + count + ' packages</p>' +
      '<script>fetch("https://maps.example/tiles").catch(() => {})</script>')
  }
  if (path === '/send?by=rush' || path === '/send?by=cycle') process.exit(1)
  if (path === '/receipt') {
    reply.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="items.csv"' })
    const coat = changed && packed ? '' : 'Coat,' + (packed ? 'Packed' : 'Open') + '\r\n'
    return reply.end('Item,State\r\nScarf,Open\r\n' + coat)
  }
  if (path === '/items') {
    reply.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="all.csv"' })
    return reply.end(changed ? 'State,Item\r\nOpen,Scarf\r\n' : 'Item,State\r\nScarf,Open\r\n')
  }
  if (path === '/retry') return reply.writeHead(409).end('Already packed')
  if (path === '/rate' && changed) return reply.writeHead(503).end('Offline')
  if (path === '/coat') return reply.writeHead(changed && !packed ? 502 : 200).end(String(packed))
  if (path === '/total') return reply.end('0')
  if (path === '/delivery') return reply.end(JSON.stringify(changed ? 'Pickup' : 'Courier'))
  if (path === '/traffic') return reply.writeHead(500).end()
  if (path === '/route') {
    reply.setHeader('Content-Type', 'text/html')
    return reply.end('<h1>Route</h1><p role="status">' + (changed ? 'Pickup' : 'Courier') + '</p>' +
      '<script>fetch("/traffic")</script>')
  }
  if (path.startsWith('/weather')) {
    if (request.headers.referer?.endsWith('/station')) return reply.writeHead(changed ? 502 : 200).end()
    try {
      // It asks only once and remembers the answer, also when there was none.
      await (forecast ??= fetch('https://forecast.example/today'))
    } catch (error) {
      if (changed) console.error(error.cause.code)
      return reply.writeHead(502).end()
    }
  }
  if (path === '/depot' || path === '/station') {
    reply.setHeader('Content-Type', 'text/html')
    return reply.end('<h1>Depot</h1><dl><dt>Delivery</dt><dd>' + (changed ? 'Pickup' : 'Courier') + '</dd></dl>' +
      '<script>const ask = () => fetch("/weather?at=" + Date.now()).then(r => r.json()).catch(() => {}); ask(); setTimeout(ask, 20)</script>')
  }

  const logo = path.startsWith('/logo') ? '<img src="https://logo.example/parcels.png" alt="">' : ''
  const hint = path === '/logo/hint' ? 'if(!sessionStorage.printed) fetch("/retry")' : ''
  const cover = changed && path === '/locked' ? '<aside style="position:fixed;inset:0">Closed</aside>' : ''
  const fade = path === '/covered' || changed && path === '/copies' ? ' onclick="this.style.color=\'#bbb\'"' : ''
  const overlay = !changed && path === '/covered' ? '<span style="position:absolute;inset:0"></span>' : ''
  const link = changed && path === '/missing' ? '' : '<a href="' + (path === '/list' ? '/items' : '/receipt') + '"' + fade + '>Get</a>' + overlay
  const colour = changed && path === '/hours' ? '#bbb' : '#111'
  if (!changed && path === '/unavailable') reply.statusCode = 404
  const label = changed ? '<button onclick="document.getElementById(\'label\').textContent=\'Printing\'">Label</button>' : ''
  reply.setHeader('Content-Type', 'text/html')
  reply.end('<!doctype html><html lang="en"><title>Parcels</title><main><h1>Parcels</h1>' +
    '<p style="color:#bbb">Address</p><p style="color:' + colour + '">Opening hours</p>' +
    label + '<p id="label" role="status" style="color:#bbb"></p>' +
    '<p><a href="' + (changed ? '/next' : '/hours') + '">Next</a></p>' +
    '<label>Courier <select' + (path === '/send' ? ' onchange="location.search=\'by=\'+value"' : '') +
    '><option>Van</option><option value="rush">' + (changed ? 'Priority' : 'Express') +
    '</option>' + (changed ? '<option value="cycle">Bike</option>' : '') + '</select></label>' +
    '<form method="post" action="/pack"><button>Pack coat</button></form>' +
    '<button onclick="sessionStorage.printed=1; showCopy()">Print</button>' +
    '<table><thead><tr><th>Job</th><th>Receipt</th><th>Copy</th></tr></thead>' +
    '<tbody id="copies"><tr><td>1</td><td>Sent</td><td></td></tr></tbody></table>' +
    '<template><td>2</td><td style="position:relative">' + link + '</td><td><a href="/receipt">Save copy</a></td></template>' + cover +
    '<script>function showCopy(){copies.insertRow().innerHTML=document.querySelector("template").innerHTML}' +
    'if(sessionStorage.printed) showCopy();' + hint + '</script>' + logo + '</main></html>')
}).listen(8080, '127.0.0.1', () => console.log('Ready'))`

const as = 'visitor'
const promises = {
  dispatch: 'Show both routes with six packages going north and no recall button.',
  items: 'Receipts show the packing state of both items.',
  hours: 'The opening hours are on the page.',
  rate: 'The rate page opens.',
  retry: 'Packing twice returns 409.',
  total: 'The total is one at the start.',
  delivery: 'The default delivery is by courier.',
  locked: 'The coat can be packed.',
  missing: 'Each print job offers a receipt.',
  express: 'The label shows the price for express delivery.',
  list: 'The list of items begins with the name of the item.',
  printed: 'Printing adds a Save copy link to the page.',
}
const open = (path: string) => ({ as, do: 'open' as const, path })
const print = { as, do: 'click', role: 'button', name: 'Print', makes: { name: 'copy', key: 'Job', where: {} } } as const
const pack = { as, do: 'click', role: 'button', name: 'Pack coat', deciding: true } as const
const courier = { as, role: 'combobox', name: 'Courier' } as const
// In an input file each ID stands only once, and the checks have the short ones.
const promise = (id: string) => id + '-promise'
function example(id: keyof typeof promises, recording: Omit<Recording, 'version' | 'expectation'>): Asked['cases'][number] {
  const says = promises[id]
  const line = Object.keys(promises).indexOf(id) + 1
  const expectation = promise(id)
  return {
    expectation: { version: 1, id: expectation, says, sources: [{ from: 'before', file: 'README.md', line, through: line, words: says }] },
    recording: { ...recording, version: 1, expectation },
  }
}

const receipt = example('items', {
  ifBroken: 'The packed coat is missing', steps: [open('/'), pack, print],
  readings: { receipt: { as, file: '{copy}', column: ['Item', 'State'], link: 'Receipt' } },
  checks: [{ id: 'contents', reading: 'receipt', equals: [['Scarf', 'Open'], ['Coat', 'Packed']] }],
})

async function parcels() {
  await using resources = new AsyncDisposableStack()
  const { path: root } = resources.use(await mkdtempDisposable(join(await realpath(tmpdir()), 'parcels-')))
  for (const build of ['old', 'new']) {
    await mkdir(join(root, build))
    await writeFile(join(root, build, 'app.mjs'), site(build === 'new'))
    await writeFile(join(root, build, 'README.md'), Object.values(promises).join('\n'))
  }
  async function check(options: Partial<Asked> = {}, expire?: string) {
    const file = join(root, crypto.randomUUID() + '.json')
    await writeFile(file, JSON.stringify({
      version: 1, before: 'old', after: 'new', message: 'Update dispatch',
      recipe: { image: 'node:24', start: ['node', 'app.mjs'], ready: 'Ready' },
      ...options,
    }))
    const timer = new AbortController()
    const lines: string[] = []
    const run = await verify({
      root, file, clock: { signal: timer.signal, elapsedMs: () => timer.signal.aborted ? 600_000 : 500 },
      say(line) {
        lines.push(line)
        if (expire && line.includes(expire)) timer.abort(new DOMException('', 'TimeoutError'))
      },
    })
    const folder = join(root, 'runs', run.id)
    expect(await loadRun(folder)).toEqual(run)
    expect(await readdir(folder)).not.toContain('pending')
    expect(await docker(['ps', '--all', '--filter', 'label=vostride.run=' + folder, '--quiet'])).toBe('')
    const events = (await readFile(join(folder, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => Event.parse(JSON.parse(line)))
    expect(events.filter(e => e.kind === 'progress' && e.progress.kind === 'done')).toHaveLength(1)
    return { run, folder, events, lines, report: render(run) }
  }
  const saved = resources.move()
  return { root, check, [Symbol.asyncDispose]: () => saved.disposeAsync() }
}

// Both complete runs now start a search as well as the seven browser attempts.
test('two failures, their files and the original promise survive replay on a repair', { timeout: 120_000 }, async () => {
  await using app = await parcels()
  const { run, folder, report, lines, events } = await app.check({ cases: [receipt] })
  expect(run.answer).toBe('broken')
  expect(run.attempts.map(t => t.purpose)).toEqual(['first', 'before', 'again', 'before'])
  expect(run.cases).toMatchObject([{
    answer: 'broken', failed: 2, tried: 2, missing: [['Coat', 'Packed']], before: expect.any(Array), picture: expect.any(String),
  }])
  expect(run.cases[0]!.before).toHaveLength(2)
  expect(run.cases[0]!.restsOn).toHaveLength(2)
  expect(run.files.filter(f => f.path.endsWith('.csv'))).toHaveLength(4)
  expect((await readFile(join(folder, run.cases[0]!.picture!))).subarray(1, 4).toString()).toBe('PNG')
  expect(report).toContain('["Coat","Packed"]')
  expect(report).toContain(promises.items)
  expect(lines.filter(line => line.includes('Broken so far'))).toHaveLength(1)
  expect(events.filter(e => e.kind === 'case').map(e => e.case)).toEqual(run.cases)
  expect(events.filter(e => e.kind === 'expectation').map(e => e.expectation)).toEqual(run.expectations)
  expect(events.filter(e => e.kind === 'recording').map(e => e.recording)).toEqual(run.recordings)

  const fixed = await app.check({ earlier: 'runs/' + run.id, after: 'old', message: 'Print both items' })
  expect(fixed.run.answer).toBe('could not check')
  expect(fixed.run.cases).toMatchObject([{
    answer: 'works', control: 'without the deciding step',
    previous: { actual: [['Scarf', 'Open']], failing: run.builds.after.hash },
  }])
  expect(fixed.run.attempts.map(t => t.purpose)).toEqual(['first', 'before', 'control'])
  expect(fixed.run.attempts[2]!.steps.map(s => s.number)).toEqual([1, 3])
  expect(fixed.run.readings[2]).toMatchObject({ state: 'read', value: '[["Scarf","Open"],["Coat","Open"]]' })
  expect(fixed.report).toContain('With the bug 1 of 2, now 2 of 2')
  expect(fixed.run.gaps).toMatchObject([{ reason: 'no model' }])
})

test('a blocked request leaves visible changes verifiable alongside an unproven absence', async () => {
  await using app = await parcels()
  const dispatch = example('dispatch', {
    ifBroken: 'The dispatch summary is wrong', steps: [open('/dispatch')],
    readings: {
      packages: { as, term: 'Packages' },
      page: { as, lines: true },
      recall: { as, in: { heading: 'Dispatch' }, role: 'button', name: 'Recall' },
      route: { as, column: 'Count', in: { record: 'North' } },
      routes: { as, column: 'Route' },
      summary: { as, in: { heading: 'Summary' }, lines: true },
    },
    checks: [
      { id: 'packages', reading: 'packages', equals: '6' },
      { id: 'page', reading: 'page', says: '6 packages' },
      { id: 'recall', reading: 'recall', gone: true },
      { id: 'route', reading: 'route', equals: '6' },
      { id: 'routes', reading: 'routes', equals: ['North', 'South'] },
      { id: 'south', reading: 'routes', says: 'South' },
      { id: 'summary', reading: 'summary', says: '6 packages' },
    ],
  })
  const { run } = await app.check({ cases: [dispatch] })
  expect(run.answer).toBe('broken')
  for (const check of ['packages', 'page', 'route', 'summary']) {
    expect(run.cases.find(item => item.check === check)).toMatchObject({ answer: 'broken', failed: 2, tried: 2, picture: expect.any(String) })
  }
  expect(run.cases.find(item => item.check === 'recall')).toMatchObject({ answer: 'could not check' })
  expect(run.cases.find(item => item.check === 'routes')).toMatchObject({ answer: 'could not check' })
  expect(run.cases.find(item => item.check === 'south')).toMatchObject({ answer: 'could not check' })
  expect(run.readings[0]!.after?.notLoaded).toContainEqual({ kind: 'blocked', origin: 'https://maps.example' })
})

test('what only the click adds beside a blocked logo works, unless another request fails without it', async () => {
  await using app = await parcels()
  const saved = (id: 'missing' | 'list' | 'printed', ...later: Recording['steps']) => example(id, {
    ifBroken: 'The copy is missing', steps: [open('/logo'), { as, do: 'click', role: 'button', name: 'Print', deciding: true }, ...later],
    readings: { copy: { as, role: 'link', name: 'Save copy' } }, checks: [{ id, reading: 'copy', equals: 'Save copy' }],
  })
  const reopened = saved('printed')
  reopened.recording.control = { number: 2, step: open('/logo') }
  const { run } = await app.check({ cases: [saved('missing'), saved('list', open('/logo/hint')), reopened], after: 'old' })
  expect(run.cases).toMatchObject([
    { check: 'missing', answer: 'works', control: 'without the deciding step', tried: 1, failed: 0 },
    { check: 'list', answer: 'could not check', details: 'The page did not load completely.' },
    { check: 'printed', answer: 'works', control: 'with another step', tried: 1, failed: 0 },
  ])
})

test('simultaneous page readings keep independent scans and apply the requested severity', async () => {
  await using app = await parcels()
  const hours = example('hours', {
    ifBroken: 'The opening hours are missing', steps: [], people: { visitor: { javaScript: false } },
    readings: { hours: { as, path: '/hours', lines: true } },
    checks: [{ id: 'hours', reading: 'hours', says: 'Opening hours' }],
  })
  const [warn, fail] = await Promise.all([app.check({ cases: [hours] }), app.check({ cases: [hours], accessibility: 'error' })])
  expect(warn.run.id).not.toBe(fail.run.id)
  expect(warn.run.answer).toBe('could not check')
  expect(warn.run.warnings).toHaveLength(1)
  expect(fail.run.answer).toBe('broken')
  expect(fail.run.errors).toHaveLength(1)
  for (const { run, report } of [warn, fail]) {
    expect(run.cases).toMatchObject([{ answer: 'works', control: 'on an empty reading' }])
    expect(report).toContain('Text is too pale — “Opening hours”')
    expect(report).not.toContain('“Address”')
    const finding = [...run.warnings, ...run.errors!][0]!
    const after = run.readings.find(r => r.build === 'after')!
    expect(finding.scan).toBe(after.scan!.id)
    expect(finding.before).toBe(run.readings.find(r => r.build === 'before')!.scan!.id)
    expect(finding.picture).toBe('files/' + after.attempt.id + '/' + after.scan!.kept![0])
  }
})

function copies(path: string) {
  return example('items', {
    ifBroken: 'The coat is missing', steps: [open(path), print],
    readings: receipt.recording.readings, checks: [{ id: 'coat', reading: 'receipt', says: 'Coat' }],
  })
}

test('a blocked logo leaves the newly printed receipt available for comparison', async () => {
  await using app = await parcels()
  const order = copies('/logo')
  order.recording.steps.unshift(open('/'), pack)
  const { run } = await app.check({ cases: [order] })
  expect(run.answer).toBe('broken')
  expect(run.cases).toMatchObject([{ check: 'coat', answer: 'broken', failed: 2, tried: 2 }])
  for (const attempt of run.attempts) {
    expect(attempt.steps.at(-1)!.result).toMatchObject({
      outcome: 'done', made: { copy: '2' }, after: { notLoaded: [{ kind: 'blocked', origin: 'https://logo.example' }] },
    })
  }
})

test('downloading a receipt can change the contrast without opening a new page', async () => {
  await using app = await parcels()
  const { run, report } = await app.check({ cases: [copies('/copies')], accessibility: 'error' })
  expect(run.cases).toMatchObject([{ answer: 'works' }])
  expect(run.answer).toBe('broken')
  expect(run.errors).toMatchObject([{
    scan: run.readings.find(r => r.build === 'after')!.scan!.id,
    before: run.readings.find(r => r.build === 'before')!.scan!.id,
  }])
  expect(report).toContain('Text is too pale — “Get”')
})

test('columns in another order are broken although each of them still has its values', async () => {
  await using app = await parcels()
  const file = { as, file: '{copy}', link: 'Receipt' }
  const { run, report } = await app.check({ cases: [example('list', {
    ifBroken: 'The names of the items have moved', steps: [open('/list'), print],
    readings: { cells: { ...file, column: ['Item', 'State'] }, names: { ...file, header: true } },
    checks: [{ id: 'cells', reading: 'cells', equals: [['Scarf', 'Open']] }, { id: 'order', reading: 'names', equals: ['Item', 'State'], inOrder: true }],
  })] })
  expect(run.cases).toMatchObject([{ check: 'cells', answer: 'works' }, { check: 'order', answer: 'broken', failed: 2, tried: 2 }])
  expect(report).toContain('downloads “Receipt” from row “2” and reads the names of all columns\n')
})

test('a covered download on the original leaves a gap even after a second download succeeds', async () => {
  await using app = await parcels()
  const order = copies('/covered')
  order.recording.readings = {
    receipt: { ...receipt.recording.readings.receipt!, path: '/covered' },
    copy: { as, file: '{copy}', column: 'Item', link: 'Copy' },
  }
  order.recording.checks.push({ id: 'duplicate', reading: 'copy', says: 'Coat' })
  const { run } = await app.check({ cases: [order], accessibility: 'error' })
  expect(run.readings).toMatchObject([
    { build: 'after', state: 'read', scan: { state: 'complete', afterDownload: true } },
    { build: 'after', state: 'read', scan: { state: 'complete', afterDownload: true } },
    { build: 'before', state: 'not read', blockedBy: expect.any(String), scan: { state: 'complete' } },
    { build: 'before', state: 'read', scan: { state: 'complete', afterDownload: true } },
  ])
  expect(run.answer).toBe('could not check')
  expect(run.errors).toEqual([])
  const untried = run.gaps.flatMap(g => g.untried)
  expect(untried.filter(name => name.startsWith('Accessibility'))).toEqual(['Accessibility on /covered as visitor'])
})

function api(id: 'retry' | 'total' | 'rate' | 'delivery', field: 'body' | 'status', equals: string) {
  return example(id, {
    ifBroken: 'Unexpected answer for ' + id,
    steps: [{ as, do: 'request', method: 'GET', path: '/' + id, result: 'reply', deciding: id === 'delivery' ? true : undefined }],
    readings: { reply: { as, result: 'reply', field } },
    checks: [{ id, reading: 'reply', equals }],
  })
}

test('a 409 can be right, an inherited failure is old and a repeated 503 is a new crash', async () => {
  await using app = await parcels()
  const { run, report, lines } = await app.check({
    cases: [api('retry', 'status', '409'), api('total', 'body', '1'), api('rate', 'status', '200')],
  })
  expect(run.answer).toBe('broken')
  expect(run.oldBugs).toMatchObject([{ check: 'total', failed: 2, old: true }])
  expect(run.cases).toMatchObject([
    { check: 'retry', answer: 'works', tried: 1, failed: 0 },
    { check: 'rate', answer: 'broken', failed: 2, tried: 2 },
  ])
  expect(report).toContain('/rate answered with status 503')
  expect(lines.filter(line => line.includes('Broken so far'))).toHaveLength(1)
})

test('one of two people gets the copy, also beside a blocked logo and an empty list', async () => {
  await using app = await parcels()
  const copies = { role: 'link', name: 'Save copy', all: true } as const
  const copy = example('missing', {
    ifBroken: 'The wrong number of people got the copy', steps: [open('/logo'), { ...open('/logo'), as: 'Kim' }, { ...print, as: 'Kim', makes: undefined, deciding: true }],
    readings: { mine: { as, ...copies }, hers: { as: 'Kim', ...copies } },
    checks: [
      { id: 'exact', reading: 'mine', or: 'hers', equals: ['Save copy'] }, { id: 'one', reading: 'hers', or: 'mine', says: 'Save copy' },
      { id: 'alone', reading: 'mine', equals: [] },
    ],
  })
  const recipe = { image: 'node:24', start: ['node', 'app.mjs'], ready: 'Ready', people: { Kim: '/hours' }, environment: {}, startData: {} }
  const { run } = await app.check({ cases: [copy], after: 'old', recipe })
  expect(run.cases).toMatchObject([
    { check: 'alone', answer: 'could not check', details: 'The page did not load completely.' },
    ...['exact', 'one'].map(check => ({ check, answer: 'works', control: 'without the deciding step', tried: 1, failed: 0 })),
  ])
  const mine = run.readings.filter(r => r.person === as && r.attempt.purpose === 'first')
  const after = { notLoaded: [{ kind: 'blocked', origin: 'https://logo.example' }] }
  expect(mine).toMatchObject([{ state: 'read', value: '[]', after }, { state: 'read', value: '[]', after }, { state: 'not read', after }])
})

test('an offline background request leaves the page and the next API response available for comparison', async () => {
  await using app = await parcels()
  const message = promises.delivery
  const delivery = example('delivery', {
    ifBroken: 'The delivery method changed',
    steps: [open('/depot'), open('/depot'), { as, do: 'request', method: 'GET', path: '/total', result: 'items' }],
    // Following a fragment in this document does not make a second request for the weather.
    readings: { method: { as, path: '/depot#delivery', term: 'Delivery' }, items: { as, result: 'items', field: 'body' } },
    checks: [{ id: 'method', reading: 'method', equals: 'Courier' }, { id: 'items', reading: 'items', equals: '0' }],
  })
  delivery.expectation.sources = [{ from: 'message', words: message }]
  const cases = [delivery]
  const same = await app.check({ message, cases, after: 'old' })
  expect(same.run.answer).toBe('could not check')
  expect(same.run.gaps).toContainEqual(expect.objectContaining({ reason: 'needs internet', details: expect.stringContaining('/weather') }))
  expect(same.report).toContain('/weather?at=…')
  expect(same.run.oldBugs).toEqual([])
  expect(same.run.cases).toMatchObject([{ check: 'items', answer: 'works' }, { check: 'method', answer: 'works' }])
  expect(same.run.attempts[0]!.steps[0]!.result.after?.notLoaded).toContainEqual({
    kind: 'response', path: expect.stringMatching(/^\/weather\?at=\d{13}$/), status: 502,
  })
  // Once for each document, although each request has another time in its address and only the first one looked outside.
  const failed = { place: '/weather?at=…', status: 502, background: { noRoute: true } }
  for (const attempt of same.run.attempts) expect(attempt.failures).toMatchObject([{ ...failed, step: 1 }, { ...failed, step: 2 }])
  expect(same.lines.join('\n')).not.toContain('Broken so far')

  const changed = await app.check({ message, cases })
  expect(changed.run.answer).toBe('broken')
  expect(changed.run.gaps.filter(g => g.reason === 'needs internet')).toHaveLength(1)
  expect(changed.run.cases).toMatchObject([
    { check: 'items', answer: 'works' }, { check: 'method', answer: 'broken', failed: 2, tried: 2 },
  ])
  expect(changed.report).toContain('Found      "Pickup"')
})

test('an old background error stays separate from the delivery method on a change and its repair', async () => {
  await using app = await parcels()
  const delivery = example('delivery', {
    ifBroken: 'The delivery method changed', steps: [open('/route')],
    readings: { method: { as, role: 'status' } },
    checks: [{ id: 'method', reading: 'method', equals: 'Courier' }],
  })
  const changed = await app.check({ cases: [delivery] })
  expect(changed.run.answer).toBe('broken')
  expect(changed.run.cases).toMatchObject([{ check: 'method', answer: 'broken', old: false, failed: 2, tried: 2 }])
  expect(changed.report).toContain('Found      "Pickup"')
  expect(changed.report).toContain('Old build  "Courier"')
  expect(changed.report).toContain('old bug /traffic answered with status 500')

  const fixed = await app.check({ after: 'old', earlier: 'runs/' + changed.run.id })
  expect(fixed.run.cases).toMatchObject([{ check: 'method', answer: 'works', previous: { actual: 'Pickup' } }])
  const message = promises.delivery
  delivery.expectation.sources = [{ from: 'message', words: message }]
  const same = await app.check({ message, cases: [delivery], after: 'old' })
  for (const { run, lines } of [fixed, same]) {
    expect(run.gaps).toMatchObject([{ reason: 'no model' }])
    expect(run.cases).toMatchObject([{ check: 'method', answer: 'works' }])
    expect(run.oldBugs).toMatchObject([{ title: '/traffic answered with status 500', old: true }])
    expect(lines.join('\n')).not.toContain('Broken so far')
  }
})

test('a wait that opens a second page keeps a new failure at the same background URL', async () => {
  await using app = await parcels()
  const status = { as, role: 'heading' }
  const delivery = example('delivery', {
    ifBroken: 'The depot is missing', steps: [
      open('/depot'), { as, do: 'wait', reading: { ...status, path: '/station' }, is: 'Depot' },
    ],
    readings: { status }, checks: [{ id: 'status', reading: 'status', equals: 'Depot' }],
  })
  const { run } = await app.check({ cases: [delivery] })
  expect(run.answer).toBe('broken')
  expect(run.cases).toMatchObject([{ answer: 'broken', failed: 2, tried: 2, old: false }])
  for (const attempt of run.attempts.filter(a => a.build === 'after')) {
    // The app tried to look outside before, but only the comparison shows that this page worked on the old build.
    const failed = { place: '/weather?at=…', status: 502, background: { noRoute: true } }
    expect(attempt.failures).toMatchObject([{ ...failed, step: 1 }, { ...failed, step: 2 }])
  }
})

test('a covered action stops there, while an absent download is a repeatable failed check', async () => {
  await using app = await parcels()
  const locked = example('locked', {
    ifBroken: 'The coat is still open', steps: [open('/locked'), pack, print],
    readings: { list: { as, lines: true } }, checks: [{ id: 'pack', reading: 'list', says: 'Coat' }],
  })
  const missing = example('missing', {
    ifBroken: 'There is no receipt', steps: [open('/missing'), print],
    readings: receipt.recording.readings, checks: [{ id: 'file', reading: 'receipt', says: 'Coat' }],
  })
  const { run } = await app.check({ cases: [locked, missing] })
  expect(run.cases).toMatchObject([
    {
      answer: 'could not check', reason: 'does not fit', remedy: 'Record the action again on fresh data.',
      next: [{ ask: 'another recording' }],
    },
    { answer: 'broken', tried: 2, failed: 2 },
  ])
  const first = run.attempts.find(t => t.check === 'pack')!
  expect(first.steps).toHaveLength(2)
  expect(first.steps[1]!.result).toMatchObject({ outcome: 'not sent', blockedBy: expect.any(String) })
  expect(run.readings.filter(r => r.build === 'after')).toMatchObject([{ state: 'not there' }, { state: 'not there' }])
})

test('a repair asks for everybody missing from a saved case and its control', { timeout: 120_000 }, async () => {
  await using app = await parcels()
  const delivery = api('delivery', 'body', 'Courier')
  delivery.recording.steps.unshift({ ...open('/'), as: 'Porter' })
  delivery.recording.control = { as: { visitor: 'Clerk' } }
  const recipe = {
    image: 'node:24', start: ['node', 'app.mjs'], ready: 'Ready', people: { Porter: '/login', Clerk: '/login' }, environment: {}, startData: {},
  }
  const { run } = await app.check({ recipe, cases: [delivery] })
  expect(run.answer).toBe('broken')

  const fixed = await app.check({ earlier: 'runs/' + run.id, after: 'old', message: 'Use a courier again' })
  expect(fixed.run.answer).toBe('could not check')
  expect(fixed.run.attempts.map(t => t.purpose)).toEqual(['first', 'before'])
  expect(fixed.run.cases).toMatchObject([{ answer: 'could not check', reason: 'does not fit', next: [{ ask: 'another recording' }] }])
  expect(fixed.report).toContain(`
        Missing    Unknown person “Porter”
                   Unknown person “Clerk”
        You can    Add “Porter” and their sign-in path to recipe.people.
                   Add “Clerk” and their sign-in path to recipe.people.
`)
  expect(fixed.report).not.toContain('Repeat the case on fresh data.')
})

test('the failing snapshot supplies a control when the deciding request produces the value', async () => {
  await using app = await parcels()
  const { run } = await app.check({ cases: [api('delivery', 'body', 'Courier')] })
  expect(run.answer).toBe('broken')
  const { run: fixed } = await app.check({ earlier: 'runs/' + run.id, after: 'old', message: 'Use a courier again' })
  expect(fixed.cases).toMatchObject([{ answer: 'works', control: 'on the failing build', previous: { actual: 'Pickup' } }])
  expect(fixed.attempts.at(-1)).toMatchObject({ purpose: 'control', build: 'failing', failing: run.builds.after.hash })
  expect(fixed.readings.at(-1)).toMatchObject({ build: 'failing', state: 'read', value: '"Pickup"' })
})

test('expiry preserves a confirmed failure and lists untried cases even without a quoted promise', async () => {
  await using app = await parcels()
  const endless = (id: 'items' | 'hours') => example(id, {
    ifBroken: 'The job never ends', steps: [open('/'), { as, do: 'wait', row: '1', column: 'Receipt', is: 'Ready' }],
    readings: { list: { as, lines: true } }, checks: [{ id, reading: 'list', says: 'Ready' }],
  })
  const idea = endless('hours')
  idea.expectation.sources = []
  const { run, events, report } = await app.check({ cases: [api('delivery', 'body', 'Courier'), endless('items'), idea] }, 'Broken so far')
  expect(run).toMatchObject({ answer: 'broken', stop: 'out of time', elapsedMs: 600_000 })
  expect(run.gaps.filter(g => !g.expectation)).toMatchObject([{ reason: 'out of time' }])
  expect(run.cases).toMatchObject([{ answer: 'broken' }, { answer: 'could not check', reason: 'out of time' }])
  expect(events.at(-2)).toMatchObject({ kind: 'interrupted', reason: 'out of time' })
  expect(report).toContain(promises.items)
  expect(run.omissions).toEqual([promises.hours, 'how it looks'])
  expect(report).toContain(promises.hours)
})

test('a bad quotation leaves no reserved run or attempt', async () => {
  await using app = await parcels()
  const bad = structuredClone(receipt)
  bad.expectation.sources[0]!.words = 'The receipt is orange.'
  await expect(app.check({ cases: [bad] })).rejects.toThrow('Cannot verify the supplied expectations')
  expect(await readdir(join(app.root, 'runs'))).toEqual([])
})

test('a missing old control needs a readable surrounding section to establish that it is new', async () => {
  await using app = await parcels()
  const request = 'Label shows the tracking number.'
  function label(id: string, path: string): Asked['cases'][number] {
    return {
      expectation: { version: 1, id: promise(id), says: request, sources: [{ from: 'request', words: request }] },
      recording: {
        version: 1, expectation: promise(id), ifBroken: 'The tracking number never appears',
        steps: [open(path), { as, do: 'click', role: 'button', name: 'Label', in: { heading: 'Parcels' } }],
        readings: { status: { as, role: 'status' } }, checks: [{ id, reading: 'status', says: '1234' }],
      },
    }
  }
  const { run, report } = await app.check({ request, cases: [label('number', '/'), label('other', '/unavailable')], accessibility: 'error' })
  expect(run.cases).toMatchObject([
    { answer: 'broken', failed: 2, old: false },
    { answer: 'could not check', reason: 'does not fit' },
  ])
  const original = (check: string) =>
    run.attempts.find(t => t.purpose === 'before' && t.check === check)!.steps.at(-1)!.result
  expect(original('number')).toMatchObject({ outcome: 'not sent', absentUnder: 'Parcels' })
  expect(original('other')).not.toHaveProperty('absentUnder')
  expect(report).toContain('There is no matching button “Label”')
  expect(report).toContain('You can    Record the action again on fresh data.')
  expect(run.errors).toHaveLength(1)
  expect(report).toContain('Text is too pale — “Printing”')
  expect(report).not.toContain('“Address”')
  const gaps = run.gaps.filter(g => g.reason === 'cannot be read')
  expect(new Set(gaps.flatMap(g => g.untried))).toEqual(new Set(['Accessibility on /unavailable as visitor']))
})

test('a control without a section around it is new only where both builds have the same page open', async () => {
  await using app = await parcels()
  const request = 'Label shows the tracking number.'
  function label(id: string, ...before: Recording['steps']): Asked['cases'][number] {
    return {
      expectation: { version: 1, id: promise(id), says: request, sources: [{ from: 'request', words: request }] },
      recording: {
        version: 1, expectation: promise(id), ifBroken: 'The tracking number never appears',
        steps: [open('/'), ...before, { as, do: 'click', role: 'button', name: 'Label' }],
        readings: { status: { as, role: 'status' } }, checks: [{ id, reading: 'status', says: '1234' }],
      },
    }
  }
  const { run } = await app.check({ request, cases: [
    label('same'), label('refused', open('/unavailable')), label('moved', { as, do: 'click', role: 'link', name: 'Next' }),
  ] })
  expect(run.cases).toMatchObject([
    { answer: 'broken', failed: 2, old: false },
    { answer: 'could not check', reason: 'does not fit' },
    { answer: 'could not check', reason: 'does not fit' },
  ])
})

test('an option that only the new build offers is new where the old page shows the other options', async () => {
  await using app = await parcels()
  const request = 'A parcel can go by bike, and the label says so.'
  function bike(id: string, path: string, check: object): Asked['cases'][number] {
    return {
      expectation: { version: 1, id: promise(id), says: request, sources: [{ from: 'request', words: request }] },
      recording: {
        version: 1, expectation: promise(id), ifBroken: 'The label never mentions the bike',
        steps: [open(path), { ...courier, do: 'choose', option: 'Bike', deciding: true }],
        readings: { chosen: courier, label: { as, role: 'status' } }, checks: [{ id, ...check } as Recording['checks'][number]],
      },
    }
  }
  const label = { reading: 'label', says: 'Bike' }
  const { run } = await app.check({ request, cases: [
    bike('new', '/', label), bike('other', '/unavailable', label),
    bike('chosen', '/unavailable', { reading: 'chosen', equals: 'Bike' }),
  ] })
  expect(run.cases).toMatchObject([
    { answer: 'broken', failed: 2, old: false },
    { answer: 'could not check', reason: 'does not fit' },
    { answer: 'works', control: 'without the deciding step', before: [] },
  ])
  const original = (check: string) =>
    run.attempts.find(t => t.purpose === 'before' && t.check === check)!.steps.at(-1)!.result
  expect(original('new')).toMatchObject({ outcome: 'not sent', absentUnder: 'Courier' })
  expect(original('chosen')).not.toHaveProperty('absentUnder')
})

test('a renamed option does not turn an old fault into a regression unless the change promises that it works', async () => {
  await using app = await parcels()
  const price = (option: string, id = 'price') => example('express', {
    ifBroken: 'The price of express delivery is missing',
    steps: [open('/'), { ...courier, do: 'choose', option, deciding: true }],
    readings: { label: { as, role: 'status' } }, checks: [{ id, reading: 'label', says: '$5' }],
  })
  const message = 'Priority delivery costs $5.'
  const promised = price('Priority', 'promised')
  promised.expectation = { version: 1, id: promise('promised'), says: message, sources: [{ from: 'message', words: message }] }
  promised.recording.expectation = promise('promised')
  const renamed = await app.check({ message, cases: [price('Priority'), promised] })
  expect(renamed.run.cases).toMatchObject([
    { check: 'price', answer: 'could not check', reason: 'does not fit', details: 'No option has the label or value “Priority”.' },
    { check: 'promised', answer: 'broken', failed: 2 },
  ])
  expect(JSON.stringify([renamed.run, renamed.events])).not.toContain('rush')
  const matched = await app.check({ cases: [price('rush')] })
  expect(matched.run.oldBugs).toMatchObject([{ check: 'price', failed: 2, old: true }])
})

test('a crash on a new option or before it is a regression, but on a renamed one the old build may crash too', async () => {
  await using app = await parcels()
  const crash = (id: keyof typeof promises, path: string, option: string) => example(id, {
    ifBroken: 'The parcel is not sent', steps: [open(path), open('/send'), { ...courier, do: 'choose', option, deciding: true }],
    readings: { label: { as, role: 'status' } }, checks: [{ id, reading: 'label', equals: '' }],
  })
  const { run } = await app.check({ cases: [crash('delivery', '/', 'Bike'), crash('express', '/', 'Priority'), crash('rate', '/rate', 'Bike')] })
  expect(run.cases).toMatchObject([
    { check: 'delivery', answer: 'broken', failed: 2, old: false },
    { check: 'express', answer: 'could not check', reason: 'does not fit' },
    { check: 'rate', answer: 'broken', failed: 2, old: false },
  ])
})

test('an error that only the control meets is new, unless an option there has just got another name', { timeout: 120_000 }, async () => {
  await using app = await parcels()
  const coat = example('locked', {
    ifBroken: 'The coat stays unpacked',
    steps: [{ as, do: 'request', method: 'POST', path: '/pack', deciding: true }, { as, do: 'request', method: 'GET', path: '/coat', result: 'coat' }],
    readings: { coat: { as, result: 'coat', field: 'body' } }, checks: [{ id: 'packed', reading: 'coat', equals: 'true', kind: 'boolean' }],
  })
  const compared = (id: keyof typeof promises, option: string) => example(id, {
    ifBroken: 'The parcel goes by another way', steps: [open('/send'), { ...pack, deciding: undefined }],
    control: { number: 2, step: { ...courier, do: 'choose', option } },
    readings: { chosen: courier }, checks: [{ id, reading: 'chosen', equals: 'Van' }],
  })
  const { run, report } = await app.check({ cases: [coat, compared('delivery', 'Bike'), compared('express', 'Priority')] })
  const title = '/coat answered with status 502'
  expect(run.cases).toMatchObject([
    { check: 'packed', answer: 'broken', title, failed: 2, tried: 2, old: false },
    { check: 'delivery', answer: 'broken', title: 'The app stopped with exit code 1', failed: 2, old: false },
    { check: 'express', answer: 'could not check', reason: 'does not fit' },
  ])
  const played = run.attempts.filter(t => t.check === 'packed').map(t => [t.purpose, t.build, t.steps.map(s => s.number)])
  expect(played.slice(0, 2)).toEqual([['first', 'after', [1, 2]], ['before', 'before', [1, 2]]])
  expect(played.slice(2).toSorted()).toEqual([
    ['control', 'after', [2]], ['control', 'after', [2]], ['control', 'before', [2]], ['control', 'before', [2]],
  ])
  expect(report).toContain('Seen       2 of 2 times without the deciding step')
  const { run: fixed } = await app.check({ earlier: 'runs/' + run.id, after: 'old', message: 'Open the coat again' })
  expect(fixed.cases.find(c => c.check === 'packed')).toMatchObject({ answer: 'works', control: 'without the deciding step', previous: { crashTitle: title } })
})

test('a page that opened before and is refused now is broken, unless the old build refuses it too', async () => {
  await using app = await parcels()
  const request = 'The page lists the jobs.'
  const jobs = { as, column: 'Job' }
  function listed(id: string, recording: Pick<Recording, 'steps'>, reading: Recording['readings'][string]): Asked['cases'][number] {
    return {
      expectation: { version: 1, id: promise(id), says: request, sources: [{ from: 'request', words: request }] },
      recording: { ...recording, version: 1, expectation: promise(id), ifBroken: 'The jobs are gone', readings: { jobs: reading }, checks: [{ id, reading: 'jobs', equals: ['1'] }] },
    }
  }
  const { run, report } = await app.check({ before: 'new', after: 'old', request, cases: [
    listed('opened', { steps: [open('/unavailable')] }, jobs),
    listed('read', { steps: [] }, { ...jobs, path: '/unavailable' }),
    listed('both', { steps: [open('/retry')] }, jobs),
  ] })
  expect(run.cases).toMatchObject([
    { answer: 'broken', old: false, failed: 2, picture: expect.any(String) },
    { answer: 'broken', old: false, failed: 2, picture: expect.any(String) },
    { answer: 'could not check', reason: 'cannot be read' },
  ])
  expect(report).toMatch(/Found +The page answered with HTTP 404\./)
})
