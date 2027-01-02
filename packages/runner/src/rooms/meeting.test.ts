import { once } from 'node:events'
import { duplexPair, type Duplex } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { expect, test, vi } from 'vitest'
import { meeting } from './meeting.ts'
import type { Exchange } from './requests.ts'

const clicks = ['Rae', 'Kit'].map(as => ({ as, do: 'click' as const, role: 'button', name: 'Reserve' }))
const twice = [clicks[0]!, clicks[0]!]
const page = { as: 'Rae', do: 'open' as const, path: '/stock' }
const direct = { as: 'Kit', do: 'request' as const, method: 'GET' as const, path: '/count?q=red ink#last' }
const navigation = 'Sec-Fetch-Dest: document\r\nSec-Fetch-Mode: navigate\r\n'
const fetchHeaders = 'Sec-Fetch-Dest: empty\r\nSec-Fetch-Mode: cors\r\n'

function http(path: string, body?: string, headers = fetchHeaders) {
  const method = body === undefined ? 'GET' : 'POST'
  const length = body === undefined ? '' : 'Content-Length: ' + Buffer.byteLength(body) + '\r\n'
  return `${method} ${path} HTTP/1.1\r\nHost: local\r\n${headers}${length}\r\n${body ?? ''}`
}
const save = http('/reserve?id=3', 'blue')
const form = http('/reserve', 'item=3', navigation)
const reply = (status: number) => `HTTP/1.1 ${status} Reply\r\nContent-Length: 0\r\n\r\n`

// What two clicks send together leaves half a second later.
async function pass(ms = 500) {
  await setImmediate()
  vi.advanceTimersByTime(ms)
  await setImmediate()
}

type Connection = ReturnType<ReturnType<typeof setup>['connect']>
const answered = (...pair: Connection[]) => answeredTo(save, pair)

// Both send the same write first, such as a question, and get their answers.
async function answeredTo(write: string, pair: Connection[], statuses = [200, 200]) {
  for (const { send } of pair) send(write)
  await pass()
  for (const [i, { sent, reply }] of pair.entries()) {
    expect(sent()).toBe(write)
    reply(statuses[i])
  }
  await setImmediate()
}

function setup(release?: Parameters<typeof meeting>[0]) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const controller = new AbortController()
  const streams = new Set<Duplex>()
  const exchanges = new Set<Exchange>()
  const orders: string[][] = []
  const people = new Map<Duplex, string>()
  let mark = 0
  const proxy = meeting(async (pair, signal) => {
    orders.push(pair.map(({ connection }) => people.get(connection)!))
    if (release) return release(pair, signal)
    for (const { connection, byte } of pair) connection.write(Uint8Array.of(byte))
  }, exchanges, () => ++mark)

  function connect(as: string) {
    const [client, socket] = duplexPair()
    const [connection, app] = duplexPair()
    streams.add(client).add(socket).add(connection).add(app)
    people.set(connection, as)
    proxy.through(as, socket, connection)
    const sent: Buffer[] = []
    const received: Buffer[] = []
    app.on('data', (bytes: Buffer) => sent.push(bytes))
    client.on('data', (bytes: Buffer) => received.push(bytes))
    return {
      app, client, connection, socket,
      sent: () => Buffer.concat(sent.splice(0)).toString(),
      received: () => Buffer.concat(received.splice(0)).toString(),
      send: (bytes: string | Buffer) => client.write(bytes),
      reply: (status = 200) => app.write(reply(status)),
    }
  }

  function begin(actions: Parameters<typeof proxy.meet>[0] = clicks, order: 'forward' | 'reverse' = 'forward', targets?: Set<string>) {
    const group = proxy.meet(actions, order, controller.signal, targets)
    for (const { as } of actions) group.begin(as)
    return { ...group, end() {
      for (const { as } of actions) group.finish(as)
      return group.result
    } }
  }

  return {
    proxy, controller, begin, connect, exchanges, orders, a: connect('Rae'), b: connect('Kit'),
    [Symbol.dispose]() {
      controller.abort()
      for (const stream of streams) stream.destroy()
      vi.useRealTimers()
    },
  }
}

test.each(['forward', 'reverse'] as const)('keeps every byte across every split and releases in %s order', async order => {
  using pair = setup()
  const { a, b, orders } = pair
  const message = Buffer.from(http('/place?floor=1', 'shelf=一!'))
  const empty = http('/tag', '')
  for (let cut = 1; cut < message.length; cut++) {
    const group = pair.begin(clicks, order)
    a.send(message.subarray(0, cut))
    b.send(empty.slice(0, -1))
    const first = cut % 2 === 0 ? a : b
    first.send(first === a ? message.subarray(cut) : empty.slice(-1))
    await setImmediate()
    const prefix = first.sent()
    expect(prefix).toBe(first === a ? message.subarray(0, -1).toString() : empty.slice(0, -1))
    expect(orders).toHaveLength(cut - 1)
    if (first === a) b.send(empty.slice(-1))
    else a.send(message.subarray(cut))
    await setImmediate()
    expect((first === a ? prefix : '') + a.sent()).toBe(message.toString())
    expect((first === b ? prefix : '') + b.sent()).toBe(empty)
    expect(orders.at(-1)).toEqual(order === 'forward' ? ['Rae', 'Kit'] : ['Kit', 'Rae'])
    b.reply(409)
    a.reply(201)
    const expected = [
      { as: 'Rae', method: 'POST', path: '/place?floor=1', destination: 'empty', status: 201 },
      { as: 'Kit', method: 'POST', path: '/tag', destination: 'empty', status: 409 },
    ]
    expect(await group.end()).toEqual({ timing: order, requests: order === 'forward' ? expected : expected.toReversed() })
    await setImmediate()
    expect(a.received()).toBe(reply(201))
    expect(b.received()).toBe(reply(409))
  }
  expect(pair.exchanges.size).toBe(2 * (message.length - 1))
  for (const [i, exchange] of [...pair.exchanges].entries()) {
    expect(exchange.mark).toBe(i + 1)
    expect(Buffer.concat(exchange.bytes).equals(exchange.as === 'Rae' ? message : Buffer.from(empty))).toBe(true)
  }
})

test('chooses the action at the beginning of a request, including on an existing connection', async () => {
  using pair = setup()
  const { a, b, orders } = pair
  const group = pair.proxy.meet([page, direct], 'reverse', pair.controller.signal)
  const open = http('/stock', undefined, navigation)
  const get = http('/count?q=red%20ink', undefined, '')
  a.send(open.slice(0, 3))
  b.send(get.slice(0, -1))
  await setImmediate()
  group.begin('Rae')
  group.begin('Kit')
  a.send(open.slice(3))
  b.send(get.slice(-1))
  await setImmediate()
  expect(a.sent()).toBe(open)
  expect(b.sent()).toBe(get)
  a.reply()
  b.reply()
  await setImmediate()
  for (const [person, other] of [
    [b, http('/count?q=red%20ink')], [b, http('/count?q=red%20ink', '', '')], [b, http('/count?q=other', undefined, '')],
    [a, http('/sales', undefined, navigation)],
  ] as const) {
    person.send(other)
    await setImmediate()
    expect(person.sent()).toBe(other)
    person.reply()
    await setImmediate()
  }
  b.send(get)
  await setImmediate()
  expect(b.sent()).toBe(get.slice(0, -1))
  a.send(open)
  await setImmediate()
  expect(a.sent()).toBe(open)
  expect(b.sent()).toBe(get.slice(-1))
  expect(orders).toEqual([['Kit', 'Rae']])
  b.reply(204)
  a.reply()
  group.finish('Rae')
  group.finish('Rae')
  group.finish('Kit')
  expect(await group.result).toMatchObject({ timing: 'reverse', requests: [
    { as: 'Kit', path: '/count?q=red%20ink', status: 204 }, { as: 'Rae', destination: 'document', status: 200 },
  ] })
})

test('leaves other people, apps, frames, beacons, polls and upgraded connections alone', async () => {
  using pair = setup()
  using other = setup()
  const { a, b } = pair
  const group = pair.begin()
  a.send(save)
  const guest = pair.connect('Vic')
  const socket = pair.connect('Rae')
  const upgrade = http('/notes', undefined, 'Connection: Upgrade\r\nUpgrade: websocket\r\n')
  guest.send(save)
  other.b.send(save)
  socket.send(upgrade)
  await setImmediate()
  expect(guest.sent()).toBe(save)
  expect(other.b.sent()).toBe(save)
  expect(socket.sent()).toBe(upgrade)
  socket.reply(101)
  await setImmediate()
  socket.send(save)
  await setImmediate()
  expect(socket.sent()).toBe(save)
  for (const data of [
    http('/status'), http('/telemetry', 'seen', 'Sec-Fetch-Mode: no-cors\r\nSec-Fetch-Dest: empty\r\n'),
    http('/banner', undefined, 'Sec-Fetch-Dest: iframe\r\nSec-Fetch-Mode: navigate\r\n'), http('/other', 'x', ''),
  ]) {
    b.send(data)
    await setImmediate()
    expect(b.sent()).toBe(data)
    b.reply()
    await setImmediate()
  }
  expect(a.sent()).toBe(save.slice(0, -1))
  group.finish('Kit')
  await setImmediate()
  expect(a.sent()).toBe(save.slice(-1))
  a.reply()
  expect(await group.end()).toMatchObject({ details: 'Kit’s click sent no matching HTTP request.' })
  expect(pair.orders).toEqual([])
})

test('pairs successive writes by number, passing through a read before them and an unpaired retry', async () => {
  using pair = setup()
  const { a, b } = pair
  const group = pair.begin(clicks, 'reverse')
  const post = (data: unknown) => http('/api', JSON.stringify(data))
  const query = { query: 'query Free { places }' }
  const first = post({ extensions: { persistedQuery: { sha256Hash: '321' } } })
  const second = post({ query: 'mutation Place { reserve }' })
  b.send(first)
  for (const ask of [post(query), post([query, { query: '{ names }' }])]) {
    for (const byte of Buffer.from(ask)) a.send(Buffer.of(byte))
    await setImmediate()
    expect(a.sent()).toBe(ask)
    expect(pair.orders).toHaveLength(0)
    a.reply()
    await setImmediate()
  }
  a.send(post({ query: 'quiet rooms' }))
  await setImmediate()
  expect(b.sent()).toBe(first)
  a.reply(409)
  b.reply()
  await setImmediate()
  a.send(second)
  await setImmediate()
  expect(pair.orders).toHaveLength(1)
  b.send(second)
  await setImmediate()
  expect(b.sent()).toBe(second)
  b.reply(409)
  a.reply()
  await setImmediate()
  const again = post({ query: 'mutation Retry { reserve }' })
  b.send(again)
  await setImmediate()
  expect(b.sent()).toBe(again.slice(0, -1))
  group.finish('Rae')
  await setImmediate()
  expect(b.sent()).toBe(again.slice(-1))
  b.reply()
  await setImmediate()
  const read = http('/api')
  b.send(read)
  await setImmediate()
  expect(b.sent()).toBe(read)
  b.reply()
  expect(pair.orders).toEqual([['Kit', 'Rae'], ['Kit', 'Rae']])
  expect(await group.end()).toMatchObject({ timing: 'reverse', requests: [
    { as: 'Kit', status: 200 }, { as: 'Rae', status: 409 }, { as: 'Kit', status: 409 }, { as: 'Rae', status: 200 },
  ] })
})

test.each(['forward', 'reverse'] as const)('a retry lets an earlier save finish before releasing the reservations in %s order', async order => {
  using pair = setup()
  const { a, b, orders } = pair
  const targets = new Set(['POST /reserve?id=3'])
  const group = pair.begin(clicks, order, targets)
  const update = http('/account', 'name=kit')
  if (order === 'forward') a.send(save)
  b.send(update)
  if (order === 'reverse') a.send(save)
  await setImmediate()
  expect(a.sent()).toBe(save.slice(0, -1))
  expect(b.sent()).toBe(update)
  expect(orders).toEqual([])
  b.reply()
  await setImmediate()
  b.send(save)
  await setImmediate()
  expect(a.sent()).toBe(save.slice(-1))
  expect(b.sent()).toBe(save)
  expect(orders).toEqual([order === 'forward' ? ['Rae', 'Kit'] : ['Kit', 'Rae']])
  a.reply()
  b.reply(409)
  await setImmediate()
  // The two have met. What either page sends afterwards waits no longer than usual.
  a.send(save)
  b.send(update)
  await setImmediate()
  expect(orders).toHaveLength(2)
  a.reply(409)
  b.reply()
  expect(await group.end()).toMatchObject({ timing: order, requests: [{ path: '/reserve?id=3' }, { path: '/reserve?id=3' }, {}, {}] })
  // The next try needs the same hint.
  expect(targets.size).toBe(1)
})

const paid = (path: string) => http(path, 'paid')
const mutation = (field: string, name = '') => http('/graphql', JSON.stringify({ query: `mutation ${name} { ${field} { id } }` }))
const persisted = http('/graphql', JSON.stringify({ operationName: 'Order', extensions: { persistedQuery: { sha256Hash: 'abc' } } }))
const action = (cart: number, id: string) => http('/carts/' + cart, '["paid"]', fetchHeaders + `Next-Action: ${id}\r\n`)
const submitted = (cart: number) => http(`/carts/${cart}/order`, 'paid', navigation)

test.each<[what: string, hints: string[], extra: string, order: string, other: string, name?: string]>([
  ['a cart of their own', ['POST /carts/*/order'], paid('/carts/12/address'), paid('/carts/12/order'), paid('/carts/5/order')],
  ['one of several carts', ['POST /carts/7/order', 'POST /carts/*/order'], paid('/carts/12/order'), paid('/carts/7/order'), paid('/carts/7/order')],
  ['an app with a single address', ['POST /graphql#/order'], mutation('saveAddress'), mutation('order'), mutation('order'), '/order'],
  ['two pages that name the same mutation differently', ['POST /graphql#/order'], mutation('saveAddress'), mutation('order', 'CartOrder'), mutation('order', 'QuickOrder'), expect.stringMatching(/^(Cart|Quick)Order\/order$/)],
  ['a page that names its mutation and one that does not', ['POST /graphql#/order'], mutation('saveAddress'), mutation('order', 'CartOrder'), mutation('order'), expect.stringMatching(/^(CartOrder)?\/order$/)],
  ['a persisted operation and its full mutation', ['POST /graphql#Order'], mutation('updateCart', 'SaveAddress'), persisted, mutation('updateCart', 'Order'), expect.stringMatching(/^Order(\/updateCart)?$/)],
  ['a page that has to send a persisted operation again in full', ['POST /graphql#Order', 'POST /graphql#Order/order', 'POST /graphql#/order'], persisted, mutation('order', 'Order'), mutation('order', 'Order'), 'Order/order'],
  ['a page with server actions', ['POST /carts/*#60b7e2'], action(12, '60a1f0'), action(12, '60b7e2'), action(5, '60b7e2'), '60b7e2'],
  ['a form that saves an address by itself', ['POST /carts/*/order'], paid('/carts/12/address'), submitted(12), submitted(5)],
  ['a page that uses a form for only one of them', ['POST /carts/*/order'], paid('/carts/12/address'), paid('/carts/12/order'), submitted(5)],
])('a retry brings together two orders from %s', async (_, hints, extra, order, other, name) => {
  using pair = setup()
  const { a, b, orders } = pair
  const group = pair.begin(clicks, 'forward', new Set(hints))
  b.send(other)
  a.send(extra)
  await setImmediate()
  expect(a.sent()).toBe(extra)
  expect(b.sent()).toBe(other.slice(0, -1))
  a.reply()
  await setImmediate()
  a.send(order)
  await setImmediate()
  expect(a.sent()).toBe(order)
  expect(b.sent()).toBe(other.slice(-1))
  expect(orders).toEqual([['Rae', 'Kit']])
  a.reply()
  b.reply(409)
  await setImmediate()
  // A receipt takes nothing away from the two that met.
  a.send(paid('/receipt'))
  await setImmediate()
  expect(await group.end()).toMatchObject({ timing: 'forward', requests: [{ as: 'Rae', name }, { as: 'Kit', name }] })
})

test('a retry cannot wait for another write from a person whose step already ended', async () => {
  using pair = setup()
  const { a, b } = pair
  const group = pair.begin(clicks, 'forward', new Set(['POST /reserve?id=3']))
  const update = http('/account', 'name=kit')
  b.send(update)
  await setImmediate()
  group.finish('Kit')
  a.send(save)
  await setImmediate()
  expect(b.sent()).toBe(update)
  expect(a.sent()).toBe(save)
  expect(pair.orders).toEqual([])
  expect(await group.end()).toMatchObject({ remedy: expect.stringContaining('request step') })
})

test('who retries after the other person has finished waits for nobody', async () => {
  using pair = setup()
  const group = pair.begin()
  await answered(pair.a, pair.b)
  group.finish('Rae')
  pair.b.send(save)
  await setImmediate()
  expect(pair.b.sent()).toBe(save)
  pair.b.reply()
  expect(await group.end()).toMatchObject({ timing: 'forward', requests: [{ as: 'Rae' }, { as: 'Kit' }] })
})

test('a trial that has already ended holds nothing', async () => {
  using pair = setup()
  pair.controller.abort()
  const group = pair.begin()
  pair.a.send(save)
  await setImmediate()
  expect(pair.a.sent()).toBe(save)
  expect(await group.result).toMatchObject({ details: expect.stringContaining('interrupted') })
})

test.each(['waits', 'is released', 'follows a question'])('a competing write is ambiguous, even to the same path, while the first one %s', async how => {
  using pair = setup()
  const group = pair.begin()
  if (how === 'follows a question') await answered(pair.a, pair.b)
  pair.a.send(save)
  if (how === 'is released') pair.b.send(save)
  await setImmediate()
  const next = pair.connect('Rae')
  next.send(save)
  await setImmediate()
  expect(next.sent()).toBe(save)
  expect(pair.a.sent()).toBe(save)
  expect(await group.end()).toMatchObject({ details: expect.stringContaining('at once'), remedy: expect.stringContaining('request') })
})

test('a second write that started before the answer still competes if its body finishes later', async () => {
  using pair = setup()
  const group = pair.begin()
  pair.a.send(save)
  pair.b.send(save)
  await setImmediate()
  const second = pair.connect('Rae')
  second.send(save.slice(0, -1))
  await setImmediate()
  pair.a.reply()
  pair.b.reply()
  await setImmediate()
  second.send(save.slice(-1))
  await setImmediate()
  expect(await group.end()).toMatchObject({ details: expect.stringContaining('at once') })
})

test.each([page, clicks[0]!])('a page loaded by $do cannot time data fetched after it opened', async action => {
  using pair = setup()
  const group = pair.begin([action, clicks[1]!])
  pair.a.send(http('/stock', undefined, navigation))
  pair.b.send(save)
  await setImmediate()
  pair.a.reply()
  pair.b.reply()
  await setImmediate()
  const data = http('/items', action.do === 'open' ? undefined : '{"query":"{ stock }"}')
  pair.a.send(data)
  await setImmediate()
  expect(pair.a.sent().endsWith(data)).toBe(true)
  expect(await group.end()).toEqual({
    details: 'Rae’s page asked for its data only after it had opened.',
    remedy: 'Try a request for that data instead of opening the page.',
  })
})

test.each<[body?: string, name?: string]>([
  [], ['{"query":"{ stock }"}'], ['{"operationName":"Stock","extensions":{}}', 'Stock'],
])('two opens can meet on a cached page’s first fetch (body: %s)', async (body, name) => {
  using pair = setup()
  const group = pair.begin([page, { ...page, as: 'Kit' }])
  const data = http('/count', body)
  pair.a.send(data)
  await setImmediate()
  expect(pair.a.sent()).toBe(data.slice(0, -1))
  pair.b.send(http('/stock', undefined, navigation))
  await setImmediate()
  pair.a.reply()
  pair.b.reply()
  expect(await group.end()).toMatchObject({ timing: 'forward', requests: [{ path: '/count', name }, { path: '/stock' }] })
})

test.each([
  { action: direct, sent: http('/count?q=red%20ink', undefined, '') },
  { action: { ...page, as: 'Kit' }, sent: http('/stock', undefined, navigation) },
  { action: clicks[1]!, sent: http('/stock', undefined, navigation) },
  { action: clicks[1]!, sent: form },
])('several writes cannot identify a single one beside a request or navigation ($action.do)', async ({ action, sent }) => {
  using pair = setup()
  const group = pair.begin([clicks[0]!, action])
  pair.a.send(save)
  pair.b.send(sent)
  await setImmediate()
  pair.a.reply()
  pair.b.reply()
  await setImmediate()
  group.finish('Kit')
  pair.a.send(save)
  await setImmediate()
  expect(pair.a.sent()).toBe(save + save)
  expect(await group.end()).toMatchObject({ details: expect.stringContaining('several writes'), remedy: expect.stringContaining('each person') })
})

test.each(['form', 'fetch'])('the page after a %s follows the answer and does not replace the timed write', async kind => {
  using pair = setup()
  const group = pair.begin()
  const write = kind === 'form' ? form : save
  pair.a.send(write)
  pair.b.send(write)
  await setImmediate()
  pair.a.reply(303)
  pair.b.reply(409)
  await setImmediate()
  const next = http('/thanks', undefined, navigation)
  pair.a.send(next)
  await setImmediate()
  expect(pair.a.sent()).toBe(write + next)
  pair.a.reply()
  expect(await group.end()).toMatchObject({ timing: 'forward', requests: [{ status: 303 }, { status: 409 }] })
})

test('a page that a form leads to can fetch what it needs without losing the timing', async () => {
  using pair = setup()
  const group = pair.begin(clicks, 'reverse')
  pair.a.send(form)
  pair.b.send(form)
  await setImmediate()
  expect(pair.b.sent()).toBe(form)
  for (const data of [http('/unread'), http('/visits', 'page=full')]) {
    pair.b.reply(409)
    await setImmediate()
    pair.b.send(data)
    await setImmediate()
    expect(pair.b.sent()).toBe(data)
  }
  pair.b.reply()
  pair.a.reply(303)
  expect(await group.end()).toMatchObject({ timing: 'reverse', requests: [{ as: 'Kit', status: 409 }, { as: 'Rae', status: 303 }] })
})

test.each([
  { action: page, other: clicks[1]! },
  { action: page, other: { ...page, as: 'Kit' } },
  { action: clicks[0]!, other: clicks[1]! },
])('the old page can poll until the one that $action.do leads to is there (beside $other.do)', async ({ action, other }) => {
  using pair = setup()
  const group = pair.begin([action, other])
  const poll = http('/status')
  const old = pair.connect('Rae')
  pair.a.send(http('/stock', undefined, navigation))
  old.send(poll)
  await setImmediate()
  old.reply()
  pair.b.send(save)
  await setImmediate()
  old.send(poll)
  await setImmediate()
  expect(old.sent()).toBe(poll + poll)
  pair.a.reply()
  pair.b.reply()
  expect(await group.end()).toMatchObject({ timing: 'forward', requests: [{ path: '/stock' }, { path: '/reserve?id=3' }] })
})

test('two forms that ask before they are sent meet as well', async () => {
  using pair = setup()
  const { a, b } = pair
  const group = pair.begin()
  await answered(a, b)
  b.send(form)
  await setImmediate()
  expect(b.sent()).toBe(form.slice(0, -1))
  a.send(form)
  await setImmediate()
  expect(a.sent()).toBe(form)
  expect(b.sent()).toBe(form.slice(-1))
  a.reply()
  b.reply(409)
  expect(await group.end()).toMatchObject({ timing: 'forward', requests: [
    { path: '/reserve?id=3' }, { path: '/reserve?id=3' }, { as: 'Rae', path: '/reserve' }, { as: 'Kit', path: '/reserve', status: 409 },
  ] })
})

test.each([false, true])('the first form of a double click can leave, but only a final answer ends the wait (after a question: %s)', async asks => {
  using pair = setup()
  const group = pair.begin(twice)
  const another = pair.connect('Rae')
  if (asks) await answered(pair.a, another)
  pair.a.client.end(form)
  await setImmediate()
  expect(pair.a.sent()).toBe(form.slice(0, -1))
  another.send(form)
  await pass()
  expect(pair.a.sent()).toBe(form.slice(-1))
  expect(another.sent()).toBe(form)
  expect(pair.a.app.readableEnded).toBe(false)
  another.reply(409)
  await setImmediate()
  const offers = http('/graphql', '{"query":"{ offers }"}')
  another.send(offers)
  await setImmediate()
  expect(another.sent()).toBe(offers)
  another.reply()
  pair.a.app.write(reply(103) + 'HT')
  await setImmediate()
  let done = false
  void group.end().then(() => { done = true })
  await setImmediate()
  expect(done).toBe(false)
  expect(pair.a.app.readableEnded).toBe(false)
  const ended = once(pair.a.app, 'end')
  pair.a.app.write(reply(500).slice(2))
  const result = await group.result
  expect(result).toMatchObject({ timing: 'two requests' })
  expect('requests' in result && result.requests.slice(-2)).toMatchObject([
    { as: 'Rae', status: 500, path: '/reserve' }, { as: 'Rae', status: 409, path: '/reserve' },
  ])
  await ended
})

test('the next page can open while the app is still busy with the second click', async () => {
  using pair = setup()
  const group = pair.begin(twice)
  const second = pair.connect('Rae')
  pair.a.send(save)
  second.send(save)
  await pass()
  pair.a.reply()
  second.client.end()
  await setImmediate()
  expect(second.app.readableEnded).toBe(false)
  second.reply(409)
  expect(await group.end()).toMatchObject({ timing: 'two requests', requests: [{ status: 200 }, { status: 409 }] })
})

test('two clicks that ask something first meet again at the write behind it', async () => {
  using pair = setup()
  const group = pair.begin(twice)
  const second = pair.connect('Rae')
  for (const write of [http('/check', 'blue'), save]) {
    pair.a.send(write)
    await setImmediate()
    expect(pair.a.sent()).toBe(write.slice(0, -1))
    second.send(write)
    await pass()
    expect(pair.a.sent()).toBe(write.slice(-1))
    expect(second.sent()).toBe(write)
    pair.a.reply(201)
    second.reply(409)
    await setImmediate()
  }
  expect(pair.orders).toHaveLength(2)
  expect(await group.end()).toMatchObject({ timing: 'two requests', requests: [
    { path: '/check', status: 201 }, { path: '/check', status: 409 },
    { path: '/reserve?id=3', status: 201 }, { path: '/reserve?id=3', status: 409 },
  ] })
})

test('two clicks that go on with several writes at once meet at each address', async () => {
  using pair = setup()
  const group = pair.begin(twice)
  const connections = [pair.a, ...Array.from({ length: 3 }, () => pair.connect('Rae'))]
  await answered(...connections.slice(0, 2))
  const writes = [http('/receipt', 'blue'), http('/receipt', 'blue'), http('/points', 'blue'), http('/points', 'blue')]
  for (const [i, { send }] of connections.entries()) send(writes[i]!)
  await pass()
  expect(pair.orders).toHaveLength(3)
  for (const [i, { sent, reply }] of connections.entries()) {
    expect(sent()).toBe(writes[i])
    reply()
  }
  expect(await group.end()).toMatchObject({
    timing: 'two requests', requests: ['/reserve?id=3', '/receipt', '/points'].flatMap(path => [{ path }, { path }]),
  })
})

test('two clicks still meet at each address if their answers come one after the other', async () => {
  using pair = setup()
  const group = pair.begin(twice)
  const [second, third, fourth] = Array.from({ length: 3 }, () => pair.connect('Rae')) as [typeof pair.a, typeof pair.a, typeof pair.a]
  const receipt = http('/receipt', 'blue')
  const points = http('/points', 'blue')
  pair.a.send(save)
  second.send(save)
  await pass()
  expect(pair.a.sent() + second.sent()).toBe(save + save)
  pair.a.reply()
  await setImmediate()
  pair.a.send(receipt)
  third.send(points)
  await setImmediate()
  expect(pair.a.sent()).toBe(receipt.slice(0, -1))
  expect(third.sent()).toBe(points.slice(0, -1))
  second.reply()
  await setImmediate()
  fourth.send(points)
  await pass()
  expect(third.sent()).toBe(points.slice(-1))
  expect(fourth.sent()).toBe(points)
  third.reply()
  await setImmediate()
  second.send(receipt)
  await pass()
  expect(pair.a.sent()).toBe(receipt.slice(-1))
  expect(second.sent()).toBe(receipt)
  // However long the app takes, the next write waits again.
  vi.advanceTimersByTime(1000)
  for (const { reply } of [pair.a, second, fourth]) reply()
  await setImmediate()
  pair.a.send(save)
  await setImmediate()
  expect(pair.a.sent()).toBe(save.slice(0, -1))
  expect(pair.orders).toHaveLength(3)
  expect(await group.end()).toMatchObject({ timing: 'two requests' })
})

test('one answer to two clicks cannot explain two more writes to the same address', async () => {
  using pair = setup()
  const group = pair.begin(twice)
  const second = pair.connect('Rae')
  const other = pair.connect('Rae')
  const check = http('/check', 'blue')
  pair.a.send(check)
  second.send(check)
  await pass()
  pair.a.reply()
  await setImmediate()
  pair.a.send(save)
  other.send(save.slice(0, -1))
  await setImmediate()
  expect(pair.a.sent()).toBe(check + save.slice(0, -1))
  second.reply()
  await setImmediate()
  other.send(save.slice(-1))
  await setImmediate()
  expect(pair.a.sent()).toBe(save.slice(-1))
  expect(other.sent()).toBe(save)
  pair.a.reply()
  other.reply()
  expect(await group.end()).toMatchObject({ details: expect.stringContaining('at once') })
  expect(pair.orders).toHaveLength(1)
})

test.each([false, true])('two writes that one click sends at once to a single address are no pair (after a question: %s)', async asks => {
  using pair = setup()
  const group = pair.begin(twice)
  const connections = [pair.a, ...Array.from({ length: 3 }, () => pair.connect('Rae'))]
  if (asks) await answered(...connections.slice(0, 2))
  for (const { send } of connections.slice(0, 2)) send(save)
  await pass(499)
  expect(pair.orders).toHaveLength(asks ? 1 : 0)
  for (const { send } of connections.slice(2)) send(save)
  await pass()
  for (const { sent, reply } of connections) {
    expect(sent()).toBe(save)
    reply()
  }
  expect(await group.end()).toMatchObject({ details: expect.stringContaining('at once') })
})

// The second reservation would otherwise leave alone, after the first one has its answer.
test.each([
  { where: 'that both clicks used before', lookup: save, reservation: http('/reserve?id=3', 'blue, second click') },
  { where: 'that is new, with a key in the header', lookup: http('/check', 'blue'), reservation: http('/reserve?id=3', 'blue', fetchHeaders + 'Idempotency-Key: 2\r\n') },
  { where: 'that is new, with a key in the body', lookup: http('/check', 'blue'), reservation: http('/reserve?id=3', 'blue, second click') },
])('one more write of the first click hides which reservations belong together at an address $where', async ({ lookup, reservation }) => {
  using pair = setup()
  const group = pair.begin(twice)
  const first = pair.connect('Rae')
  const second = pair.connect('Rae')
  await answeredTo(lookup, [pair.a, first])
  const extra = http('/reserve?id=3', 'enrol')
  pair.a.send(extra)
  first.send(save)
  await pass(200)
  second.send(reservation)
  await pass(300)
  expect(pair.a.sent()).toBe(extra)
  expect(first.sent()).toBe(save)
  pair.a.reply()
  first.reply()
  await pass(1000)
  expect(second.sent()).toBe(reservation)
  second.reply(409)
  expect(await group.end()).toMatchObject({ details: expect.stringContaining('at once') })
})

const encoded = (action: string, id: number) => new URLSearchParams({ payload: JSON.stringify({ action, id }) }).toString()

// A click that enrolls before it reserves sends its reservation after the other one has left. What follows a refusal looks much the same.
// A number is a key that each click has of its own.
test.each([
  { how: 'its own reservation', first: 'enrol', next: 'blue', slow: 'enrol', statuses: [200, 200, 409], met: false },
  { how: 'its own reservation with another key', first: 'enrol', next: 'blue, first click', slow: 'blue', statuses: [200, 200, 409], met: false },
  { how: 'its own reservation with another key after a slow enrollment', first: 'enrol', next: 'blue, first click', slow: 'enrol', statuses: [200, 201, 409], met: false },
  { how: 'its own reservation with another key after a refused enrollment', first: 'enrol', other: 'blue 2', next: 'blue 1', slow: 'enrol', statuses: [409, 201, 409], met: false },
  { how: 'its own reservation in a form field', first: encoded('join', 1), other: encoded('book', 2), next: encoded('book', 3), slow: 'enrol', statuses: [200, 201, 409], met: false },
  { how: 'its own reservation with versioned action names', first: 'joinV2 1', other: 'bookV2 2', next: 'bookV2 3', slow: 'blue', statuses: [200, 201, 409], met: false },
  { how: 'its own reservation, which names the new member', first: 'enrol', next: 'blue for member 7', slow: 'enrol', statuses: [200, 200, 409], met: false },
  { how: 'its own reservation, which names the new member, after two refusals', first: 'enrol', next: 'blue for member 7', slow: 'enrol', statuses: [403, 403, 200], met: false },
  { how: 'its own reservation, which the other one could not make yet', first: 'enrol', next: 'blue', slow: 'enrol', statuses: [200, 403, 200], met: false },
  { how: 'the same reservation after a refusal', first: 'blue, first click', next: 'blue, first click', slow: 'blue', statuses: [409, 200, 409], met: true },
  { how: 'the same reservation after a refusal and gets it', first: 'blue', next: 'blue', slow: 'blue', statuses: [409, 201, 201], met: true },
  { how: 'the same reservation after a refusal, still without an answer', first: 'blue, first click', next: 'blue, first click', slow: 'blue', statuses: [409, 200], met: false },
  { how: 'the same key after a refusal, still without an answer', first: 'blue 1', other: 'blue 2', next: 'blue 1', slow: 'blue', statuses: [409, 200], met: false },
  { how: 'a receipt if the other one is refused', first: 'blue, first click', next: 'receipt', slow: 'blue', statuses: [200, 409, 200], met: true },
  { how: 'a receipt if the other one is refused inside a 200', first: 'blue', next: 'receipt', slow: 'blue', statuses: [200, 200, 200], met: true },
  { how: 'a receipt if each has a key and the other one is refused inside a 200', first: 'blue 1', other: 'blue 2', next: 'receipt', slow: 'enrol', statuses: [200, 200, 200], met: true },
  { how: 'a receipt after two reservations in form fields', first: encoded('book', 1), other: encoded('book', 2), next: encoded('receipt', 3), slow: 'enrol', statuses: [201, 201, 200], met: true },
  { how: 'a receipt if both send a form', first: '------WebKitFormBoundaryQwErTyUiOpAsDfGh blue', other: '------WebKitFormBoundaryZxCvBnMqWeRtYuIo blue', next: 'receipt', slow: 'enrol', statuses: [201, 201, 200], met: true },
])('at a single address one click goes on with $how', async ({ first, other = 'blue', next, slow, statuses, met }) => {
  using pair = setup()
  const group = pair.begin(twice)
  const second = pair.connect('Rae')
  const reservation = http('/reserve?id=3', other, fetchHeaders + 'Idempotency-Key: 2\r\n')
  pair.a.send(http('/reserve?id=3', first))
  await setImmediate()
  second.send(reservation)
  await pass()
  expect(pair.a.sent()).toBe(http('/reserve?id=3', first))
  expect(second.sent()).toBe(reservation)
  const [one, two, later] = statuses
  if (slow === 'enrol') second.reply(two)
  pair.a.reply(one)
  await setImmediate()
  const more = http('/reserve?id=3', next)
  pair.a.send(more)
  await setImmediate()
  expect(pair.a.sent()).toBe(more.slice(0, -1))
  if (slow === 'blue') second.reply(two)
  await pass(1000)
  expect(pair.a.sent()).toBe(more.slice(-1))
  if (later) pair.a.reply(later)
  expect(await group.end()).toMatchObject(met ? { timing: 'two requests' } : { details: expect.stringContaining('at once') })
})

test('two clicks can send the same write twice in a row, each time with another key', async () => {
  using pair = setup()
  const group = pair.begin(twice)
  const both = [pair.a, pair.connect('Rae')]
  for (const key of [1, 3]) {
    for (const [i, { send }] of both.entries()) send(http('/api', 'blue ' + (key + i)))
    await pass()
    for (const { reply } of both) reply()
    await setImmediate()
  }
  expect(pair.orders).toHaveLength(2)
  expect(await group.end()).toMatchObject({ timing: 'two requests' })
})

test('after a refusal the other click can send two different writes at once and then one more to the same address', async () => {
  using pair = setup()
  const group = pair.begin(twice)
  const second = pair.connect('Rae')
  await answeredTo(save, [pair.a, second], [201, 409])
  pair.a.send(http('/events', 'receipt'))
  second.send(http('/events', 'mail'))
  await pass()
  expect(pair.orders).toHaveLength(2)
  pair.a.reply()
  second.reply()
  await setImmediate()
  pair.a.send(http('/events', 'rating'))
  await pass(1000)
  pair.a.reply()
  expect(await group.end()).toMatchObject({ timing: 'two requests', requests: [{ status: 201 }, { status: 409 }, { status: 200 }, { status: 200 }] })
})

test('a reservation that leaves with the receipt of the other click came too late for its own', async () => {
  using pair = setup()
  const group = pair.begin(twice)
  const second = pair.connect('Rae')
  pair.a.send(http('/api', 'enrol'))
  second.send(http('/api', 'blue 2'))
  await pass()
  second.reply(201)
  await setImmediate()
  second.send(http('/api', 'receipt'))
  pair.a.reply()
  await setImmediate()
  pair.a.send(http('/api', 'blue 1'))
  await pass()
  expect(pair.orders).toHaveLength(2)
  pair.a.reply(409)
  second.reply()
  expect(await group.end()).toMatchObject({ details: expect.stringContaining('at once') })
})

test.each([
  { status: 201, where: 'an address of its own' },
  { status: 303, where: 'an address of its own' },
  { status: 409, where: 'an address of its own' },
  { status: 409, where: 'the address of all orders' },
])('an order can save its three lines at once to $where after the second click got $status', async ({ status, where }) => {
  using pair = setup()
  const group = pair.begin(twice)
  const connections = [pair.a, ...Array.from({ length: 5 }, () => pair.connect('Rae'))]
  // Both clicks may ask first. Only the answers to the orders say who goes on.
  await answeredTo(http('/check', 'tent'), connections.slice(0, 2))
  await answeredTo(http('/orders', 'tent'), connections.slice(0, 2), [201, status])
  const orders = status < 400 ? [1, 2] : [1]
  const lines = orders.flatMap(id => ['pegs', 'rope', 'lamp'].map(item => http(where === 'an address of its own' ? '/orders/' + id + '/lines' : '/orders', item)))
  for (const [i, line] of lines.entries()) connections[i]!.send(line)
  await pass(1000)
  for (const [i, line] of lines.entries()) {
    expect(connections[i]!.sent()).toBe(line)
    connections[i]!.reply(201)
  }
  const result = await group.end()
  expect(result).toMatchObject({ timing: 'two requests' })
  expect('requests' in result && result.requests.slice(2, 4)).toMatchObject([{ path: '/orders', status: 201 }, { path: '/orders', status }])
})

test('four writes at once to a new address can be two from each click', async () => {
  using pair = setup()
  const group = pair.begin(twice)
  const connections = [pair.a, ...Array.from({ length: 3 }, () => pair.connect('Rae'))]
  await answeredTo(http('/check', 'blue'), connections.slice(0, 2))
  for (const [i, { send }] of connections.entries()) send(http('/reserve', 'seat ' + i))
  await pass()
  for (const { reply } of connections) reply()
  expect(await group.end()).toMatchObject({ details: expect.stringContaining('at once') })
})

test('at a single address one click can go on while the other one still waits for its answer', async () => {
  using pair = setup()
  const group = pair.begin(twice)
  const second = pair.connect('Rae')
  await answered(pair.a, second)
  pair.a.send(save)
  second.send(save)
  await pass()
  pair.a.reply()
  await setImmediate()
  pair.a.send(save)
  await setImmediate()
  expect(pair.a.sent()).toBe(save + save.slice(0, -1))
  second.reply()
  await setImmediate()
  second.send(save)
  await pass()
  expect(pair.a.sent()).toBe(save.slice(-1))
  expect(second.sent()).toBe(save + save)
  pair.a.reply()
  second.reply()
  expect(await group.end()).toMatchObject({ timing: 'two requests' })
  expect(pair.orders).toHaveLength(3)
})

test('one form for two clicks that asked something first cannot show what a second one does', async () => {
  using pair = setup()
  const group = pair.begin(twice)
  await answered(pair.a, pair.connect('Rae'))
  pair.a.send(form)
  await setImmediate()
  expect(pair.a.sent()).toBe(form.slice(0, -1))
  expect(await group.end()).toEqual({ details: 'Rae’s browser sent only one form for both clicks.', remedy: 'Click twice quickly yourself.' })
  await setImmediate()
  expect(pair.a.sent()).toBe(form.slice(-1))
})

test.each(['nothing', 'something else', 'only one of them'])('one click can send two more at once while the other one sends %s', async how => {
  using pair = setup()
  const group = pair.begin(twice)
  const second = pair.connect('Rae')
  const third = pair.connect('Rae')
  pair.a.send(save)
  await setImmediate()
  second.send(save)
  await pass()
  expect(pair.a.sent() + second.sent()).toBe(save + save)
  pair.a.reply(201)
  await setImmediate()
  const receipt = http('/receipt', 'blue')
  const points = http('/points', 'blue')
  pair.a.send(receipt)
  third.send(points)
  await setImmediate()
  second.reply(409)
  await setImmediate()
  if (how !== 'nothing') second.send(how === 'something else' ? http('/refusals', 'blue') : points)
  await pass()
  expect(pair.a.sent()).toBe(receipt.slice(0, -1))
  expect(third.sent()).toBe(how === 'only one of them' ? points : points.slice(0, -1))
  vi.advanceTimersByTime(1000)
  await setImmediate()
  expect(pair.a.sent()).toBe(receipt.slice(-1))
  expect(third.sent()).toBe(how === 'only one of them' ? '' : points.slice(-1))
  for (const { reply } of [pair.a, second, third]) reply()
  await setImmediate()
  pair.a.send(receipt)
  await setImmediate()
  expect(pair.a.sent()).toBe(receipt)
  expect(pair.orders).toHaveLength(how === 'only one of them' ? 2 : 1)
  const result = await group.end()
  expect(result).toMatchObject({ timing: 'two requests' })
  expect('requests' in result && result.requests.slice(0, 2)).toMatchObject([{ status: 201 }, { status: 409 }])
})

test('a single write can leave after a second, and still waits for the app', async () => {
  using pair = setup()
  const group = pair.begin(twice)
  pair.a.send(save)
  await setImmediate()
  vi.advanceTimersByTime(999)
  expect(pair.a.sent()).toBe(save.slice(0, -1))
  vi.advanceTimersByTime(1)
  await setImmediate()
  expect(pair.a.sent()).toBe(save.slice(-1))
  expect(pair.orders).toEqual([])
  pair.a.reply(201)
  await setImmediate()
  const more = [pair.a, pair.connect('Rae'), pair.connect('Rae')]
  for (const { send } of more) send(save)
  await setImmediate()
  for (const { sent, reply } of more) {
    expect(sent()).toBe(save)
    reply(409)
  }
  expect(await group.end()).toMatchObject({ timing: 'one request', requests: [{ status: 201 }] })
})

test('a double click needs a write and refuses a second one with another method', async () => {
  using pair = setup()
  const quiet = pair.begin(twice)
  pair.a.send(http('/stock', undefined, navigation))
  await setImmediate()
  pair.a.reply()
  await setImmediate()
  expect(await quiet.end()).toMatchObject({ details: expect.stringContaining('no matching') })
  const group = pair.begin(twice)
  pair.a.send(save)
  const another = pair.connect('Rae')
  another.send(save.replace('POST', 'DELETE'))
  await setImmediate()
  expect(pair.a.sent().endsWith(save)).toBe(true)
  expect(await group.end()).toMatchObject({ details: expect.stringContaining('at once') })
  expect(pair.orders).toEqual([])
})

test.each([true, false])('an early final status cannot prove delivery (complete body: %s)', async complete => {
  using pair = setup()
  const group = pair.begin()
  pair.a.send(complete ? save : save.slice(0, -2))
  await setImmediate()
  pair.a.reply(413)
  await setImmediate()
  if (!complete) pair.a.send(save.slice(-2))
  pair.b.send(save)
  await setImmediate()
  expect(pair.a.sent()).toBe(save)
  expect(pair.b.sent()).toBe(save)
  expect(pair.exchanges.size).toBe(2)
  expect(pair.orders).toEqual([])
  expect(await group.end()).toMatchObject({ details: expect.stringContaining('before') })
})

test('a cut after early hints leaves a released pair unconfirmed', async () => {
  using pair = setup()
  const group = pair.begin()
  pair.a.send(save)
  pair.b.send(save)
  await setImmediate()
  pair.a.app.end(reply(103))
  pair.b.reply()
  expect(await group.end()).toMatchObject({ details: expect.stringContaining('no final') })
})

test('a release that may have sent one byte closes both connections without sending again', async () => {
  using pair = setup(async ([first]) => {
    first.connection.write(Uint8Array.of(first.byte))
    throw new Error('unconfirmed')
  })
  const group = pair.begin()
  pair.a.send(save)
  pair.b.send(save)
  await setImmediate()
  expect(await group.end()).toMatchObject({ details: expect.stringContaining('confirm') })
  expect(pair.a.connection.destroyed).toBe(true)
  expect(pair.b.connection.destroyed).toBe(true)
  expect(pair.a.sent()).toBe(save)
  expect(pair.b.sent()).toBe(save.slice(0, -1))
})

test.each(['the end of the trial', 'a disconnect'])('%s during release interrupts both writes and frees the next meeting', async how => {
  const started = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  using pair = setup(async ([{ connection }], signal) => {
    started.resolve()
    await (how === 'a disconnect' ? once(connection, 'close') : once(signal, 'abort'))
    stopped.resolve()
    throw new Error('stopped')
  })
  const group = pair.begin()
  pair.a.send(save)
  pair.b.send(save)
  await started.promise
  if (how === 'a disconnect') pair.proxy.cancel()
  else pair.controller.abort()
  expect(await group.result).toMatchObject({ details: expect.stringContaining('interrupted') })
  await stopped.promise
  expect(pair.a.connection.destroyed).toBe(true)
  expect(pair.b.connection.destroyed).toBe(true)
  const again = pair.proxy.meet(twice, 'forward', new AbortController().signal)
  const fresh = pair.connect('Rae')
  again.begin('Rae')
  fresh.send(save)
  await setImmediate()
  again.finish('Rae')
  await setImmediate()
  expect(fresh.sent()).toBe(save)
  fresh.reply(200)
  expect(await again.result).toMatchObject({ timing: 'one request' })
})

test('a new meeting stops both a held byte and the unfinished prefix of the last one', async () => {
  using pair = setup()
  const old = pair.begin()
  pair.a.send(save)
  pair.b.send(save.slice(0, -2))
  await setImmediate()
  const group = pair.begin()
  expect(await old.result).toMatchObject({ details: expect.stringContaining('interrupted') })
  expect(pair.a.connection.destroyed).toBe(true)
  expect(pair.b.connection.destroyed).toBe(true)
  const a = pair.connect('Rae')
  const b = pair.connect('Kit')
  a.send(save)
  b.send(save)
  await setImmediate()
  a.reply()
  b.reply()
  expect(await group.end()).toMatchObject({ timing: 'forward' })
})

test('cancelling a held socket lets the partner leave', async () => {
  using pair = setup()
  const group = pair.begin()
  pair.a.send(save)
  await setImmediate()
  pair.a.socket.destroy()
  await setImmediate()
  pair.b.send(save)
  await setImmediate()
  expect(pair.b.sent()).toBe(save)
  expect(pair.orders).toEqual([])
  expect(await group.end()).toMatchObject({ details: expect.stringContaining('cut off') })
})

test.each(['Transfer-Encoding: chunked', 'Content-Length: 1\r\nContent-Length: 1', 'Content-Length: unknown'])(
  'unknown framing passes unchanged and supplies no timing (%s)', async header => {
    using pair = setup()
    const group = pair.begin()
    const start = 'POST /change HTTP/1.1\r\n' + fetchHeaders + header + '\r\n\r\n'
    const body = header.endsWith('chunked') ? '1\r\nx\r\n0\r\n\r\n' : 'x'
    pair.b.send(save)
    pair.a.send(start)
    pair.a.send(body)
    await setImmediate()
    expect(pair.a.sent()).toBe(start + body)
    expect(pair.b.sent()).toBe(save)
    expect(pair.orders).toEqual([])
    expect(await group.end()).toMatchObject({ details: expect.stringContaining('end of') })
  },
)

test('a slow reader holds up only its own request, with the prefix queued before release', async () => {
  using pair = setup()
  const group = pair.begin()
  const large = http('/notes', 'A'.repeat(2 ** 20) + '!')
  pair.a.app.pause()
  for (let i = 0; i < large.length; i += 8192) pair.a.send(large.slice(i, i + 8192))
  pair.b.send(save)
  await setImmediate()
  expect(pair.orders).toHaveLength(0)
  const guest = pair.connect('Vic')
  guest.send(save)
  await setImmediate()
  expect(guest.sent()).toBe(save)
  expect(pair.b.sent()).toBe(save.slice(0, -1))
  pair.a.app.resume()
  await setImmediate()
  expect(pair.a.sent() === large).toBe(true)
  expect(pair.b.sent()).toBe(save.slice(-1))
  pair.a.reply()
  pair.b.reply()
  expect(await group.end()).toMatchObject({ timing: 'forward' })
  const saved = pair.exchanges.values().find(e => e.path === '/notes')!
  expect(Buffer.concat(saved.bytes).equals(Buffer.from(large))).toBe(true)
})

test('another part of a streaming answer does not turn a later write into a competing one', async () => {
  using pair = setup()
  const group = pair.begin()
  pair.a.send(save)
  pair.b.send(save)
  await setImmediate()
  pair.a.app.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nx')
  pair.b.reply()
  await setImmediate()
  const next = pair.connect('Rae')
  next.send(save.slice(0, -1))
  await setImmediate()
  pair.a.app.write('y')
  await setImmediate()
  next.send(save.slice(-1))
  pair.b.send(save)
  await setImmediate()
  next.reply(202)
  pair.b.reply(204)
  expect(await group.end()).toMatchObject({ timing: 'forward', requests: [
    { status: 200 }, { status: 200 }, { status: 202 }, { status: 204 },
  ] })
  expect(pair.exchanges.values().next().value).toMatchObject({ streaming: true, status: 200 })
})

test('losing a partly received header frees the other request without waiting for the browser action', async () => {
  using pair = setup()
  const group = pair.begin()
  pair.a.send(save)
  pair.b.send(save.slice(0, -12))
  await setImmediate()
  pair.b.socket.destroy()
  await setImmediate()
  expect(pair.a.sent()).toBe(save)
  expect(await group.result).toMatchObject({ details: expect.stringContaining('cut off') })
})

test('an app that replies while the relay is waiting to release cannot establish timing', async () => {
  const waited = Promise.withResolvers<void>()
  using pair = setup(async ends => {
    await waited.promise
    for (const { connection, byte } of ends) connection.write(Uint8Array.of(byte))
  })
  const group = pair.begin()
  pair.a.send(save)
  pair.b.send(save)
  await setImmediate()
  pair.a.reply(413)
  expect(await group.result).toMatchObject({ details: expect.stringContaining('before') })
  waited.resolve()
  await setImmediate()
  expect(pair.a.sent()).toBe(save)
  expect(pair.b.sent()).toBe(save)
})

test('a fetch from a cached page cannot stand in for a document beside a click', async () => {
  using pair = setup()
  const group = pair.begin([page, clicks[1]!])
  const query = http('/count')
  pair.b.send(save)
  pair.a.send(query)
  await setImmediate()
  expect(pair.a.sent()).toBe(query)
  pair.a.reply()
  group.finish('Rae')
  await setImmediate()
  expect(pair.b.sent()).toBe(save)
  expect(pair.orders).toEqual([])
  expect(await group.end()).toMatchObject({ details: expect.stringContaining('no matching HTTP request') })
})

test('a long series of early hints never hides the final status on a kept connection', async () => {
  using pair = setup()
  const group = pair.begin()
  pair.a.send(save)
  pair.b.send(save)
  await setImmediate()
  const hint = 'HTTP/1.1 103 Early Hints\r\nLink: ' + 'a'.repeat(9000) + '\r\n\r\n'
  for (let i = 0; i < 8; i++) pair.a.app.write(hint)
  for (const byte of Buffer.from(reply(202))) pair.a.app.write(Buffer.of(byte))
  pair.b.reply()
  expect(await group.end()).toMatchObject({ timing: 'forward', requests: [{ status: 202 }, { status: 200 }] })
})

test.each([
  { what: 'a competing write', actions: clicks, first: save, next: http('/log', 'moved'), missing: 'at once' },
  { what: 'a cached page that asks for more', actions: [page, { ...page, as: 'Kit' }], first: http('/count', '{"query":"{ stock }"}'), next: http('/items'), missing: 'its data' },
])('$what loses the timing, but not the two requests being released', async ({ actions, first, next, missing }) => {
  const waited = Promise.withResolvers<void>()
  using pair = setup(async ends => {
    await waited.promise
    for (const { connection, byte } of ends) connection.write(Uint8Array.of(byte))
  })
  const group = pair.begin(actions)
  pair.a.send(first)
  pair.b.send(first)
  await setImmediate()
  const third = pair.connect('Kit')
  third.send(next)
  await setImmediate()
  expect(third.sent()).toBe(next)
  expect(await group.result).toMatchObject({ details: expect.stringContaining(missing) })
  waited.resolve()
  await setImmediate()
  for (const person of [pair.a, pair.b]) {
    expect(person.sent()).toBe(first)
    person.reply()
    await setImmediate()
    expect(person.received()).toBe(reply(200))
  }
})

test('a second write cut off before its last byte cannot count as a single write', async () => {
  using pair = setup()
  const group = pair.begin(twice)
  pair.a.send(save)
  const next = pair.connect('Rae')
  next.send(save.slice(0, -2))
  await setImmediate()
  const result = group.end()
  await setImmediate()
  expect(pair.a.sent()).toBe(save)
  pair.a.reply(200)
  expect(await result).toMatchObject({ details: expect.stringContaining('did not finish') })
})
