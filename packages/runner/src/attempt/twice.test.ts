import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { Recipe } from '@vostride/protocol/base'
import type { StepReply } from '@vostride/protocol/worker'
import { expect, test } from 'vitest'
import { openAttempt } from '../attempt.ts'
import { elapsedMs } from '../clock.ts'
import { docker, findImage } from '../rooms/docker.ts'
import { startRun } from '../store.ts'
import { startWorker } from '../worker.ts'
import { answered, clicked } from './twice.ts'

type Sent = NonNullable<StepReply['sent']>[number]
const click = { as: 'Noa', do: 'click', role: 'button', name: 'Order' } as const
const order: Sent = { method: 'POST', path: '/orders', kind: 'document' }
const left: Sent = { ...order, givenUp: true }
const save: Sent = { ...order, kind: 'write' }
const heard = ({ method, path, kind }: Sent, status?: number) => ({
  as: 'Noa', method, path, status, destination: kind === 'document' ? 'document' : 'empty',
  started: 0, mark: 0, bytes: [], settled: Promise.resolve(),
})
const reply = (...sent: Sent[]) => ({
  outcome: 'done', after: { path: '/thanks' }, form: { path: '/', button: 'Order', outcome: 'accepted' }, sent,
}) satisfies StepReply

test.for<[what: string, sent: Sent[], exchanges: ReturnType<typeof heard>[], errors?: number[] | 'unknown']>([
  ['a page that heard both answers', [order, order], [heard(order, 303)]],
  ['a first form that the app accepted', [left, order], [heard(order, 303), heard(order, 303)]],
  ['a first form that the app refused', [left, order], [heard(order, 409), heard(order, 303)]],
  ['a first form that failed in the app', [left, order], [heard(order, 500), heard(order, 303)], [500]],
  ['a second save that failed after the next page had opened', [save, { ...save, givenUp: true }], [heard(save, 200), heard(save, 503)], [503]],
  ['a first form that the app never answered', [left, order], [heard(order), heard(order, 303)], 'unknown'],
  ['a first form beside a save at the same address', [left, order, save], [heard(order, 303), heard(save, 200)], 'unknown'],
])('%s', ([, sent, exchanges, errors]) => {
  const result = reply(...sent)
  const { form, ...page } = result
  const expected = errors === 'unknown' ? { ...page, outcome: 'unknown', because: 'The browser did not receive a complete reply.' } : result
  const notLoaded = Array.isArray(errors) ? errors.map(status => ({ kind: 'response', path: '/orders', status })) : undefined
  const { after, ...known } = answered(result, exchanges)
  expect({ ...known, after: { path: after!.path } }).toEqual(expected)
  expect(after!.notLoaded?.length ? after!.notLoaded : undefined).toEqual(notLoaded)
})

test.for<[what: string, reply: StepReply, released: Sent[], missed?: string, remedy?: string]>([
  ['two forms', reply(left, order), [order, order]],
  ['a save beside a live connection', { ...reply(save), live: true }, [save]],
  ['only a live message', { ...reply(), live: true }, [],
    'A way to let both arrive together. The page sends this over a live connection, and vostride can only do it with requests.'],
  ['a save of another tab', reply(), [save], 'Noa’s click sent no matching HTTP request.', 'Try a click that sends a request.'],
  ['a second click that came too late', { ...reply(save, save), unproven: 'too slow' }, [save, save], 'Noa’s second click came too late.'],
  ['one form for both clicks', { ...reply(order), unproven: 'one form' }, [order], 'Noa’s browser sent only one form for both clicks.'],
])('%s can show what a double click does only if its requests left together', ([, reply, released, details, remedy = 'Click twice quickly yourself.']) => {
  const timing = released.length === 2 ? 'two requests' : 'one request'
  const requests = released.map(request => ({ ...heard(request), status: 200 }))
  expect(clicked({ timing, requests }, click, reply)).toEqual(details ? { missed: { details, remedy } } : { timing })
})

test('the proxy says why nothing came of the clicks unless they only used a live connection', () => {
  const miss = { details: 'Noa’s click sent several requests at once.', remedy: 'Try one request.' }
  expect(clicked(miss, click, reply(save))).toEqual({ missed: miss })
  expect(clicked(miss, click, { ...reply(), live: true }).missed?.details).toContain('live connection')
})

test('a redirect shows what a double click does only if the browser has followed the first one', () => {
  const missed = { details: 'The app redirects these requests, and Noa’s browser followed only one of them.', remedy: 'Click twice quickly yourself.' }
  const redirected = (sent: Sent[], ...statuses: number[]) => clicked({
    timing: statuses.length > 1 ? 'two requests' : 'one request', requests: statuses.map(status => ({ ...heard(sent[0]!), status })),
  }, click, reply(...sent))
  expect(redirected([left, order], 307, 307)).toEqual({ missed })
  expect(redirected([left, order], 308, 409)).toEqual({ missed })
  expect(redirected([left, order], 409, 307)).toEqual({ timing: 'two requests' })
  expect(redirected([left], 307)).toEqual({ timing: 'one request' })
  expect(redirected([save, save], 307, 307)).toEqual({ timing: 'two requests' })
  // A page can also give up its first save for the second one, or leave while the app works on one that it has sent back to the same address.
  expect(redirected([{ ...save, givenUp: true }, save], 307, 307)).toEqual({ missed })
  expect(redirected([save, save, save, { ...save, givenUp: true }], 307, 307, 200, 200)).toEqual({ timing: 'two requests' })
  const quote = { ...save, path: '/quote' }
  const quoted = { ...heard(quote), status: 200 }
  const moved = { ...heard(order), status: 307 }
  expect(clicked({ timing: 'two requests', requests: [quoted, quoted, moved, moved] }, click, reply(quote, quote, left, order))).toEqual({ missed })
})

// Each page orders in another way. Like many servers this one stops working for a browser that has left.
const server = `
import { createServer } from 'node:http'
import { setTimeout } from 'node:timers/promises'
const form = action => '<form method="post" action="' + action + '"><button>Order</button></form>'
const button = code => '<button>Order</button><script>document.querySelector("button").onclick = async event => { ' + code + ' }</script>'
const send = 'fetch("/orders", { method: "POST" })'
const pages = {
  '/form': form('/orders'),
  '/unsteady': form('/first-fails'),
  '/checkout': button('const order = fetch("/first-fails", { method: "POST" }); ' +
    'if (!window.first) window.first = order; else if ((await Promise.all([window.first, order])).some(r => r.ok)) location = "/receipt"'),
  '/moved-checkout': button('if ((await fetch("/old-checkout", { method: "POST" })).ok) location = "/receipt"'),
  '/fragile': form('/crash') + '<script>setInterval(() => fetch("/count"), 50)</script>',
  '/off': button('event.target.disabled = true; ' + send),
  '/queue': button('await window.sending; window.sending = ' + send),
  '/still': button('event.target.textContent = "Soon"'),
  '/slow': form('/first-slow'),
  '/moved': form('/old-address'),
}
let orders = 0
let earlier = false
createServer(async (request, reply) => {
  const { pathname } = new URL(request.url, 'http://prints')
  const page = (html, status = 200) => reply.writeHead(status, { 'Content-Type': 'text/html' })
    .end('<!doctype html><html lang="en"><title>Prints</title><main><h1>Prints</h1>' + html + '</main></html>')
  if (pathname === '/count') return reply.end(String(orders))
  if (request.method === 'GET') return page(pages[pathname] ?? '')
  if (pathname === '/crash') process.exit(1)
  if (pathname === '/old-address') return reply.writeHead(307, { Location: '/orders' }).end()
  if (pathname === '/old-checkout') return reply.writeHead(307, { Location: '/first-fails-late' }).end()
  const first = !earlier
  earlier = true
  let gone = false
  reply.on('close', () => { gone = true })
  await setTimeout(first ? { '/first-slow': 20_000, '/first-fails-late': 700 }[pathname] ?? 200 : 200)
  if (gone) return
  if (pathname.startsWith('/first-fails') && first) return page('<p>Something went wrong</p>', 500)
  orders++
  page('<p>Ordered</p>')
}).listen(8080, '127.0.0.1', () => console.log('Open'))
`

async function prints() {
  await using opened = new AsyncDisposableStack()
  const { path } = opened.use(await mkdtempDisposable(join(tmpdir(), 'prints-')))
  await mkdir(join(path, 'old'))
  await mkdir(join(path, 'new'))
  await writeFile(join(path, 'new/server.mjs'), server)
  const recipe = Recipe.parse({ image: 'node:24', start: ['node', 'server.mjs'], ready: 'Open', people: { Noa: '/still' } })
  const input = JSON.stringify({ version: 1, before: 'old', after: 'new', recipe, message: 'Sell prints' })
  const { signal } = new AbortController()
  const run = await startRun(path, input, { before: join(path, 'old'), after: join(path, 'new') }, signal)
  const image = await findImage(recipe.image, signal, () => {})
  const worker = opened.use(startWorker(signal))
  const resources = opened.move()
  return {
    async visit(path: string) {
      const visit = await openAttempt({ run, image, worker, signal, purpose: 'look', build: 'after', seed: undefined })
      await visit.step({ as: 'Noa', do: 'open', path })
      return visit
    },
    journal: () => readFile(join(run.folder, 'events.jsonl'), 'utf8'),
    containers: () => docker(['ps', '--all', '--quiet', '--filter', 'label=vostride.run=' + run.folder]),
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  }
}

type Visit = Awaited<ReturnType<typeof openAttempt>>
const doubleClick = [{ step: click }, { step: { ...click, when: 'at the same moment' } }] as const
async function count(visit: Visit) {
  await visit.step({ as: 'visitor', do: 'request', method: 'GET', path: '/count', result: 'count' })
  const reading = await visit.read({ as: 'visitor', result: 'count', field: 'body' })
  return reading?.state === 'read' ? JSON.parse(reading.value) as number : undefined
}

test('both forms reach an app that stops for a browser that has left, and only the second click shows a page', async () => {
  await using app = await prints()
  await using visit = await app.visit('/form')
  const played = await visit.group([...doubleClick])
  expect(played).toMatchObject([
    { number: 2, result: { outcome: 'done' } },
    { number: 3, timing: 'two requests', result: {
      outcome: 'done', after: { path: '/orders' }, form: { button: 'Order', outcome: 'accepted' },
      scan: { as: 'Noa', step: 3 },
    } },
  ])
  expect(played![0]).toEqual({ number: 2, step: click, result: { outcome: 'done' } })
  expect(await count(visit)).toBe(2)
  expect(visit.trace).toMatchObject({ steps: [{ number: 1 }, { number: 2 }, { number: 3 }, { number: 4 }] })
  expect(visit.trace.failures).toBeUndefined()
  expect(await app.journal()).not.toMatch(/"(first|sent|live|givenUp|unproven)":/)
})

test('a button that goes off sends one order and one that waits its turn sends two, but a redirect or no order proves nothing', async () => {
  await using app = await prints()
  async function play(path: string) {
    await using visit = await app.visit(path)
    const played = await visit.group([...doubleClick])
    const { timing, missed } = played!.at(-1)!
    return [timing ?? missed?.details, await count(visit)]
  }
  expect(await play('/off')).toEqual(['one request', 1])
  // The second order leaves only after the answer to the first. The check still counts both.
  expect(await play('/queue')).toEqual(['one request', 2])
  expect(await play('/moved')).toEqual(['The app redirects these requests, and Noa’s browser followed only one of them.', 1])
  expect(await play('/still')).toEqual(['Noa’s click sent no matching HTTP request.', 0])
})

test.each([
  ['the browser gives up the first form', '/unsteady', '/first-fails', '/first-fails'],
  ['the page gets both answers and opens the receipt', '/checkout', '/receipt', '/first-fails'],
  ['the app has sent it on to another address and the receipt is open', '/moved-checkout', '/receipt', '/first-fails-late'],
])('a failed order is seen when %s', async (_, path, final, place) => {
  await using app = await prints()
  await using visit = await app.visit(path)
  expect(await visit.group([...doubleClick])).toMatchObject([
    { number: 2 }, { number: 3, timing: 'two requests', result: { outcome: 'done', after: { path: final } } },
  ])
  expect(visit.trace.failures).toMatchObject([{ step: 3, kind: 'response', status: 500, place }])
  expect(await count(visit)).toBe(1)
})

test('an app that stops during the clicks fails at the second one, even if the page keeps asking it', async () => {
  await using app = await prints()
  await using visit = await app.visit('/fragile')
  expect(await visit.group([...doubleClick])).toMatchObject([{ number: 2, result: { outcome: 'done' } }, { number: 3, result: { outcome: 'unknown' } }])
  expect(visit.trace.failures).toMatchObject([{ step: 3, kind: 'exit' }])
})

// On the first page the order waits up to a second for another one. On the other the browser already shows the second order.
test.each([['/off', 600], ['/slow', 3500]])('a visit that is stopped during the clicks on %s ends at once and leaves nothing running', async (path, ms) => {
  await using app = await prints()
  await using visit = await app.visit(path)
  const stop = new AbortController()
  const clicks = visit.group([...doubleClick], stop.signal)
  await setTimeout(ms)
  const began = elapsedMs()
  stop.abort()
  expect(await clicks).toMatchObject([{ number: 2, result: { outcome: 'unknown' } }])
  await visit.close()
  expect(elapsedMs() - began).toBeLessThan(5000)
  expect(visit.trace).toMatchObject({ reason: 'stopped', steps: [{ number: 1 }, { number: 2 }] })
  expect(await app.containers()).toBe('')
})
