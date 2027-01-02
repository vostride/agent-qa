import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout } from 'node:timers/promises'
import { StepReply } from '@vostride/protocol/worker'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { act, type Timing } from './actions.ts'
import { person, start } from './context.ts'

const { signal } = new AbortController()
let browser: Awaited<ReturnType<typeof start>>
beforeAll(async () => {
  browser = await start(signal)
})
afterAll(async () => {
  await browser?.close()
})

const form = (attributes = '') => `<form method="post" action="/orders" ${attributes}><button>Order</button></form>`
const script = (before = '', after = '') => `<button>Order</button><script>document.querySelector('button').onclick = async event => {
  ${before}; await fetch('/orders?' + event.detail, { method: 'POST' }); ${after} }</script>`
const busy = 'for (const end = performance.now() + 700; performance.now() < end;);'
const asks = "if (!confirm('Order now?')) return"
const lastMove = (change: string) => '<script>let moves = 0; document.onmousemove = event => { if (++moves === 2) ' + change + ' }</script>'
const redraws = lastMove('event.target.replaceWith(event.target.cloneNode(true))')

// An order takes a second, so the second click comes before the answer to the first one. Prices come after both clicks, in turn.
async function shop(page: string, order?: (number: number) => unknown) {
  const arrived: string[] = []
  const both = Promise.withResolvers<void>()
  const server = createServer(async (request, response) => {
    const { pathname, search } = new URL(request.url!, 'http://shop')
    if (pathname === '/price') {
      if (search === '?2') both.resolve()
      await both.promise
      if (search === '?2') await setTimeout(200)
    }
    if (pathname === '/orders') {
      const number = arrived.push(search)
      if (order?.(number)) return request.socket.destroy()
      await setTimeout(1000)
      return response.writeHead(303, { Location: '/thanks' }).end()
    }
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(pathname === '/' ? page : '<h1>Thank you</h1>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const listener = server.address()
  if (!listener || typeof listener === 'string') throw new Error('No listener')
  const address = 'http://127.0.0.1:' + listener.port
  return Object.assign(server, { arrived, settings: { address, proxy: address, signal } })
}

async function order(app: Awaited<ReturnType<typeof shop>>, dialog?: 'accept', javaScript = true) {
  await using client = await person(browser, { ...app.settings, javaScript })
  await client.open('/')
  const sent: (string | number | undefined)[] = []
  const observe: Timing['observe'] = requests => {
    for (const [request, { failed, status }] of requests) if (request.method() === 'POST') sent.push(failed ?? status)
  }
  const { result } = await act(client, {
    as: 'reader', do: 'click', role: 'button', name: 'Order', dialog, twice: true, timing: { acting: async () => {}, observe },
  })
  return { reply: StepReply.parse(result), sent }
}

const question = (answer: 'accept' | 'dismiss') => ({ text: 'Order now?', answer })
test.each<{ what: string, page: string, arrives: string[], dialog?: 'accept', accepted?: true, reply?: object }>([
  { what: 'a script saves twice', page: script(), arrives: ['?1', '?2'] },
  { what: 'a page busy with the first click hears the second later', page: script('', busy).replace('await', ''), arrives: ['?1', '?2'] },
  { what: 'the button goes off a moment later', page: script('setTimeout(() => { event.target.disabled = true }, 100)'), arrives: ['?1'] },
  { what: 'something else covers the button', page: script('document.body.append(cover.content)') +
    '<template id="cover"><div style="position: fixed; inset: 0">One moment</div></template>', arrives: ['?1'] },
  { what: 'the form goes out once', page: form('onsubmit="this.onsubmit = () => false"'), arrives: [''], accepted: true },
  { what: 'the button of the form moves a little', arrives: ['', ''], accepted: true,
    page: form(`onsubmit="event.preventDefault(); this.style.padding = '4px'; fetch('/orders', { method: 'POST' })"`) },
  { what: 'a form that saves two things has no single outcome', page: form(`onsubmit="event.preventDefault(); this.onsubmit = () => false;
    for (const path of ['/orders', '/price?2']) fetch(path, { method: 'POST' })"`), arrives: [''] },
  { what: 'the question of the first click takes the second', page: script(asks), arrives: ['?1'], dialog: 'accept',
    reply: { first: { outcome: 'done', dialog: question('accept') }, dialog: undefined } },
  { what: 'both clicks ask after a lookup', page: script("await fetch('/price?' + event.detail); " + asks), arrives: ['?1'], dialog: 'accept',
    reply: { first: { outcome: 'done', dialog: question('accept') }, dialog: question('dismiss') } },
  { what: 'the page asks somebody in a hurry to wait', page: script("if (event.detail === 2) return alert('One moment')"), arrives: ['?1'],
    reply: { first: { outcome: 'done', dialog: undefined }, dialog: { text: 'One moment', answer: 'dismiss' } } },
  { what: 'the browser makes one form of both', page: form(`onsubmit="${busy}"`), arrives: [''], accepted: true, reply: { unproven: 'one form' } },
  { what: 'the next page is there before the second click', arrives: [], reply: { unproven: 'too slow' },
    page: `<button onclick="if (location.search) fetch('/orders', { method: 'POST' }); else location = '/?next'">Order</button>` },
])('$what', async ({ page, arrives, dialog, accepted, reply }) => {
  await using app = await shop(page)
  const played = await order(app, dialog)
  expect(app.arrived).toEqual(arrives)
  expect({ form: undefined, ...played.reply }).toMatchObject({
    outcome: 'done', first: { outcome: 'done' }, unproven: undefined, form: accepted && { outcome: 'accepted' }, ...reply,
  })
})

test.each([true, false])('a second form takes the place of the first, which the app gets too, with scripts %s', async javaScript => {
  // Both clicks belong to the new button if the page replaces it right before the first one.
  await using app = await shop(form() + redraws)
  const { reply, sent } = await order(app, undefined, javaScript)
  expect(app.arrived).toEqual(['', ''])
  expect(sent).toEqual(['aborted', 303])
  expect(reply).toMatchObject({
    outcome: 'done', first: { outcome: 'done' }, unproven: undefined,
    form: { path: '/', button: 'Order', outcome: 'accepted' }, after: { path: '/thanks' },
  })
})

test('a second click half a second later is no double click', async () => {
  // The engine runs in this process too, which now stands still as on a busy computer.
  await using app = await shop(form(), number => {
    if (number === 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600)
  })
  expect((await order(app)).reply).toMatchObject({ outcome: 'done', first: { outcome: 'done' }, unproven: 'too slow' })
})

test.each([
  ['first', script(asks), []],
  ['first', `<button onclick="alert('Order now?')">Order</button>` + redraws, []],
  ['second', script('if (event.detail === 2) { ' + asks + ' }'), ['?1']],
])('a question of the %s click that the step does not expect stops it', async (_, page, arrives) => {
  await using app = await shop(page)
  const { reply } = await order(app)
  expect(app.arrived).toEqual(arrives)
  expect(reply).toMatchObject({ outcome: 'unknown', dialog: question('dismiss') })
  expect(reply).not.toHaveProperty('first')
})

test('neither click hits what covers the button at the last moment', async () => {
  await using app = await shop(script() + lastMove('cover.hidden = false') +
    `<div hidden id="cover" style="position: fixed; inset: 0" onclick="fetch('/orders', { method: 'POST' })">Closed</div>`)
  const { reply } = await order(app)
  expect(app.arrived).toEqual([])
  expect(reply).toMatchObject({ outcome: 'not sent' })
  expect(reply).not.toHaveProperty('first')
})

test('a second order without an answer leaves only the second click uncertain', async () => {
  await using app = await shop(script(), number => number === 2)
  const { reply, sent } = await order(app)
  expect(reply).toMatchObject({ outcome: 'unknown', first: { outcome: 'done' } })
  expect(sent).toEqual([303, 'lost'])
})
