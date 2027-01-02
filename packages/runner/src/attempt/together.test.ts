import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { Recipe } from '@vostride/protocol/base'
import type { Step } from '@vostride/protocol/cases'
import type { Order } from '@vostride/protocol/facts'
import { expect, test } from 'vitest'
import { openAttempt } from '../attempt.ts'
import { elapsedMs } from '../clock.ts'
import { docker, findImage } from '../rooms/docker.ts'
import { startRun } from '../store.ts'
import { startWorker } from '../worker.ts'

// Each page has one button. What the click does is what differs.
const server = `
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { setTimeout } from 'node:timers/promises'
const save = "send('/borrow', 'camera')"
const notify = "new BroadcastChannel('news').postMessage('borrow'); "
const clicks = {
  '/': save,
  '/member': "if (document.cookie.includes('as=ida')) await send('/rpc', 'address'); await send('/borrow?item=' + crypto.randomUUID(), 'lens')",
  '/graph': "await send('/rpc', JSON.stringify({ query: 'mutation { saveAddress }' })); await send('/rpc', JSON.stringify({ query: 'mutation { borrow }' }))",
  '/persisted': "await send('/rpc', JSON.stringify({ operationName: 'Loan', extensions: { persistedQuery: { sha256Hash: 'abc' } } })); await send('/rpc', JSON.stringify({ query: 'mutation Loan { borrow }' }))",
  '/refresh': "await send('/rpc', 'borrow'); await send('/rpc', 'list'); setTimeout(() => send('/rpc', 'list'), 1100)",
  '/live': notify + "socket.send('borrow')",
  '/still': notify + "document.querySelector('p').textContent = 'Soon'",
  '/crash': "send('/crash')",
}
const log = []
const app = createServer(async (request, reply) => {
  const { pathname, searchParams } = new URL(request.url, 'http://studio')
  const who = /as=(\\w+)/.exec(request.headers.cookie ?? '')?.[1]
  let sent = ''
  for await (const part of request) sent += part
  if (pathname === '/log') return reply.end(log.join(', '))
  if (pathname === '/as') {
    await setTimeout(300)
    return reply.writeHead(303, { 'Set-Cookie': 'as=' + searchParams.get('name') + '; Path=/', Location: '/' }).end()
  }
  if (pathname === '/closed') return reply.writeHead(403).end('Closed')
  if (pathname === '/pending') return
  log.push(who + ' ' + request.method + ' ' + pathname)
  const page = (html, status = 200) => reply.writeHead(status, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    .end('<!doctype html><html lang="en"><title>Studio</title><main><h1>Camera</h1><p role="status">Free</p>' + html + '</main></html>')
  if (pathname === '/borrow' && process.env.BANK) {
    const paid = await fetch(process.env.BANK, { method: 'POST', signal: AbortSignal.timeout(1500) }).then(r => r.ok, () => false)
    return reply.writeHead(paid ? 200 : 502).end(paid ? 'Borrowed' : 'No answer from the bank')
  }
  if (pathname === '/borrow' && sent === 'camera') {
    if (who === 'per') return reply.writeHead(409).end('Already on loan')
    await setTimeout(500)
    return reply.writeHead(503).end('Try later')
  }
  // A draft has no answer yet when its form leaves.
  if (pathname === '/borrow') await setTimeout(300)
  if (pathname === '/borrow' || pathname === '/rpc') return reply.end('Kept')
  if (pathname === '/crash' && request.method === 'POST') process.exit(1)
  // Repeated writes on load can keep this tab waiting forever before either person clicks.
  if (pathname === '/news') return page('<script>new BroadcastChannel("news").onmessage = () => fetch("/borrow", { method: "POST", body: "news" })</script>')
  if (pathname === '/list') return page('<form action="/list"><button>Borrow</button></form>')
  if (pathname === '/draft') return page('<form method="post" action="/borrow"><label>Note <input name="note"></label><button>Borrow</button></form>' +
    '<script>document.querySelector("input").onblur = e => fetch("/borrow", { method: "POST", body: e.target.value })</script>')
  page('<button>Borrow</button><script>async function send(path, body) {' +
    'const reply = await fetch(path, { method: "POST", body }); document.querySelector("p").textContent = await reply.text() }' +
    (pathname === '/live' ? 'const socket = new WebSocket("ws://" + location.host);' +
      'socket.onopen = () => { document.querySelector("p").textContent = "Open" };' : '') +
    'document.querySelector("button").onclick = async () => { ' + clicks[pathname] + ' }</script>')
})
app.on('upgrade', (request, socket) => {
  const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n')
  socket.resume().on('end', () => socket.end())
})
app.listen(8080, () => console.log('Open'))
`

async function studio(bank?: string) {
  await using opened = new AsyncDisposableStack()
  const { path } = opened.use(await mkdtempDisposable(join(tmpdir(), 'studio-')))
  const extensions = join(path, 'old/.vostride/extensions')
  await mkdir(extensions, { recursive: true })
  await mkdir(join(path, 'new'))
  await writeFile(join(path, 'new/server.mjs'), server)
  if (bank) await writeFile(join(extensions, 'bank.ts'), bank)
  const recipe = Recipe.parse({
    image: 'node:24', start: ['node', 'server.mjs'], ready: 'Open', people: { Ida: '/as?name=ida', Per: '/as?name=per', Kim: '/closed' },
    ...(bank && { environment: { BANK: 'http://{bank.host}:{bank.port}' } }),
  })
  const input = JSON.stringify({ version: 1, before: 'old', after: 'new', recipe, message: 'Lend the camera' })
  const { signal } = new AbortController()
  const run = await startRun(path, input, { before: join(path, 'old'), after: join(path, 'new') }, signal)
  const image = await findImage(recipe.image, signal, () => {})
  const worker = opened.use(startWorker(signal))
  const resources = opened.move()
  return {
    visit: (competing?: Map<string, Set<string>>) => openAttempt({ run, image, worker, signal, purpose: 'look', build: 'after', seed: undefined, competing }),
    journal: () => readFile(join(run.folder, 'events.jsonl'), 'utf8'),
    containers: () => docker(['ps', '--all', '--quiet', '--filter', 'label=vostride.run=' + run.folder]),
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  }
}

type Action = Extract<Step, { do: 'open' | 'click' }> extends infer S ? S extends { as: string } ? Omit<S, 'as' | 'when'> : never : never
type Visit = Awaited<ReturnType<typeof openAttempt>>
const both = (action: Action) => [{ step: { as: 'Ida', ...action } }, { step: { as: 'Per', ...action, when: 'at the same moment' } }] as { step: Step }[]
const click = both({ do: 'click', role: 'button', name: 'Borrow' })

async function log(visit: Visit) {
  await visit.step({ as: 'visitor', do: 'request', method: 'GET', path: '/log', result: 'log' })
  const reading = await visit.read({ as: 'visitor', result: 'log', field: 'body' })
  return reading?.state === 'read' ? JSON.parse(reading.value).split(', ') as string[] : []
}

test.for<Order>(['forward', 'reverse'])('both keep their own step, picture, page check and failure, with the requests in %s order', async order => {
  await using app = await studio()
  await using visit = await app.visit()
  // A sign-in also leads to /, and must not pass for the visit.
  const opened = await visit.group(both({ do: 'open', path: '/' }), undefined, order)
  expect(opened).toMatchObject([{ number: 1 }, { number: 2, timing: order }])
  const first = order === 'forward' ? 'ida' : 'per'
  const second = order === 'forward' ? 'per' : 'ida'
  expect((await log(visit)).slice(-2)).toEqual([first + ' GET /', second + ' GET /'])

  // Per’s refusal arrives half a second before Ida’s error.
  const played = await visit.group(click, undefined, order)
  expect(played).toMatchObject([{ number: 4, result: { outcome: 'done' } }, { number: 5, result: { outcome: 'done' }, timing: order }])
  const [ida, per] = played!.map(s => s.result)
  expect(ida).toMatchObject({ scan: { as: 'Ida', step: 4 }, kept: [expect.stringMatching(/\.png$/)] })
  expect(per).toMatchObject({ scan: { as: 'Per', step: 5 }, kept: [expect.stringMatching(/\.png$/)] })
  expect(per!.kept).not.toEqual(ida!.kept)
  expect(visit.trace.steps.map(s => s.number)).toEqual([1, 2, 3, 4, 5])
  expect(visit.trace.failures).toMatchObject([{ step: 4, kind: 'response', status: 503, place: '/borrow', kept: ida!.kept }])
  expect(played![0]).not.toHaveProperty('timing')
  expect(await app.journal()).not.toMatch(/"(sent|live)":/)
})

test('a fresh attempt can pair the loans after one person saves an address', async () => {
  await using app = await studio()
  const competing = new Map<string, Set<string>>()
  async function borrow() {
    await using visit = await app.visit(competing)
    await visit.group(both({ do: 'open', path: '/member' }))
    const result = (await visit.group(click))!.at(-1)!
    return { result, posts: (await log(visit)).filter(line => line.includes(' POST ')) }
  }
  expect(await borrow()).toMatchObject({
    result: { missed: { remedy: expect.stringContaining('request step') } },
    posts: ['ida POST /rpc', 'per POST /borrow', 'ida POST /borrow'],
  })
  expect(await borrow()).toMatchObject({
    result: { timing: 'forward' },
    posts: ['ida POST /rpc', 'ida POST /borrow', 'per POST /borrow'],
  })
  expect(await app.journal()).not.toContain('?item=')
})

test.each([
  ['/graph', 1, { query: 'mutation { borrow }' }],
  // The second miss shows that the two hashes went together and only the page had to send its full text.
  ['/persisted', 2, { operationName: 'Loan', extensions: { persistedQuery: { sha256Hash: 'def' } } }],
] as const)('a GraphQL request step meets the mutation after the first POST on %s', async (path, misses, body) => {
  await using app = await studio()
  const competing = new Map<string, Set<string>>()
  const request = { as: 'Per', do: 'request', method: 'POST', path: '/rpc', body, when: 'at the same moment' } as const
  async function borrow() {
    await using visit = await app.visit(competing)
    await visit.step({ as: 'Ida', do: 'open', path })
    const result = (await visit.group([click[0]!, { step: request }]))!.at(-1)!
    return { result, posts: (await log(visit)).filter(line => line.includes(' POST ')) }
  }
  for (let i = 0; i < misses; i++) {
    expect(await borrow()).toMatchObject({ result: { missed: {} }, posts: ['ida POST /rpc', 'per POST /rpc', 'ida POST /rpc'] })
  }
  expect(await borrow()).toMatchObject({ result: { timing: 'forward' }, posts: ['ida POST /rpc', 'ida POST /rpc', 'per POST /rpc'] })
  expect(await app.journal()).not.toContain('saveAddress')
})

test('if one of the two can’t sign in, neither acts', async () => {
  await using app = await studio()
  await using visit = await app.visit()
  const played = await visit.group([{ step: { as: 'Ida', do: 'open', path: '/still' } }, { step: { as: 'Kim', do: 'open', path: '/still', when: 'at the same moment' } }])
  expect(played).toMatchObject([{ number: 1, result: { outcome: 'unknown' } }])
})

test('a click that follows its own answer is proven, but a draft, a live move and another tab never pass for one', { timeout: 120_000 }, async () => {
  await using app = await studio()
  async function play(path: string, prepare?: (visit: Visit) => Promise<unknown>) {
    await using visit = await app.visit()
    await visit.group(both({ do: 'open', path }))
    await prepare?.(visit)
    const played = await visit.group(click)
    const { timing, missed } = played!.at(-1)!
    if (path === '/live' || path === '/still') expect(await log(visit)).toEqual(expect.arrayContaining(['ida POST /borrow', 'per POST /borrow']))
    return timing ?? missed?.details ?? visit.trace.details
  }
  async function news(visit: Visit) {
    for (const as of ['Ida', 'Per']) await visit.step({ as, do: 'open', path: '/news', tab: 'news' })
  }
  expect(await play('/refresh')).toBe('forward')
  // Without fields this form asks for “/list?”.
  expect(await play('/list')).toBe('forward')
  // The browser can give up the draft because the form loads the next page.
  expect(await play('/draft', async visit => {
    for (const as of ['Ida', 'Per']) await visit.step({ as, do: 'type', role: 'textbox', name: 'Note', text: 'For Friday' })
  })).toMatch(/^(Ida|Per)’s click sent several requests at once\.$/)
  expect(await play('/live', async visit => {
    for (const as of ['Ida', 'Per']) await visit.step({ as, do: 'wait', reading: { as, role: 'status' }, is: 'Open' })
    await news(visit)
  })).toBe('A way to let both arrive together. The page sends this over a live connection, and vostride can only do it with requests.')
  expect(await play('/still', news)).toBe('Ida’s click sent no matching HTTP request.')
})

test('a crash counts for the person who caused it, not for the other one’s missing button', async () => {
  await using app = await studio()
  await using visit = await app.visit()
  await visit.group([{ step: { as: 'Ida', do: 'open', path: '/log' } }, { step: { as: 'Per', do: 'open', path: '/crash', when: 'at the same moment' } }])
  expect(await visit.group(click)).toMatchObject([{ result: { outcome: 'not sent' } }, { result: { outcome: 'unknown' } }])
  expect(visit.trace.failures).toMatchObject([{ step: 4, kind: 'exit' }])
})

test('a visit that is stopped during the pair ends at once and leaves nothing running', async () => {
  await using app = await studio()
  await using visit = await app.visit()
  await visit.group([...both({ do: 'open', path: '/' }).slice(0, 1), { step: { as: 'Per', do: 'open', path: '/still', when: 'at the same moment' } }])
  // Per’s click sends nothing, so Ida’s request waits up to a second for it.
  const stop = new AbortController()
  const pair = visit.group(click, stop.signal)
  await setTimeout(600)
  const began = elapsedMs()
  stop.abort()
  expect(await pair).toMatchObject([{ number: 3, result: { outcome: 'unknown' } }])
  await visit.close()
  expect(elapsedMs() - began).toBeLessThan(5000)
  expect(visit.trace).toMatchObject({ reason: 'stopped', steps: [{}, {}, { number: 3 }] })
  expect(await app.containers()).toBe('')
})

test.for(['Ida', 'Per'])('stopping while %s waits keeps the other person’s reply', async waiting => {
  await using app = await studio()
  await using visit = await app.visit()
  const stop = new AbortController()
  const pair = visit.group([
    { step: { as: 'Ida', do: 'request', method: 'GET', path: waiting === 'Ida' ? '/pending' : '/log' } },
    { step: { as: 'Per', do: 'request', method: 'GET', path: waiting === 'Per' ? '/pending' : '/log', when: 'at the same moment' } },
  ], stop.signal)
  try {
    // Ctrl+C also ends the run, which then takes no more files.
    await expect.poll(app.journal, { timeout: 30_000 }).toContain('"kind":"file"')
  } finally {
    stop.abort()
  }
  expect(await pair).toMatchObject(['Ida', 'Per'].map((as, i) => ({
    number: i + 1, result: as === waiting ? { outcome: 'unknown' } : { outcome: 'done', status: 200, kept: [expect.stringMatching(/\.body$/)] },
  })))
  await visit.close()
  expect(visit.trace).toMatchObject({ reason: 'stopped', eligible: false })
  expect(await app.journal()).not.toMatch(/"(timing|missed|live|sent)":/)
  expect(await app.containers()).toBe('')
})

test('a service that leaves one of two people without an answer is named instead of the app', async () => {
  await using app = await studio(`import { createServer } from 'node:http'
export default api => {
  let payments = 0
  api.on('test_start', ({ port }) => createServer((_, reply) => { if (!payments++) reply.end() }).listen(port))
}`)
  await using visit = await app.visit()
  await visit.group(both({ do: 'open', path: '/' }))
  const played = await visit.group(click)
  expect(played).toMatchObject([{ number: 3 }, { number: 4, timing: 'forward' }])
  expect(visit.trace.failures?.[0]).toMatchObject({
    kind: 'extension', details: expect.stringContaining('The app has waited for bank since step 3. It got POST / and gave no answer.'),
  })
  expect(visit.trace.failures?.map(f => f.kind)).not.toContain('response')
})
