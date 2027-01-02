import { once } from 'node:events'
import { mkdir, mkdtempDisposable, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AppRead, AppStep } from '@vostride/protocol/cases'
import { codes, handle } from '@vostride/protocol/talk'
import { acting, begin, end, look, prepare, read, step, type Begin } from '@vostride/protocol/worker'
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest'
import { library, start } from '../../../tests/worker-app.ts'

const server = String.raw`
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { setTimeout } from 'node:timers/promises'

const entered = new Map()
const pages = new Map()
const writes = new Map()
const labels = new Map()
let hovering
const album = name => '<h1>' + name + '</h1><button onclick="add()">Add</button>' +
  '<p role="status">Empty</p><table><tr><th>Print</th></tr><tr><td>Sample</td></tr></table>' +
  '<script>async function add() {' +
  'const response = await fetch("/add?set=two#top", {method:"POST", body:"paper=matte"});' +
  'const label = await response.text();document.querySelector("p").textContent = label;' +
  'document.querySelector("table").insertRow().insertCell().textContent = label}</script>'

const site = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://library')
  const path = url.pathname
  const name = request.headers.cookie?.slice(7) ?? 'Guest'
  response.setHeader('Content-Type', 'text/html; charset=utf-8')
  if (path.startsWith('/enter/')) {
    const who = path.slice(7)
    response.setHeader('Set-Cookie', 'reader=' + who + '; Path=/; HttpOnly')
    if (!url.searchParams.has('both')) return response.end('<h1>Welcome</h1>')
    entered.set(who, response)
    if (entered.size === 2) for (const r of entered.values()) r.end('<h1>Welcome</h1>')
    return
  }
  if (path === '/denied') return response.writeHead(403).end('Denied')
  if (path === '/album') {
    pages.set(name, response)
    if (pages.size === 2) for (const [who, r] of pages) r.end(album(who))
    return
  }
  if (path === '/add') {
    writes.set(name, response)
    if (writes.size === 2) writes.get('Jae').writeHead(409).end('Already added by Lou')
    return
  }
  if (path === '/release') writes.get('Lou').end('Lou print')
  if (path === '/labels') return response.end('<label>Caption<input oninput="save()"></label><button onclick="preview()">Mark</button>' +
    '<table><tr><th>Print</th><th>Stage</th></tr><tr><td>Sample</td><td>New</td></tr></table>' +
    '<script>let typed;function save() {clearTimeout(typed);typed = setTimeout(() => fetch("/caption", {method:"PUT"}), 300)}' +
    'function preview() {fetch("/preview");fetch("/usage", {method:"POST", headers:{"Next-Action":"60b7e2"}, body:"mark"});' +
    'fetch("/graph", {method:"POST", body:JSON.stringify({query:"{ stages { name } }"})});setTimeout(mark, 550)}' +
    'async function mark() {const reply = await fetch("/label", {method:"POST", body:JSON.stringify({query:"mutation { mark { stage } }"})});' +
    'const row = document.querySelector("table").insertRow();row.insertCell().textContent = await reply.text();' +
    'row.insertCell().textContent = "Added"}</script>')
  if (path === '/label') {
    labels.set(name, response)
    if (labels.size === 2) {
      await setTimeout(16000)
      for (const [who, r] of labels) r.end(who + ' proof')
    }
    return
  }
  if (path === '/slow') return
  if (path === '/hover') { hovering = response; return }
  if (path === '/continue') hovering.end('Go')
  if (path === '/missing') return request.socket.destroy()
  if (path === '/move') return response.writeHead(307, { Location: '/moved' }).end()
  if (path === '/other') return response.end('<script>const channel = new BroadcastChannel("copies");' +
    'channel.onmessage = () => fetch("/copy", {method:"POST"})</script>')
  if (path === '/panel') return response.end('<script>onmessage = () => fetch("/frame", {method:"POST"})</script>')
  if (path === '/prints') return response.end('<iframe src="/panel"></iframe><p role="status">Closed</p>' +
    '<button onmouseover="preview()" onclick="send()">Copy</button><button onclick="save()">Save</button><button disabled>Remove</button>' +
    '<form method="post" action="/move"><button>Move</button></form>' +
    '<script>const socket = new WebSocket("ws://" + location.host + "/channel");' +
    'socket.onopen = () => document.querySelector("p").textContent = "Ready";' +
    'const channel = new BroadcastChannel("copies");' +
    'async function preview() {await fetch("/hover");await fetch("/pulse", {method:"POST"})}' +
    'function send() {channel.postMessage("copy");frames[0].postMessage("frame","*");socket.send("private message")}' +
    'async function save() {await fetch("/move", {method:"POST", body:"unshared"});' +
    'await fetch("/changes?after=2", {method:"PATCH"});await fetch("/check");await fetch(location.origin + "//sizes?like=\\\\d");' +
    'navigator.sendBeacon("/stats","event");fetch("https://other.test/no").catch(()=>{})}</script>')
  response.end('<h1>' + name + '</h1>')
})
site.on('upgrade', (request, socket) => {
  const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
  socket.resume().on('end', () => socket.end())
})
site.listen(8080, '127.0.0.1', () => console.log('Library open'))`

let app: Awaited<ReturnType<typeof library>>
beforeAll(async () => { app = await library(server) }, 60_000)
beforeEach(() => { app.exchanges.clear() })
afterAll(async () => { await app?.close() })

const temp = () => mkdtempDisposable(join(tmpdir(), 'prints-'))
const open = (as: string, path: string) => ({ as, do: 'open', path } as const)
const click = (name: string) => ({ as: 'Lou', do: 'click', role: 'button', name } as const)
const get = (as: string, path: string) => ({ as, do: 'request', method: 'GET', path } as const)
const paths = () => app.exchanges.values().map(e => e.path).toArray()

async function visit(worker: ReturnType<typeof start>, root: string, attempt = 'first', people: Begin['people'] = app.people) {
  const folder = join(root, attempt)
  await mkdir(folder)
  await worker.call(begin, { attempt: { id: attempt, purpose: 'look' }, build: 'after', address: app.address, people, folder })
  return {
    folder,
    prepare: () => worker.call(prepare, { attempt, people: ['Lou', 'Jae'] }),
    act: (action: AppStep, timed?: true, signal?: AbortSignal) => worker.call(step, { attempt, step: action, timed }, signal),
    read: (reading: AppRead) => worker.call(read, { attempt, reading, id: crypto.randomUUID() }),
    look: (as: string) => worker.call(look, { attempt, as }),
    end: () => worker.call(end, { attempt }),
  }
}

test('both sign-ins, first pages and writes meet with separate cookies, and the second writer finishes first', async () => {
  await using root = await temp()
  const inputs: string[] = []
  await using worker = start([handle(acting, ({ as }) => {
    inputs.push(as)
    return {}
  })])
  const { Lou, Jae } = app.people
  const trial = await visit(worker, root.path, 'first', {
    Lou: { ...Lou, signIn: '/enter/Lou?both' }, Jae: { ...Jae, signIn: '/enter/Jae?both' },
  })
  await trial.prepare()
  await trial.prepare()
  expect(paths().toSorted()).toEqual(['/enter/Jae?both', '/enter/Lou?both'])
  expect(app.exchanges.values().every(e => e.status === 200)).toBe(true)
  expect(inputs).toEqual([])
  const opened = await Promise.all(['Lou', 'Jae'].map(as => trial.act(open(as, '/album'), true)))
  for (const [i, as] of ['Lou', 'Jae'].entries()) {
    expect(opened[i]).toMatchObject({
      outcome: 'done', sent: [{ method: 'GET', path: '/album', kind: 'document' }], scan: { as, state: 'complete', path: '/album' },
    })
    expect(await trial.read({ as, role: 'heading' })).toMatchObject({ value: JSON.stringify(as) })
  }

  const first = trial.act({ ...click('Add'), makes: { name: 'print', key: 'Print', where: {} }, result: 'page', deciding: true }, true)
  const status = trial.read({ as: 'Lou', role: 'status' })
  const view = trial.look('Lou')
  const later = trial.act(get('Lou', '/after'))
  const second = await trial.act({ as: 'Jae', do: 'request', method: 'PATCH', path: '/add?set=two#form', result: 'api' }, true)
  expect(second).toMatchObject({ outcome: 'done', status: 409, sent: [{ method: 'PATCH', path: '/add?set=two', kind: 'request' }] })
  expect(paths()).not.toContain('/after')
  await expect(trial.act({ ...get('Jae', '/duplicate'), result: 'page' })).rejects.toMatchObject({ code: codes.failed })
  await expect(trial.act({ ...click('Add'), as: 'Jae', makes: { name: 'print', key: 'Print', where: {} } }))
    .rejects.toMatchObject({ code: codes.failed })
  expect(paths()).not.toContain('/duplicate')
  expect(await trial.read({ as: 'Jae', result: 'api', field: 'body' })).toMatchObject({ value: '"Already added by Lou"' })
  await trial.act(get('Jae', '/release'))
  const saved = await first
  expect(saved).toMatchObject({
    outcome: 'done', made: { print: 'Lou print' }, sent: [{ method: 'POST', path: '/add?set=two', kind: 'write' }],
    scan: { as: 'Lou', state: 'complete', path: '/album' },
  })
  expect(await status).toMatchObject({ value: '"Lou print"' })
  expect((await view).text).toContain('Lou print')
  expect(await later).not.toHaveProperty('sent')
  expect(await trial.read({ as: 'Lou', result: 'page', field: 'loaded' })).toMatchObject({ value: 'false', kept: saved.kept })
  await expect(trial.read({ as: 'Lou', result: 'api', field: 'body' })).rejects.toMatchObject({ code: codes.failed })
  expect(inputs.toSorted()).toEqual(['Jae', 'Jae', 'Lou', 'Lou'])
  const files = [...saved.kept!, ...second.kept!, ...(await status).kept!]
  expect(new Set(files).size).toBe(files.length)
  await trial.end()
  expect(await readFile(join(trial.folder, second.kept![0]!), 'utf8')).toBe('Already added by Lou')
  expect((await readFile(join(trial.folder, saved.kept![0]!))).subarray(1, 4).toString()).toBe('PNG')
})

test('two slow submissions keep separate private inputs, named results, saved rows, pictures and scans', async () => {
  await using root = await temp()
  await using worker = start([handle(acting, () => ({}))])
  const trial = await visit(worker, root.path, 'labels', { Lou: app.people.Lou, Jae: { ...app.people.Jae, javaScript: true } })
  const people = ['Lou', 'Jae']
  await trial.prepare()
  await Promise.all(people.map(as => trial.act(open(as, '/labels'), true)))
  const replies = await Promise.all(people.map(as => worker.call(step, {
    attempt: 'labels', timed: true, privateInput: as === 'Lou' ? 'withheld' : undefined,
    step: { as, do: 'type', role: 'textbox', name: 'Caption', text: 'Water lilies' },
  })))
  // The page saves a caption only once nobody has typed for a moment.
  for (const reply of replies) expect(reply.sent).toEqual([{ method: 'PUT', path: '/caption', kind: 'write' }])
  expect(replies[0]).not.toHaveProperty('visibleInput')
  expect(replies[1]).toHaveProperty('visibleInput', true)
  expect((await trial.look('Lou')).text).not.toContain('Water lilies')
  expect((await trial.look('Jae')).text).toContain('Water lilies')

  const pictures = await Promise.all(people.map(async as => {
    const result = 'marked-' + as
    const name = 'print-' + as
    const row = as + ' proof'
    const marked = await trial.act({ ...click('Mark'), as, result, deciding: true, makes: { name, key: 'Print', where: {} } }, true)
    // The preview, a report and a GraphQL question leave at once, but the page waits for a pause before saving the mark.
    expect(marked).toMatchObject({
      outcome: 'done', made: { [name]: row }, scan: { as, state: 'complete' },
      sent: [
        { method: 'GET', path: '/preview', kind: 'request' }, { method: 'POST', path: '/usage', kind: 'write', name: '60b7e2' },
        { method: 'POST', path: '/label', kind: 'write', name: '/mark' },
      ],
    })
    expect(await trial.read({ as, result, field: 'loaded' })).toMatchObject({ value: 'false', kept: marked.kept })
    expect(await trial.act({ as, do: 'wait', row, column: 'Stage', is: 'Added' })).toMatchObject({ outcome: 'done' })
    return marked.kept![0]!
  }))
  expect(new Set(pictures).size).toBe(2)
  await trial.end()
  for (const file of pictures) expect((await readFile(join(trial.folder, file))).subarray(-8, -4).toString()).toBe('IEND')
})

test('only the input in the chosen tab supplies candidates, and only a sent frame counts as live', async () => {
  await using root = await temp()
  let preview = false
  const inputs: string[] = []
  await using worker = start([handle(acting, async ({ attempt, as }) => {
    inputs.push(as)
    if (preview) {
      // The hover has already asked for a preview. Let it make a second request before acknowledging the click.
      await expect.poll(paths).toContain('/hover')
      await worker.call(step, { attempt, step: get('visitor', '/continue') })
      await expect.poll(paths).toContain('/pulse')
      expect(paths()).not.toContain('/copy')
    }
    return {}
  })])
  const trial = await visit(worker, root.path)
  await trial.prepare()
  await trial.act({ ...open('Lou', '/other'), tab: 'background' })
  const opened = await trial.act(open('Lou', '/prints#top'), true)
  expect(opened.sent).toEqual([{ method: 'GET', path: '/prints', kind: 'document' }])
  expect(opened.live).toBeUndefined()
  const ready = await trial.act({ as: 'Lou', do: 'wait', reading: { as: 'Lou', role: 'status' }, is: 'Ready' })
  expect(ready.outcome).toBe('done')
  expect(await trial.act(click('Remove'), true)).toMatchObject({ outcome: 'not sent', sent: [] })
  expect(inputs).toEqual(['Lou'])
  preview = true
  const copied = await trial.act(click('Copy'), true)
  preview = false
  expect(copied).toMatchObject({ outcome: 'done', sent: [], live: true })
  expect(JSON.stringify(copied)).not.toContain('private message')
  await expect.poll(paths).toEqual(expect.arrayContaining(['/copy', '/frame']))
  const saved = await trial.act(click('Save'), true)
  expect(saved.sent).toEqual([
    { method: 'POST', path: '/move', kind: 'write' },
    { method: 'PATCH', path: '/changes?after=2', kind: 'write' },
    { method: 'GET', path: '/check', kind: 'request' },
    { method: 'GET', path: String.raw`//sizes?like=\d`, kind: 'request' },
  ])
  expect(paths()).toEqual(expect.arrayContaining(['/stats', '/moved']))
  expect(saved.live).toBeUndefined()
  expect(JSON.stringify(saved)).not.toContain('unshared')
  const moved = await trial.act(click('Move'), true)
  expect(moved.sent).toEqual([{ method: 'POST', path: '/move', kind: 'document' }])
  expect(moved.after?.path).toBe('/moved')
  expect(inputs).toEqual(['Lou', 'Lou', 'Lou', 'Lou'])
  await trial.end()
})

test('invalid people do not sign in and a refused sign-in stops both queued actions', async () => {
  await using root = await temp()
  const inputs: string[] = []
  await using worker = start([handle(acting, ({ as }) => {
    inputs.push(as)
    return {}
  })])
  const trial = await visit(worker, root.path, 'first', { ...app.people, Jae: { ...app.people.Jae, signIn: '/denied' } })
  await expect(worker.call(prepare, { attempt: 'first', people: ['Lou', 'Lou'] })).rejects.toMatchObject({ code: codes.wrongParams })
  await expect(worker.call(prepare, { attempt: 'first', people: ['Lou', 'missing'] })).rejects.toMatchObject({ code: codes.failed })
  expect(paths()).toEqual([])
  const results = await Promise.allSettled([
    trial.prepare(), trial.act(open('Lou', '/never'), true), trial.act(get('Jae', '/never'), true),
  ])
  for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: { code: codes.failed } })
  await trial.end()
  expect(paths()).toContain('/denied')
  expect(paths()).not.toContain('/never')
  expect(inputs).toEqual([])
  expect(await readdir(trial.folder)).toEqual([])
})

test('a failed acknowledgement sends no action, and a lost direct reply still identifies the request', async () => {
  await using root = await temp()
  let refuse = true
  await using worker = start([handle(acting, () => {
    if (refuse) throw new Error('Meeting ended')
    return {}
  })])
  const trial = await visit(worker, root.path)
  await trial.prepare()
  await expect(trial.act(open('Lou', '/never'), true)).rejects.toMatchObject({ code: codes.failed })
  await expect(trial.act(get('Jae', '/never'), true)).rejects.toMatchObject({ code: codes.failed })
  expect(paths()).not.toContain('/never')
  refuse = false
  const lost = await trial.act({ as: 'Lou', do: 'request', path: '/missing?size=a b#part', method: 'POST', body: 'paper' }, true)
  expect(lost).toMatchObject({ outcome: 'unknown', sent: [{ method: 'POST', path: '/missing?size=a%20b', kind: 'request' }] })
  expect(paths()).toContain('/missing?size=a%20b')
  expect(JSON.stringify(lost)).not.toContain('paper')
})

test.each(['cancel', 'queued', 'end', 'EOF'])('%s drains an unfinished request, a waiting acknowledgement and queued work', async how => {
  await using root = await temp()
  const waiting = Promise.withResolvers<void>()
  const interrupted = Promise.withResolvers<void>()
  await using worker = start([handle(acting, async ({ attempt, as }, { signal }) => {
    if (attempt === 'first' && as === 'Jae') {
      waiting.resolve()
      await once(signal, 'abort')
      interrupted.resolve()
    }
    return {}
  })])
  const trial = await visit(worker, root.path)
  const independent = await visit(worker, root.path, 'second')
  await trial.prepare()
  const cancel = new AbortController()
  const queued = how === 'queued'
  const results = Promise.allSettled([
    trial.act(queued ? get('Lou', '/slow') : open('Lou', '/slow'), true),
    trial.act(get('Jae', '/never'), true, queued ? undefined : cancel.signal),
    trial.act(get('Lou', '/never'), undefined, queued ? cancel.signal : undefined),
    trial.read({ as: 'Jae', path: '/never', role: 'heading' }), trial.look('Lou'),
  ])
  await waiting.promise
  await expect.poll(paths).toContain('/slow')
  const page = app.exchanges.values().find(e => e.path === '/slow')!
  expect((await independent.act(open('Jae', '/separate'), true)).outcome).toBe('done')
  expect(page.ended).toBeUndefined()
  if (how === 'EOF') await worker.close()
  else if (how === 'end') await trial.end()
  else cancel.abort()
  await Promise.all([page.settled, interrupted.promise, results])
  if (how !== 'EOF') {
    if (how !== 'end') await trial.end()
    await expect(trial.look('Lou')).rejects.toMatchObject({ code: codes.failed })
    expect((await independent.look('Jae')).text).toContain('Jae')
    await independent.end()
  }
  for (const [i, result] of (await results).entries()) {
    const cancelled = (how === 'cancel' && i === 1) || (queued && i === 2)
    const code = how === 'EOF' ? codes.closed : cancelled ? codes.cancelled : codes.failed
    expect(result).toMatchObject({ status: 'rejected', reason: { code } })
  }
  expect(paths()).not.toContain('/never')
  expect(await readdir(trial.folder)).toEqual([])
})
