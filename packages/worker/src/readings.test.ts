import { once } from 'node:events'
import { createServer } from 'node:http'
import { act } from '@vostride/engine/actions'
import { pageFor, person, start, type Look } from '@vostride/engine/context'
import type { AppRead } from '@vostride/protocol/cases'
import { Reading } from '@vostride/protocol/worker'
import { expect, test } from 'vitest'
import { created, rowsBefore, select, targets, type SavedResult, type Selection } from './readings.ts'

const as = 'Lee'
const value = (data: unknown) => ({ state: 'read', value: JSON.stringify(data) })
const more = { state: 'more than one' }
const incomplete = { state: 'not read' }
const nowhere = { ...incomplete, notFound: 'place' }

async function site(html: string, refusal = 'This seat was taken.') {
  let visits = 0
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url!, 'http://localhost')
    if (pathname === '/tickets') return response.writeHead(++visits === 1 ? 401 : 200).end(request.method === 'POST' ? 'A8' : 'A7')
    const status = pathname === '/times' ? 404 : request.method === 'POST' ? 409 : 200
    response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }).end(status === 200 ? html : refusal)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No HTTP listener')
  const url = 'http://127.0.0.1:' + address.port
  return Object.assign(server, { url })
}

test('a live tab keeps a temporary message, exact controls, values and the lines under a heading', async () => {
  await using app = await site(`<!doctype html><main>
    <nav><a href="#area">Details</a></nav>
    <h1>Harbour</h1>
    <dl><dt>Price</dt><dd>6 <strong>euros</strong></dd><dt>Note</dt><dd></dd></dl>
    <h2>First trip</h2><button>Reserve</button>
    <h2 id="area">Details</h2>
    <p>All <b>seats</b> taken<br>Try tomorrow</p>
    <button onclick="document.querySelector('[role=status]').textContent='Wait list full.'">Reserve</button>
    <button>Reserve two</button><p role="status"></p>
    <h2>Feedback</h2><label>Notes<textarea></textarea></label>
    <label>Route<select><option selected value="W">West</option></select></label>
    <label>Notify<input type="checkbox"></label>
    <ul><li><p>Revised at noon</p><p>West pier.</p></li></ul>
  </main>`)
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  const first = await client.open('/offer')
  const reserve = { as, role: 'button', name: 'Reserve' }
  const here = { heading: 'Details', record: 'Harbour' }
  expect(select(reserve, first)).toEqual(more)
  expect(select({ ...reserve, all: true }, first)).toEqual(value(['Reserve', 'Reserve']))
  expect(select({ ...reserve, in: here }, first)).toEqual(value('Reserve'))
  expect(select({ as, role: 'button', in: here, all: true }, first)).toEqual(value(['Reserve', 'Reserve two']))
  expect(select({ as, role: 'button', in: { heading: 'Feedback' }, all: true }, first)).toEqual(value([]))
  const whole = { as, role: 'button', in: { heading: 'Harbour' } }
  expect(select({ ...whole, all: true }, first)).toEqual(value(['Reserve', 'Reserve', 'Reserve two']))
  expect(select({ ...whole, name: 'Reserve two' }, first)).toEqual(value('Reserve two'))
  expect(select({ ...whole, name: 'Reserve' }, first)).toEqual(more)
  expect(select({ ...reserve, name: 'Res', in: here }, first)).toEqual({ state: 'not there', anchor: 'Harbour' })
  expect(select({ ...reserve, in: { ...here, record: 'Other port' } }, first)).toMatchObject(incomplete)
  expect(select({ ...reserve, name: 'Return' }, first)).toEqual({ state: 'not there' })
  expect(select({ as, term: 'Price' }, first)).toEqual(value('6 euros'))
  expect(select({ as, term: 'Note' }, first)).toEqual(value(''))
  expect(select({ as, term: 'Fee' }, first)).toEqual({ state: 'not there' })
  expect(select({ as, role: 'combobox', name: 'Route' }, first)).toEqual(value('West'))
  expect(select({ as, role: 'checkbox', name: 'Notify' }, first)).toEqual(value(false))
  const note = { as, role: 'textbox', name: 'Notes' }
  expect(select(note, first)).toEqual(value(''))
  const entry = { as, role: 'listitem', in: { heading: 'Feedback', record: 'West pier.' } }
  expect(select(entry, first)).toEqual(value('Revised at noon West pier.'))
  expect(select({ ...entry, in: { heading: 'Feedback', record: 'West pier' } }, first))
    .toEqual({ state: 'not there', anchor: 'Feedback' })

  const matched = targets(first, { ...reserve, in: here, field: 'clickable' })
  expect(Array.isArray(matched) && matched[0]).toBe(first.tree[0]!.children.find(node =>
    node.role === 'button' && node.headings.at(-1) === 'Details'))
  const tab = await pageFor(client)
  await tab.getByRole('textbox').fill('  My\n  seats  ')
  await tab.getByRole('button', { name: 'Reserve', exact: true }).last().click()
  const current = await client.look()
  expect(select(note, current)).toEqual(value('  My\n  seats  '))
  const message = { as, role: 'status' }
  expect(select(message, current)).toEqual(value('Wait list full.'))
  expect(select({ ...message, name: '' }, current)).toEqual(value('Wait list full.'))
  expect(current.text).toContain('status "Wait list full."')
  expect(select({ ...message, name: 'Wait list full.' }, current)).toEqual(value('Wait list full.'))
  expect(select({ as, role: 'paragraph', name: 'All seats taken Try tomorrow' }, current)).toEqual(value('All seats taken Try tomorrow'))
  expect(select({ as, role: 'paragraph', name: 'West pier' }, current)).toEqual({ state: 'not there' })
  expect(select({ as, lines: true }, current)).toEqual(value(current.lines))
  expect(select({ as, lines: true, in: { heading: 'Details' } }, current))
    .toEqual(value(['All seats taken', 'Try tomorrow', 'Reserve Reserve two', 'Wait list full.']))
  expect(select(message, await client.open('/offer'))).toEqual(value(''))
})

test('a row label from the page and an exact cell work even when a button shows an icon', async () => {
  const table = (place: string, trip: string, action: string) => `<h2>${place}</h2>
    <table><tr><th>Trip</th><th>Change</th></tr>
    <tr><td>${trip}</td><td><button aria-label="${action}" onclick="this.textContent='Done'">×</button></td></tr></table>`
  await using app = await site(table('Pier', 'Sail', 'Withdraw') + table('Lake', 'Sail', 'Cancel'))
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  const view = await client.open('/')
  expect(view.text).toContain('row "Sail Withdraw"')
  const button = { as, role: 'button', name: 'Withdraw' }
  expect(select({ ...button, in: { record: 'Sail' } }, view)).toMatchObject(more)
  expect(select({ ...button, in: { heading: 'Pier', record: 'Sail' } }, view)).toEqual(value('×'))
  const { result } = await act(client, { ...button, do: 'click', in: { record: 'Sail Withdraw' } })
  expect(result.outcome).toBe('done')
  expect(select({ as, column: 'Trip', in: { record: 'Withdraw' } }, view)).toEqual(value('Sail'))
})

test('a POST creates a ticket while a successful retry of the GET reveals an old one', async () => {
  await using app = await site(`<button onclick="load('POST')">Book</button><button onclick="load()">Refresh</button>
    <table><thead><tr><th scope="col">Ticket</th></tr></thead><tbody></tbody></table>
    <script>
      async function load(method = 'GET') {
        const reply = await fetch('/tickets?at=' + Date.now(), { method })
        if (reply.ok) document.querySelector('tbody').insertRow().insertCell().textContent = await reply.text()
      }
      load()
    </script>`)
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  const before = await client.open('/')
  const click = { as, do: 'click', role: 'button', name: 'Book', makes: { name: 'seat', key: 'Ticket', where: {} } } as const
  expect(before.notLoaded).toMatchObject([{ kind: 'response', status: 401 }])
  expect(rowsBefore(before, click)).toEqual([])
  const { view: booked } = await act(client, click)
  expect(created(before, booked!, click)).toMatchObject({ value: 'A8' })
  const refresh = { ...click, name: 'Refresh' }
  const { view } = await act(client, refresh)
  expect(view!.notLoaded).toEqual(before.notLoaded)
  expect(select({ as, column: 'Ticket' }, view!)).toEqual(value(['A8', 'A7']))
  expect(created(booked!, view!, refresh)).toMatchObject(incomplete)
})

test('a refused request in the background leaves a whole page, but a part that did not load cannot prove absence', async () => {
  await using app = await site(`<h1>Reservations</h1><p role="status"></p>
    <button onclick="fetch('/book', {method:'POST'}).then(r=>r.text()).then(t=>document.querySelector('p').textContent=t)">Book</button>
    <button onclick="fetch('/times').then(()=>document.querySelector('p').textContent='No times')">Show times</button>`)
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  await client.open('/offer')
  const tab = await pageFor(client)
  await tab.getByRole('button', { name: 'Book' }).click()
  await tab.getByText('This seat was taken.').waitFor()
  const status = { as, role: 'status' }
  const refund = { as, role: 'button', name: 'Refund', in: { heading: 'Reservations' } }
  const view = await client.look()
  expect(view.notLoaded).toEqual([{ kind: 'refused', path: '/book', status: 409 }])
  expect(select(status, view)).toEqual(value('This seat was taken.'))
  expect(select({ as, role: 'alert' }, view)).toEqual({ state: 'not there' })
  expect(select(refund, view)).toEqual({ state: 'not there', anchor: 'Reservations' })
  await tab.getByRole('button', { name: 'Show times' }).click()
  await tab.getByText('No times').waitFor()
  const partial = await client.look()
  expect(select(status, partial)).toEqual(value('No times'))
  expect(select(refund, partial)).toMatchObject(incomplete)
})

test('the answer to a refused form is read like any other page', async () => {
  await using app = await site('<form method="post"><button>Book</button></form>',
    '<h1>Not booked</h1><p role="alert">This seat was taken.</p><ul><li>Seat 4</li></ul>')
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  await client.open('/offer')
  const tab = await pageFor(client)
  await tab.getByRole('button').click()
  await tab.getByText('Not booked').waitFor()
  const view = await client.look()
  expect(view.status).toBe(409)
  expect(select({ as, lines: true }, view)).toEqual(value(['Not booked', 'This seat was taken.', 'Seat 4']))
  expect(select({ as, role: 'listitem', all: true }, view)).toEqual(value(['Seat 4']))
  expect(select({ as, role: 'status' }, view)).toEqual({ state: 'not there' })
  expect(select({ as, role: 'heading' }, { ...view, status: 503 })).toMatchObject(incomplete)
  // The same page opened by its address is not what somebody asked for.
  const opened = await client.open('/times')
  expect(select({ as, role: 'heading' }, opened)).toEqual({ state: 'not there', reason: 'The page answered with HTTP 404.' })
  expect(select({ as, role: 'alert' }, opened)).toEqual(value('This seat was taken.'))
})

test('a refused form can jump to its errors without losing the answer', async () => {
  await using app = await site('<form method="post"><button>Book</button></form>',
    '<h1 id="errors">Not booked</h1><script>location.hash = "errors"</script>')
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  await client.open('/offer')
  const { result } = await act(client, { as, do: 'click', role: 'button', name: 'Book' })
  expect(result).toMatchObject({ form: { outcome: 'refused' }, after: { path: '/offer#errors', status: 409 } })
  expect(select({ as, role: 'heading' }, await client.look())).toEqual(value('Not booked'))
})

test('a GET form can explain a missing trip even when opening the same address fails', async () => {
  await using app = await site('<form action="/times"><input type="hidden" name="trip" value="4"><button>Find</button></form>',
    '<h1>Trip not found</h1>')
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  await client.open('/offer')
  const { result } = await act(client, { as, do: 'click', role: 'button', name: 'Find' })
  expect(result).toMatchObject({ form: { outcome: 'refused' }, after: { path: '/times?trip=4', status: 404 } })
  const heading = { as, role: 'heading' }
  expect(select(heading, await client.look())).toEqual(value('Trip not found'))
  expect(select(heading, await client.open('/times?trip=4'))).toEqual({ state: 'not there', reason: 'The page answered with HTTP 404.' })
})

test('a link that sends a search and jumps to the top keeps the explanation', async () => {
  await using app = await site(`<form action="/times"><input name="to" value="West"></form>
    <a href="#" onclick="document.forms[0].submit()">Find</a>`, '<h1>Trip not found</h1>')
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  await client.open('/offer')
  const { result } = await act(client, { as, do: 'click', role: 'link', name: 'Find' })
  expect(result).toMatchObject({ outcome: 'done', after: { path: '/times?to=West', status: 404 } })
  expect(select({ as, role: 'heading' }, await client.look())).toEqual(value('Trip not found'))
})

test('a search that stays on its page cannot hide a missing page opened next', async () => {
  await using app = await site(`<form action="#trips"><input type="hidden" name="to" value="West"><button>Find</button></form>
    <h2 id="trips">Trips</h2>`, '<h1>No such page</h1>')
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  await client.open('/offer')
  const find = { as, do: 'click', role: 'button', name: 'Find' } as const
  // The same search again only jumps to the results.
  for (const loaded of [true, false]) expect((await act(client, find)).result).toMatchObject({ outcome: 'done', loaded })
  expect(select({ as, role: 'listitem', all: true }, await client.open('/times')))
    .toEqual({ state: 'not there', reason: 'The page answered with HTTP 404.' })
})

test('a router can send a search to a different address without loading a document', async () => {
  await using app = await site(`<form action="/search"><input name="to" value="West"><button>Find</button></form>
    <script>navigation.addEventListener('navigate', event => {
      if (event.destination.url.includes('/search')) event.intercept({ precommitHandler(change) { change.redirect('/west') } })
    })</script>`, '<h1>No such page</h1>')
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  await client.open('/offer')
  const { result } = await act(client, { as, do: 'click', role: 'button', name: 'Find' })
  expect(result).toMatchObject({ outcome: 'done', loaded: false, after: { path: '/west' } })
  expect(select({ as, role: 'listitem', all: true }, await client.open('/times')))
    .toEqual({ state: 'not there', reason: 'The page answered with HTTP 404.' })
})

test('a background write to the same address cannot hide a missing page', async () => {
  await using app = await site('', '<h1>Trips</h1><script>fetch(location.href, { method: "POST" })</script>')
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  const page = await client.open('/times')
  expect(page.notLoaded).toContainEqual({ kind: 'refused', path: '/times', status: 404 })
  expect(select({ as, role: 'heading' }, page)).toEqual({ state: 'not there', reason: 'The page answered with HTTP 404.' })
})

test('visible table contents without readable rows never look like an empty list', async () => {
  const headers = '<thead><tr><th>Trip</th><th>Seats</th></tr></thead>'
  await using app = await site(`<main>
    <h2>Morning</h2><table>${headers}<tbody><tr role="presentation"><td>Beach</td><td>8</td></tr></tbody></table>
    <h2>Noon</h2><div role="table"><div role="row"><div role="columnheader">Trip</div></div>
      <div role="rowgroup"><p>Loading routes</p></div></div>
    <h2>Afternoon</h2><p>Finding trips</p>
    <h2>Evening</h2><table>${headers}<tbody><tr><td colspan="2">Loading trips</td></tr></tbody></table>
    <h2>Late</h2><table>${headers}<tbody><tr><td role="presentation">Beach</td><td>7</td></tr></tbody></table>
    <h2>Night</h2><table><caption>Late trips</caption>${headers}<tbody></tbody></table>
    <h1>East</h1><h2>Bookings</h2><p>Loading</p>
    <h3>Contacts</h3><table><tr><th>Phone</th></tr><tr><td>123</td></tr></table>
    <h1>West</h1><h2>Bookings</h2><table>${headers}<tbody><tr><td>Beach</td><td>8</td></tr></tbody></table>
  </main>`)
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  const view = await client.open('/trips')
  const trips = (heading: string) => select({ as, in: { heading }, column: 'Trip' }, view)
  expect(trips('Night')).toEqual(value([]))
  const row = { as, role: 'row', name: 'Beach 8' }
  expect(select({ ...row, name: 'Beach 7', in: { heading: 'Late' } }, view)).toEqual(value('Beach 7'))
  for (const heading of ['Morning', 'Noon', 'Afternoon', 'Evening', 'Late']) {
    expect(trips(heading)).toMatchObject(incomplete)
    expect(select({ as, role: 'columnheader', name: 'Fare', in: { heading } }, view)).toMatchObject(incomplete)
    expect(select({ as, role: 'cell', name: 'Beach', in: { heading } }, view)).toMatchObject(incomplete)
    expect(select({ as, role: 'cell', in: { heading }, all: true }, view)).toMatchObject(incomplete)
    expect(select({ ...row, in: { heading } }, view)).toMatchObject(incomplete)
    expect(select({ ...row, in: { heading }, all: true }, view)).toMatchObject(incomplete)
    expect(select({ as, role: 'row', in: { heading }, all: true }, view)).toMatchObject(incomplete)
  }
  expect(select({ ...row, in: { heading: 'Night' } }, view)).toEqual({ state: 'not there', anchor: 'Night' })
  expect(select({ ...row, in: { heading: 'Night' }, all: true }, view)).toEqual(value([]))
  const partial: Look = { ...view, notLoaded: [{ kind: 'response', path: '/delays', status: 502 }] }
  const seats = { as, column: 'Seats' }
  expect(select({ ...seats, in: { heading: 'Night' } }, partial)).toMatchObject(incomplete)
  expect(select({ ...seats, in: { heading: 'Bookings', record: 'Pier' } }, partial)).toMatchObject(incomplete)
  expect(select({ ...seats, in: { heading: 'Bookings', record: 'Beach' } }, partial)).toEqual(value('8'))
  const bookings = (record: string) => select({ ...row, in: { heading: 'Bookings', record }, all: true }, view)
  expect(bookings('East')).toMatchObject(incomplete)
  expect(select({ ...row, in: { heading: 'Bookings', record: 'East' } }, view)).toMatchObject(incomplete)
  expect(select({ as, role: 'cell', name: '123', in: { heading: 'East' }, all: true }, view)).toEqual(value(['123']))
  expect(bookings('West')).toEqual(value(['Beach 8']))
  expect(select({ ...row, in: { heading: 'East' }, all: true }, view)).toMatchObject(incomplete)
  expect(select({ ...row, in: { heading: 'West' }, all: true }, view)).toEqual(value(['Beach 8']))
  expect(trips('West')).toMatchObject(incomplete)
})

test('a table without column headers still needs readable cells to prove absence', async () => {
  await using app = await site(`
    <h2>Orders</h2><table><tr><th scope="row">Desk</th><td role="presentation">Ready</td></tr></table>
    <h2>Returns</h2><div role="table"><div role="row">Loading returns</div></div>
    <h2>Pickups</h2><table><tr><th scope="row">Desk</th><td>Waiting</td></tr><tr><th scope="row">Chair</th></tr></table>
    <h2>Deliveries</h2><table><tr><th scope="row">Desk</th><td>Ready</td></tr></table>`)
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  const view = await client.open('/orders')
  const cell = { as, role: 'cell' }
  for (const heading of ['Orders', 'Returns', 'Pickups']) {
    expect(select({ ...cell, in: { heading }, name: 'Ready' }, view)).toMatchObject(incomplete)
    expect(select({ ...cell, in: { heading }, all: true }, view)).toMatchObject(incomplete)
  }
  const delivery = { ...cell, in: { heading: 'Deliveries' } }
  expect(select({ ...delivery, all: true }, view)).toEqual(value(['Ready']))
  expect(select({ ...delivery, name: 'Sent' }, view)).toEqual({ state: 'not there', anchor: 'Deliveries' })
})

const page: Look = {
  path: '/offers', status: 200, empty: false, scriptErrors: [], notLoaded: [],
  lines: ['Tours', '0 trips available'], text: 'heading "Tours"\nparagraph "0 trips available"',
  tree: [
    { role: 'heading', name: 'Tours', text: 'Tours', children: [], headings: [] },
    { role: 'paragraph', name: '', text: '0 trips available', children: [], headings: ['Tours'] },
  ],
}

test('a named empty result is visible in the lines even when the table is missing', () => {
  const scope = { as, path: page.path, in: { heading: 'Tours' } }
  expect(select({ ...scope, lines: true }, page)).toEqual(value(['0 trips available']))
  expect(select({ ...scope, column: 'Time' }, page)).toMatchObject(nowhere)
  const target = { ...scope, role: 'button', name: 'Join' }
  expect(select(target, page)).toEqual({ state: 'not there', anchor: 'Tours' })
  for (const place of [{ heading: 'Cruises' }, { heading: 'Tours', record: 'Alps' }]) {
    expect(select({ ...target, in: place }, page)).toMatchObject(nowhere)
  }
  expect(select({ ...scope, in: { heading: 'Cruises' }, lines: true }, page)).toMatchObject(nowhere)
  for (const change of [
    { empty: true }, { tree: [] }, { path: '/elsewhere' }, { status: 502 },
    { scriptErrors: ['TypeError'] },
    { tree: [...page.tree, { role: 'iframe', name: '', text: '', headings: [], children: [] }] },
  ] satisfies Partial<Look>[]) {
    const partial = { ...page, ...change }
    expect(select({ ...scope, column: 'Time' }, partial)).not.toHaveProperty('notFound')
    expect(select(target, partial)).toMatchObject(incomplete)
    expect(select({ ...target, all: true }, partial)).toMatchObject(incomplete)
    expect(select({ ...scope, lines: true }, partial)).toMatchObject(incomplete)
  }
  // Whatever an error page shows, it isn't what somebody asked for. Even an empty one is an answer.
  for (const change of [{}, { empty: true, tree: [] }]) {
    const refused = { ...page, ...change, status: 404 }
    const readings: AppRead[] = [target, { ...target, all: true }, { ...scope, lines: true }, { ...scope, column: 'Time' }, { ...scope, term: 'Price' }]
    for (const reading of readings) {
      expect(select(reading, refused)).toEqual({ state: 'not there', reason: 'The page answered with HTTP 404.' })
    }
  }
})

test('failed resources leave values visible but never prove an empty result', () => {
  const scope = { as, in: { heading: 'Tours' } }
  const frame = { role: 'iframe', name: '', text: '', headings: [], children: [] }
  for (const failure of [
    { kind: 'request', path: '/schedule' },
    { kind: 'blocked', origin: 'https://maps.example' },
    { kind: 'response', path: '/account', status: 401 },
    { kind: 'response', path: '/map', status: 404 },
    { kind: 'response', path: '/routes', status: 502 },
  ] satisfies Look['notLoaded']) {
    const view = { ...page, notLoaded: [failure] }
    expect(select({ ...scope, lines: true }, view)).toEqual(value(['0 trips available']))
    expect(select({ as, lines: true }, view)).toEqual(value(page.lines))
    expect(select({ ...scope, role: 'paragraph', all: true }, view)).toEqual(value(['0 trips available']))
    // Only a control where the same requests failed can tell that something is missing.
    const unfinished = { ...incomplete, reason: 'The page did not load completely.' }
    const missing = { ...unfinished, notFound: 'item' }
    expect(select({ ...scope, role: 'button', name: 'Join' }, view)).toEqual(missing)
    expect(select({ ...scope, term: 'Price' }, view)).toEqual(missing)
    for (const reading of [
      { ...scope, column: 'Price' }, { ...scope, role: 'row', all: true },
      { as, in: { heading: 'Prices' }, term: 'Price' }, { as, in: { heading: 'Prices' }, role: 'button', name: 'Join' },
      { as, in: { heading: 'Prices' }, lines: true }, { as, in: { heading: 'Prices' }, role: 'button', all: true },
      { as, in: { heading: 'Tours', record: 'Alps' }, role: 'button', all: true },
    ] satisfies AppRead[]) {
      expect(select(reading, view)).toEqual({ ...unfinished, notFound: 'place' })
    }
    // Here the list itself was there and had no entry.
    const empty = { ...unfinished, notFound: 'entries' }
    expect(select({ ...scope, role: 'button', all: true }, view)).toEqual(empty)
    expect(select({ as, role: 'alert', all: true }, view)).toEqual(empty)
    expect(select({ ...scope, lines: true }, { ...view, lines: ['Tours'] })).toEqual(empty)
    expect(select({ as, lines: true }, { ...view, lines: [] })).toEqual(empty)
    for (const change of [{ status: 502 }, { empty: true }, { path: '/elsewhere' }]) {
      const other = select({ ...scope, role: 'button', name: 'Join', path: page.path }, { ...view, ...change })
      expect(other).toMatchObject(incomplete)
      expect(other).not.toHaveProperty('notFound')
    }
  }
  const blocked: Look = { ...page, notLoaded: [{ kind: 'blocked', origin: 'https://maps.example' }] }
  expect(select({ ...scope, lines: true }, { ...blocked, scriptErrors: ['TypeError'] })).toEqual(value(['0 trips available']))
  expect(select({ ...scope, role: 'paragraph' }, { ...blocked, tree: [...page.tree, frame] })).toEqual(value('0 trips available'))
})

test('duplicate or incomplete terms and headings cannot supply a single value', () => {
  const heading = page.tree[0]!
  const term = { ...heading, role: 'term', text: 'Price', headings: ['Tours'] }
  const definition = { ...term, role: 'definition', text: '14' }
  const price = { as, term: 'Price' }
  expect(select(price, { ...page, tree: [term, definition, term, definition] })).toEqual(more)
  expect(select(price, { ...page, tree: [term, definition, definition] })).toEqual(more)
  expect(select(price, { ...page, tree: [term, heading, definition] })).toMatchObject(incomplete)
  expect(select({ as, lines: true, in: { heading: 'Tours' } }, { ...page, tree: [heading, heading] })).toEqual(more)
})

test('one element goes by its nearest heading before it is looked for below the smaller ones', () => {
  const tours = page.tree[0]!
  const below = ['Tours', 'Evening']
  const evening = { ...tours, name: 'Evening', text: 'Evening', headings: ['Tours'] }
  const join = { ...tours, role: 'button', name: 'Join', text: 'Join tonight', headings: below }
  const price = [{ ...join, role: 'term', text: 'Price' }, { ...join, role: 'definition', text: '14' }]
  const view = { ...page, tree: [tours, evening, join, ...price] }
  const nearest = (nodes: Look['tree'], text: string) => nodes.map(node => ({ ...node, text: node.role === 'term' ? node.text : text, headings: ['Tours'] }))
  const both = { ...view, tree: [...view.tree, ...nearest([join], 'Join all'), ...nearest(price, '20')] }
  const button: AppRead = { as, role: 'button', name: 'Join', in: { heading: 'Tours' } }
  const cost: AppRead = { as, term: 'Price', in: { heading: 'Tours' } }
  expect(select(button, view)).toEqual(value('Join tonight'))
  expect(select(cost, view)).toEqual(value('14'))
  expect(select(button, both)).toEqual(value('Join all'))
  expect(select(cost, both)).toEqual(value('20'))
  expect(select({ ...button, all: true }, both)).toEqual(value(['Join tonight', 'Join all']))
  expect(select({ ...button, in: { heading: 'Evening', record: 'Tours' } }, both)).toEqual(value('Join tonight'))
})

test('an empty section under the requested parent anchors absence even without a child node', () => {
  const parent = page.tree[0]!
  const heading = { ...parent, name: 'Evening', text: 'Evening', headings: ['Tours'] }
  const target = { as, role: 'link', in: { heading: 'Evening', record: 'Tours' } }
  expect(select(target, { ...page, tree: [parent, heading] })).toEqual({ state: 'not there', anchor: 'Tours' })
  expect(select(target, { ...page, tree: [parent, { ...heading, headings: ['Other'] }] })).toMatchObject(incomplete)
})

test('scoped lines exclude an inline navigation label and stop at the next heading', () => {
  const heading = page.tree[0]!
  const nav = { ...heading, role: 'link' }
  const next = { ...heading, name: 'More', text: 'More' }
  const view = { ...page, tree: [nav, ...page.tree, next], lines: ['Home Tours More', ...page.lines, 'More', 'Open'] }
  expect(select({ as, lines: true, in: { heading: 'Tours' } }, view)).toEqual(value(['0 trips available']))
})

test('a link in the navigation and a button with the same label do not move a section boundary', async () => {
  await using app = await site(`<nav><a href="/">Home</a> <a href="#reviews">Reviews</a></nav>
    <h2>Trips</h2><p>5 trips available</p><button>List Trips</button> <button>Book Trips</button>
    <h2 id="reviews">Reviews</h2><p>0 reviews yet</p><button>Reviews</button>`)
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  const view = await client.open('/trips')
  const lines = (heading: string) => select({ as, lines: true, in: { heading } }, view)
  expect(lines('Trips')).toEqual(value(['5 trips available', 'List Trips Book Trips']))
  expect(lines('Reviews')).toEqual(value(['0 reviews yet', 'Reviews']))
})

test('a field can repeat a heading that also labels a button', async () => {
  await using app = await site(`<main><h2>Overview</h2><p>One trip</p>
    <h2>Sunset cruise</h2><p>Meet at six</p>
    <button>Change <span style="position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)">Sunset cruise</span></button>
    <form><input aria-label="Trip" value="Sunset cruise"></form>
    <h2>Seats</h2><p>Two left</p></main>`)
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  const view = await client.open('/trips')
  expect(select({ as, lines: true, in: { heading: 'Sunset cruise' } }, view)).toEqual(value(['Meet at six', 'Change', 'Sunset cruise']))
  expect(select({ as, lines: true, in: { heading: 'Overview' } }, view)).toEqual(value(['One trip']))
  expect(select({ as, role: 'textbox', name: 'Trip' }, view)).toEqual(value('Sunset cruise'))
})

const over = 'position:absolute;inset:0;width:100%;height:100%;margin:0;padding:0;opacity:0'
test.each([
  ['checkbox', '<label><input type="checkbox">Weekly summary</label>'],
  ['switch', '<label for="weekly">Weekly summary</label><button id="weekly" role="switch" aria-checked="true"></button>'],
  ['switch with a fallback role', `<p id="weekly">Weekly summary</p>
    <span role="switch checkbox" aria-labelledby="weekly" aria-checked="true" style="display:block;width:32px;height:16px"></span>`],
  ['submit input', '<p>Weekly summary</p><input type="submit" value="Weekly summary">'],
  ['button under a file input', `<div style="position:relative;width:fit-content"><button>Weekly summary</button><input type="file" aria-label="Attachment" style="${over}"></div>`],
])('a %s can repeat the heading above it', async (_, control) => {
  await using app = await site(`<main><h2>Language</h2><p>English</p>
    <h2>Weekly summary</h2><p>Sent on Fridays</p>${control}<h2>Theme</h2><p>Dark</p></main>`)
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  const view = await client.open('/settings')
  expect(select({ as, lines: true, in: { heading: 'Weekly summary' } }, view)).toEqual(value(['Sent on Fridays', 'Weekly summary']))
  expect(select({ as, lines: true, in: { heading: 'Language' } }, view)).toEqual(value(['English']))
})

test('a switch prints its state while its label repeats the heading', async () => {
  await using app = await site(`<main><h2>Language</h2><p>English</p>
    <h2>Snow alert</h2><p>Once a day</p><p id="alert">Snow alert</p>
    <button role="switch" aria-labelledby="alert" aria-checked="true"><span aria-hidden="true">On</span></button>
    <h2>Units</h2><p>Metric</p></main>`)
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  const view = await client.open('/settings')
  expect(select({ as, role: 'switch', name: 'Snow alert' }, view)).toEqual(value(true))
  expect(select({ as, lines: true, in: { heading: 'Snow alert' } }, view)).toEqual(value(['Once a day', 'Snow alert', 'On']))
  expect(select({ as, lines: true, in: { heading: 'Language' } }, view)).toEqual(value(['English']))
})

test('an editor prints a line before the heading even when a textarea repeats it afterwards', async () => {
  await using app = await site(`<main><h2>Draft</h2>
    <div role="textbox" aria-label="Preview" contenteditable>Day tours</div><p>Not published</p>
    <h2>Day tours</h2><textarea aria-label="Title">Day tours</textarea><p>Three seats</p></main>`)
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  const view = await client.open('/trips')
  expect(select({ as, lines: true, in: { heading: 'Draft' } }, view)).toEqual(value(['Day tours', 'Not published']))
  expect(select({ as, lines: true, in: { heading: 'Day tours' } }, view)).toEqual(value(['Three seats']))
})

test('a missing image after a refused form leaves the explanation under its heading readable', async () => {
  await using app = await site('<form method="post"><button>Join</button></form>',
    '<main><h1>Wait list closed</h1><p>No seats left.<br>Try tomorrow.</p></main><img src="/times" alt="Ferry">')
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  await client.open('/trips')
  await act(client, { as, do: 'click', role: 'button', name: 'Join' })
  const view = await client.look()
  expect(view.status).toBe(409)
  expect(view.notLoaded).toContainEqual({ kind: 'response', path: '/times', status: 404 })
  expect(select({ as, lines: true, in: { heading: 'Wait list closed' } }, view)).toEqual(value(['No seats left.', 'Try tomorrow.']))
})

test('a chat picture leaves the text of the main part readable when a fixed bar shares the root of the app', async () => {
  await using app = await site(`<!doctype html><style>body { margin: 0 } header, button { position: fixed; bottom: 0 }</style>
    <ferry-app><div><header><a href="/trips">Trips</a></header>
    <main><h1>Harbour</h1><h2>Wait list closed</h2><p>No seats left.</p></main>
    <button><img src="/times" alt="Open chat"></button></div></ferry-app>`)
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  const view = await client.open('/trips')
  expect(select({ as, lines: true, in: { heading: 'Wait list closed' } }, view)).toEqual(value(['No seats left.']))
})

test('image and icon labels can repeat both headings without moving the visible lines between them', async () => {
  await using app = await site(`<main><h1>Trips</h1><p>Five sailings</p><span aria-hidden="true">Today</span></main>
    <img alt="Pier" src="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'/%3E">
    <button aria-label="Trips"><svg aria-hidden="true"></svg></button>
    <aside><p aria-hidden="true">Map</p><h2>Pier</h2><p>West entrance</p></aside><button>Directions</button>`)
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  const view = await client.open('/trips')
  expect(view.lines).toEqual(['Trips', 'Five sailings', 'Today', 'Map', 'Pier', 'West entrance', 'Directions'])
  expect(select({ as, role: 'img', name: 'Pier' }, view)).toEqual(value('Pier'))
  expect(select({ as, role: 'button', name: 'Trips' }, view)).toEqual(value('Trips'))
  expect(select({ as, lines: true, in: { heading: 'Trips' } }, view)).toEqual(value(['Five sailings', 'Today']))
  expect(select({ as, lines: true, in: { heading: 'Pier' } }, view)).toEqual(value(['West entrance']))
})

test('a picture between two sections in a web component can have the same name as the next heading', async () => {
  await using app = await site(`<main><trip-list><template shadowrootmode="open">
    <h2>Departures</h2><p>At noon</p><img alt="Arrivals">
    <h2>Arrivals</h2><p>At dusk</p><button>Arrivals</button>
  </template></trip-list></main><button aria-label="Print"></button>`)
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal, javaScript: false })
  const view = await client.open('/trips')
  expect(select({ as, lines: true, in: { heading: 'Departures' } }, view)).toEqual(value(['At noon']))
  expect(select({ as, lines: true, in: { heading: 'Arrivals' } }, view)).toEqual(value(['At dusk', 'Arrivals']))
})

test.each([
  ['block', '<h2>Next<br>sailing</h2><p>Next sailing</p>'],
  ['inline-block', '<div><h2 style="display:inline-block; width:100%; margin:0">Next<br>sailing</h2></div><p aria-hidden="true">Next sailing</p>'],
])('a picture label and a paragraph repeating a split %s heading do not extend the previous section', async (_, title) => {
  await using app = await site(`<main><h2>Trips</h2><p>More Trips</p><img alt="Trips">
    ${title}<p>At noon</p></main>`)
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  const view = await client.open('/trips')
  expect(select({ as, lines: true, in: { heading: 'Trips' } }, view)).toEqual(value(['More Trips']))
  expect(select({ as, lines: true, in: { heading: 'Next sailing' } }, view)).toEqual(value(['Next sailing', 'At noon']))
})

test.each([
  ['paragraph', '<p>Dates</p>'],
  ['text editor', '<div role="textbox" contenteditable style="white-space:pre"> Dates </div>'],
])('an inline wrapper cannot turn a later %s into the heading', async (_, repeated) => {
  await using app = await site(`<main><h2>Trips</h2><p>Open</p>See <span><span role="heading" aria-level="2">Dates</span></span>
    ${repeated}<p>Tuesday</p></main><img alt="Map">`)
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address: app.url, proxy: app.url, signal })
  const view = await client.open('/trips')
  expect(select({ as, lines: true, in: { heading: 'Trips' } }, view)).toMatchObject(incomplete)
  expect(select({ as, lines: true, in: { heading: 'Dates' } }, view)).toMatchObject(incomplete)
})

function onWire(selected: Selection) {
  const visit = {
    id: 'test', attempt: { id: 'trip', purpose: 'look' }, build: 'after',
    person: as, place: '/cost', record: 'offer', field: ['price'],
  }
  expect(Reading.parse({ ...visit, ...selected })).toEqual({ ...visit, ...selected })
  return selected
}

test('only the named result in the right tab supplies a field, including false, zero and an answered dialog', () => {
  const dialog = { text: 'Book now?', answer: 'dismiss' } as const
  const results = new Map<string, SavedResult>([
    ['press', { as, tab: 'shortlist', result: { outcome: 'done', loaded: false, scrollBefore: 10.5, scrollAfter: 0, dialog } }],
    ['other', { as, result: { outcome: 'done', loaded: true } }],
    ['failed', { as, result: { outcome: 'unknown', because: 'The tab closed.' } }],
  ])
  const reading = { as, result: 'press', tab: 'shortlist' }
  for (const [field, expected] of [['loaded', false], ['scrollBefore', 10.5], ['scrollAfter', 0], ['dialog', dialog]] as const) {
    expect(onWire(select({ ...reading, field }, results))).toEqual(value(expected))
  }
  expect(select({ ...reading, as: 'Pete', field: 'loaded' }, results)).toMatchObject(incomplete)
  expect(select({ ...reading, tab: 'main', field: 'loaded' }, results)).toMatchObject(incomplete)
  expect(select({ as, result: 'other', field: 'dialog' }, results)).toEqual({ state: 'not there' })
  for (const result of ['failed', 'absent']) expect(select({ as, result, field: 'loaded' }, results)).toMatchObject(incomplete)
})

test('reply projections retain numeric tokens, nested types, escaped keys and a single carriage return', () => {
  const text = '{"costs": [9007199254740993,{"x/y~":1.23000e+400,"":null,"note":"one\\rtwo"}]}'
  const result = 'offers'
  const body = { as, result, field: 'body' } satisfies AppRead
  const saved: SavedResult = { as, result: { outcome: 'done', status: 200 }, body: Buffer.from(text) }
  const results = new Map([[result, saved]])
  const project = (pointer: string) => onWire(select({ ...body, pointer }, results))
  expect(select({ ...body, field: 'status' }, results)).toEqual(value(200))
  expect(select(body, results)).toEqual({ state: 'read', value: text })
  expect(project('')).toEqual({ state: 'read', value: text })
  expect(project('/costs/0')).toEqual({ state: 'read', value: '9007199254740993' })
  expect(project('/costs/1/x~1y~0')).toEqual({ state: 'read', value: '1.23000e+400' })
  expect(project('/costs/1/')).toEqual(value(null))
  expect(project('/costs/1/note')).toEqual(value('one\rtwo'))
  expect(project('/costs')).toEqual({ state: 'read', value: '[9007199254740993,{"x/y~":1.23000e+400,"":null,"note":"one\\rtwo"}]' })
  for (const part of ['2', '01', 'length', '0/rawJSON', '1/constructor']) {
    expect(project('/costs/' + part)).toEqual({ state: 'not there' })
  }
  const denied: SavedResult = { as, result: { outcome: 'done', status: 403 }, body: Buffer.from('{"error":"Members only"}') }
  const answers = new Map([[result, denied]])
  expect(select({ ...body, pointer: '/error' }, answers)).toEqual(value('Members only'))
  expect(select({ ...body, pointer: '/costs' }, answers)).toEqual({ state: 'not there', reason: 'The error reply lacks this field.' })
  for (const bytes of [Buffer.of(0xff), Buffer.from('{"x":1,"x":2}'), Buffer.from('{"x":'), undefined]) {
    expect(select({ ...body, pointer: '/x' }, new Map([[result, { ...saved, body: bytes }]]))).toMatchObject(incomplete)
  }
})

test('a reply that is no JSON is read as its text', () => {
  const body = { as: 'Ida', result: 'order', field: 'body' } satisfies AppRead
  const reply = (text: string, reading: AppRead = body) =>
    select(reading, new Map([['order', { as: 'Ida', result: { outcome: 'done', status: 422 }, body: Buffer.from(text) }]]))
  const page = '<h1>Not ordered</h1>\n<p role="alert">At most 5 copies.</p>'
  for (const text of [page, 'At most 5 copies.', 'title,copies\r\nTide,5\r\n', '']) expect(reply(text)).toEqual(value(text))
  expect(reply('{"copies":5,"copies":6}')).toMatchObject(incomplete)
  expect(reply(page, { ...body, pointer: '/copies' })).toMatchObject(incomplete)
  expect(reply(page.repeat(500))).toEqual({ state: 'not read', reason: 'The reply is no JSON and has more than 25,000 characters.' })
})
