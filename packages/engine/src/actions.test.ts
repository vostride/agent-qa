import { once } from 'node:events'
import { mkdtempDisposable, readFile, readdir } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { setTimeout } from 'node:timers/promises'
import { StepReply, StepResult } from '@vostride/protocol/worker'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { act, clickable, file } from './actions.ts'
import { pageFor, person, start, type Look, type PageNode, type Person } from './context.ts'
import { all } from './controls.ts'

const { signal } = new AbortController()
let browser: Awaited<ReturnType<typeof start>>

const as = 'reader'
const button = { as, do: 'click', role: 'button', name: 'Reserve' } as const

function find(view: Look, role: string, name: string): PageNode {
  return all(view.tree).find(node => node.role === role && node.name === name)!
}

async function done(client: Person, step: Parameters<typeof act>[1]) {
  const { result, view } = await act(client, step)
  expect(StepReply.parse(result)).toMatchObject({ outcome: 'done' })
  expect(view).toBeDefined()
  return { result, view: view! }
}

beforeAll(async () => {
  browser = await start(signal)
})
afterAll(async () => {
  await browser?.close()
})

async function site(answer: (path: string, response: ServerResponse, request: IncomingMessage) => void) {
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    answer(new URL(request.url!, 'http://' + request.headers.host).pathname, response, request)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No HTTP listener')
  const proxy = 'http://127.0.0.1:' + address.port
  return Object.assign(server, { settings: { address: proxy, proxy, signal } })
}

test.each([
  { limit: 30, privateInput: undefined, shown: 'sample phrase' },
  { limit: 8, privateInput: 'withheld' as const, shown: '[private]' },
])('showing a password keeps it out of looks and pictures even when its label changes (maxlength $limit)', async ({ limit, privateInput, shown }) => {
  await using app = await site((_, response) => response.end(`
    <input aria-label="Code" id="code" type="password" maxlength="${limit}">
    <button onclick="code.type='text';code.ariaLabel='Shown code'">Show</button>`))
  await using client = await person(browser, app.settings)
  await client.open('/')
  const field = { as, do: 'type', role: 'textbox', name: 'Code' } as const
  const text = 'sample phrase'
  await done(client, { ...field, text, privateInput })
  const { view } = await done(client, { ...button, name: 'Show' })
  expect(find(view, 'textbox', 'Shown code').text).toBe(shown)
  const look = await client.look('main', signal, true)
  expect(look.text).not.toContain(text.slice(0, limit))
  expect(find(look, 'textbox', 'Shown code').text).toBe('[private]')
  const page = await pageFor(client)
  const input = page.getByLabel('Shown code')
  expect(await input.inputValue()).toBe(text.slice(0, limit))
  const expected = await page.screenshot({ fullPage: true, mask: [input] })
  expect((await client.picture()).equals(expected)).toBe(true)
})

test('Back can restore a private input in a text field without hiding another field with the same name', async () => {
  await using app = await site((path, response) => response.end(path === '/'
    ? '<form method="post" action="/orders"><label>Code <input name="code"></label><button>Enter</button></form>'
    : '<label>Code <input value="public reference"></label>'))
  await using client = await person(browser, app.settings)
  await client.open('/')
  await done(client, { as, do: 'type', role: 'textbox', name: 'Code', text: 'sample phrase', privateInput: 'withheld' })
  const { view } = await done(client, { ...button, name: 'Enter' })
  expect(find(view, 'textbox', 'Code').value).toBe('public reference')
  const back = await done(client, { as, do: 'back' })
  const page = await pageFor(client)
  expect(await page.getByLabel('Code').inputValue()).toBe('sample phrase')
  expect(find(back.view, 'textbox', 'Code').text).toBe('[private]')
})

test('Back stays on the first page of a tab instead of leaving the app', async () => {
  await using app = await site((path, response) => response.end(`<h1>${path === '/' ? 'Desk' : 'Orders'}</h1><a href="/orders">Orders</a>`))
  await using client = await person(browser, app.settings)
  await client.open('/')
  const back = { as, do: 'back' } as const
  expect(await act(client, back)).toMatchObject({
    result: { outcome: 'not sent', because: 'There is no earlier page in this tab.', changed: false }, view: { path: '/' },
  })
  await done(client, { as, do: 'click', role: 'link', name: 'Orders' })
  expect((await done(client, back)).view.path).toBe('/')
})

test.each([
  ['switches to password', `this.type='password'`], ['gives way to a password field', `this.outerHTML='<input type=password>'`],
  ['stays hidden behind a password field', `this.hidden=true; masked.hidden=false; masked.value=this.value`],
])('a field that %s while typing cannot make its input public', async (_name, oninput) => {
  await using app = await site((_, response) => response.end(`<label>Code <input oninput="${oninput}"></label>
    <input hidden id="masked" type="password" aria-label="Code">`))
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result, view } = await done(client, { as, do: 'type', role: 'textbox', name: 'Code', text: 'sample phrase' })
  expect(find(view, 'textbox', 'Code').text).toBe('[private]')
  expect(result).not.toHaveProperty('visibleInput')
})

test('a password that is also typed as the user name hides neither the name nor another field holding it', async () => {
  await using app = await site((path, response) => response.end(path === '/'
    ? '<form action="/desk"><label>User <input name="user"></label><label>Password <input type="password"></label><button>Enter</button></form>'
    : '<label>User <input value="maple"></label><label>Tree <select><option>maple</select></label>'))
  await using client = await person(browser, app.settings)
  await client.open('/')
  const field = { as, do: 'type', role: 'textbox', text: 'maple' } as const
  expect((await done(client, { ...field, name: 'User' })).result).toMatchObject({ visibleInput: true })
  expect((await done(client, { ...field, name: 'Password' })).result).not.toHaveProperty('visibleInput')
  await done(client, { ...button, name: 'Enter' })
  const look = await client.look('main', signal, true)
  expect(find(look, 'textbox', 'User').value).toBe('maple')
  expect(find(look, 'combobox', 'Tree').value).toBe('maple')
})

test.each([
  ['its label counts the letters', '<label>Item <b id="count">0</b><input oninput="count.textContent = this.value.length"></label>', 'Item 0', undefined],
  ['another line with the same label appears', `<div oninput="this.append(line.cloneNode(true).content)"><label>Item <input></label></div>
    <template id="line"><label>Item <input></label></template>`, 'Item', undefined],
  ['it named its row', '<table><tr><td><input aria-label="Item" value="Oak"></td></tr><tr><td>Elm</td></tr></table>', 'Item', { record: 'Oak' }],
])('an ordinary field stays readable when %s', async (_name, html, name, place) => {
  await using app = await site((_, response) => response.end(html))
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result } = await done(client, { as, do: 'type', role: 'textbox', name, text: 'Birch', in: place })
  expect(result).toMatchObject({ visibleInput: true })
  expect((await client.look('main', signal, true)).text).toContain('[value="Birch"]')
})

test('a delayed sign-in finishes before the next visit, which reads the page filled by a script', async () => {
  let logins = 0
  await using app = await site(async (path, response, request) => {
    if (path === '/enter') {
      response.end(`<script>onload = () => {
        setTimeout(() => fetch('/ticket'), 30)
        fetch('/news')
        setTimeout(() => fetch('/news'), 60)
      }</script>`)
    } else if (path === '/news') {
      response.writeHead(200).write('Updates')
    } else if (path === '/ticket') {
      logins++
      await setTimeout(1050)
      response.writeHead(200, { 'Set-Cookie': 'reader=here; Path=/; HttpOnly' }).end()
    } else if (path === '/book') {
      await setTimeout(80)
      response.end('Wildflowers')
    } else if (request.headers.cookie) {
      response.end(`<h1>Loading</h1><script>
        fetch('/book').then(r => r.text()).then(title => document.querySelector('h1').textContent = title)
      </script>`)
    } else response.end('<h1>Guest</h1>')
  })
  await using reader = await person(browser, { ...app.settings, signIn: '/enter' })
  expect((await reader.open('/')).lines).toEqual(['Wildflowers'])
  expect(logins).toBe(1)
})

test('opening a page waits for a slow update but not for the next long poll', async () => {
  let polls = 0
  await using app = await site(async (path, response) => {
    if (path === '/') {
      response.end(`<h1>Connecting</h1><script>
        async function watch() {
          for (;;) document.querySelector('h1').textContent = await (await fetch('/platform')).text()
        }
        watch()
      </script>`)
    } else if (path === '/platform') {
      if (++polls === 1) {
        await setTimeout(16_000)
        response.end('Arriving')
      } else if (polls === 2) response.end('Platform B')
    }
  })
  await using client = await person(browser, { ...app.settings, signal: AbortSignal.timeout(30_000) })
  expect((await client.open('/')).lines).toEqual(['Platform B'])
  await expect.poll(() => polls).toBe(3)
})

test('a poll does not cut short the wait for another response body', async () => {
  let polls = 0
  await using app = await site(async (path, response) => {
    if (path === '/') {
      response.end(`<h1>Loading</h1><script>
        async function watch() {
          for (;;) await (await fetch('/news')).text()
        }
        fetch('/platform').then(r => r.text()).then(name => document.querySelector('h1').textContent = name)
        watch()
      </script>`)
    } else if (path === '/news') {
      if (++polls <= 2) response.end('No changes')
    } else if (path === '/platform') {
      response.write('Platform ')
      await setTimeout(500)
      response.end('D')
    }
  })
  await using client = await person(browser, { ...app.settings, signal: AbortSignal.timeout(10_000) })
  expect((await client.open('/')).lines).toEqual(['Platform D'])
  await expect.poll(() => polls).toBe(3)
})

test('a click waits for both parts of a page that fetch the same list at once', async () => {
  let reads = 0
  await using app = await site(async (path, response) => {
    if (path === '/') {
      response.end(`<button onclick="show()">Departures</button><p></p><ul></ul><script>
        const trains = () => fetch('/trains').then(r => r.json())
        function show() {
          trains().then(names => document.querySelector('p').textContent = names.length + ' trains')
          trains().then(names => document.querySelector('ul').innerHTML =
            names.map(name => '<li><button>Board ' + name + '</button></li>').join(''))
        }
      </script>`)
    } else if (path === '/trains') {
      await setTimeout(++reads === 1 ? 200 : 1200)
      response.end('["Cedar","Pine"]')
    }
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { view } = await done(client, { ...button, name: 'Departures' })
  expect(view.lines).toContain('2 trains')
  await done(client, { ...button, name: 'Board Pine' })
  expect(reads).toBe(2)
})

test('a click waits for the list when both parts of a page have to renew their sign-in first', async () => {
  let reads = 0
  await using app = await site(async (path, response, request) => {
    if (path === '/') {
      response.end(`<button onclick="show()">Departures</button><p></p><ul></ul><script>
        async function trains() {
          const reply = await fetch('/trains')
          if (reply.status !== 401) return reply.json()
          await fetch('/renew', { method: 'POST' })
          return (await fetch('/trains', { headers: { Authorization: 'renewed' } })).json()
        }
        function show() {
          trains().then(names => document.querySelector('p').textContent = names.length + ' trains')
          trains().then(names => document.querySelector('ul').innerHTML =
            names.map(name => '<li><button>Board ' + name + '</button></li>').join(''))
        }
      </script>`)
    } else if (path === '/trains') {
      reads++
      await setTimeout(request.headers.authorization ? 1200 : 300)
      response.writeHead(request.headers.authorization ? 200 : 401).end('["Cedar","Pine"]')
    } else response.end()
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { view } = await done(client, { ...button, name: 'Departures' })
  expect(view.lines).toContain('2 trains')
  await done(client, { ...button, name: 'Board Pine' })
  expect(reads).toBe(4)
})

test('a page can keep polling at intervals before the first reply arrives', async () => {
  let polls = 0
  await using app = await site((path, response) => {
    if (path === '/updates') polls++
    if (path === '/') response.end(`<h1>Arrivals</h1><script>
      const check = () => fetch('/updates', { cache: 'no-store' })
      check()
      setInterval(check, 1000)
    </script>`)
  })
  await using client = await person(browser, { ...app.settings, signal: AbortSignal.timeout(10_000) })
  expect((await client.open('/')).lines).toEqual(['Arrivals'])
  await expect.poll(() => polls).toBeGreaterThanOrEqual(2)
})

test('a click waits for a retry while another request repeats after every reply', async () => {
  let tries = 0
  let polls = 0
  await using app = await site(async (path, response) => {
    if (path === '/') {
      response.end(`<button onclick="show()">Departures</button><p></p><script>
        async function watch() {
          for (;;) await (await fetch('/news')).text()
        }
        async function show() {
          watch()
          let train = await fetch('/train')
          if (train.status === 401) train = await fetch('/train')
          document.querySelector('p').textContent = await train.text()
        }
      </script>`)
    } else if (path === '/news') {
      if (++polls > 2) return
      await setTimeout(300)
      response.end('No changes')
    } else if (path === '/train') {
      if (++tries === 1) return response.writeHead(401).write('Try again')
      await setTimeout(1050)
      response.end('Harbour')
    }
  })
  await using client = await person(browser, { ...app.settings, signal: AbortSignal.timeout(10_000) })
  await client.open('/')
  const { view } = await done(client, { ...button, name: 'Departures' })
  expect(view.lines).toContain('Harbour')
  await expect.poll(() => polls).toBe(3)
})

test('a click waits for the result at the address it just wrote to', async () => {
  let reads = 0
  await using app = await site(async (path, response, request) => {
    if (path === '/') {
      response.end(`<button onclick="printTicket()">Print</button><p></p><script>
        async function printTicket() {
          await fetch('/ticket', { method: 'POST' })
          let ticket
          do { ticket = await (await fetch('/ticket')).text() } while (ticket === 'Printing')
          document.querySelector('p').textContent = ticket
        }
      </script>`)
    } else if (request.method === 'POST') response.end()
    else if (++reads < 3) response.end('Printing')
    else {
      await setTimeout(500)
      response.end('Seat 15')
    }
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { view } = await done(client, { ...button, name: 'Print' })
  expect(view.lines).toContain('Seat 15')
})

// Based on agent-qa's strict-match and skipped web click tests, with exact entries and headings.
test.each([true, false])('only the exact button under both headings acts with scripts %s', async javaScript => {
  const sent: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') {
      sent.push(path)
      response.end('Reserved')
      return
    }
    response.end(['Birch', 'Pine'].map(title => `
      <h1 style="margin-top: 1100px">${title}</h1><h2>Circulation</h2>
      <form action="/${title}" method="post">
        <button>Reserve</button><button formaction="/all">Reserve everything</button>
      </form>`).join(''))
  })
  await using client = await person(browser, { ...app.settings, javaScript })
  await done(client, { as, do: 'open', path: '/' })
  for (const target of [button, { ...button, in: { heading: 'Circulation' } }, { ...button, name: 'reserve' },
    { ...button, role: 'link' }, { ...button, in: { heading: 'Birch' } }, { ...button, in: { record: 'Pin' } }]) {
    const { result, view } = await act(client, target)
    expect(StepResult.parse(result)).toMatchObject({ outcome: 'not sent', after: { path: '/' } })
    expect(view?.lines).toContain('Birch')
  }
  expect(sent).toEqual([])
  const { result } = await done(client, { ...button, in: { heading: 'Circulation', record: 'Pine' } })
  expect(result).toMatchObject({ loaded: true, changed: true, after: { path: '/Pine' },
    form: { path: '/', button: 'Reserve', outcome: 'accepted' } })
  expect(sent).toEqual(['/Pine'])
})

test.each([true, false])('edit, submit with Enter, go Back and resubmit without retyping with scripts %s', async javaScript => {
  const sent: string[] = []
  await using app = await site(async (path, response, request) => {
    if (path === '/update') {
      sent.push(await text(request))
      await setTimeout(125)
      if (sent.length === 1) response.writeHead(409).end('<p>Try a newer copy</p>')
      else response.writeHead(303, { location: '/saved' }).end()
    } else if (path === '/saved') response.end('<h1>Changed</h1>')
    else response.end(`
      <form action="/update" method="post">
        <label>Edition <select name="volume"><option value="i">One</option><option value="ii">Two</option></select></label>
        <label><input name="notes" type="checkbox">With notes</label>
        <label>Copies <input name="count" type="number" value="4"></label>
        <button aria-labelledby="title">Confirm</button><button>Save with notes</button>
      </form><span id="title">Save {edition}</span>`)
  })
  await using client = await person(browser, { ...app.settings, javaScript })
  await client.open('/home')
  const tab = 'shelf'
  await done(client, { as, tab, do: 'open', path: '/edit?set=1' })
  const choose = { as, tab, do: 'choose', role: 'combobox', name: 'Edition', option: 'Two' } as const
  const check = { as, tab, do: 'check', role: 'checkbox', name: 'With notes' } as const
  const type = { as, tab, do: 'type', role: 'spinbutton', name: 'Copies', text: '6' } as const
  for (const step of [choose, check, { ...check, do: 'uncheck' } as const, type]) {
    await done(client, step)
    expect((await act(client, step)).result).toMatchObject({ outcome: 'not sent', because: expect.stringMatching(/already/) })
  }
  const first = await done(client, { as, tab, do: 'press', key: 'Enter' })
  const source = { path: '/edit?set=1', button: 'Save {edition}' }
  expect(first.result).toMatchObject({
    form: { ...source, outcome: 'refused' }, loaded: true, after: { path: '/update', status: 409 },
  })
  expect(first.view.lines).toEqual(['Try a newer copy'])
  const { view } = await done(client, { as, tab, do: 'back' })
  expect(find(view, 'spinbutton', 'Copies').value).toBe('6')
  const second = await done(client, { ...button, tab, name: source.button })
  expect(second.result).toMatchObject({ form: { ...source, outcome: 'accepted' }, after: { path: '/saved' } })
  expect(sent).toEqual(['volume=ii&count=6', 'volume=ii&count=6'])
  expect((await client.look()).path).toBe('/home')
})

test.each([true, false])('a cover and a disabled button are reported without clicking with scripts %s', async javaScript => {
  const visits: string[] = []
  await using app = await site((path, response) => {
    visits.push(path)
    response.end(`<form action="/reserve">
      <button>Reserve</button><button disabled>Postpone</button><button>Leave</button>
      <div role="alert" style="position:fixed;inset:0;background:white">Printing in progress</div>
    </form>`)
  })
  await using client = await person(browser, { ...app.settings, javaScript })
  const view = await client.open('/')
  expect(await clickable(client, find(view, 'button', 'Reserve'))).toEqual({
    clickable: false, blockedBy: 'alert “Printing in progress”',
  })
  expect(await clickable(client, find(view, 'button', 'Postpone'))).toMatchObject({ clickable: false })
  expect((await act(client, button)).result).toMatchObject({
    outcome: 'not sent', blockedBy: 'alert “Printing in progress”',
  })
  const page = await pageFor(client)
  await page.getByRole('alert').evaluate(node => node.remove())
  expect(await clickable(client, find(await client.look(), 'button', 'Leave'))).toMatchObject({ clickable: true })
  expect(visits).toEqual(['/'])
})

test('a click waits for an app that takes a second to react to the pointer', async () => {
  const sent: string[] = []
  await using app = await site((path, response) => {
    if (path === '/reserve') sent.push(path)
    response.end(`<h1>Seats</h1><form action="/reserve">
      <button onpointerenter="for (const end = performance.now() + 1000; performance.now() < end;);">Reserve</button></form>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  await done(client, button)
  expect(sent).toEqual(['/reserve'])
})

test('a changed, unstable, ambiguous or covered button gets no click', async () => {
  const sent: string[] = []
  const pages = {
    heading: `document.querySelector('h1').textContent = 'Maple'`,
    row: `document.querySelector('span').textContent = 'West'`,
    unstable: 'this.replaceWith(this.cloneNode(true))',
    redirected: 'this.form.action = "/other"; this.removeAttribute("onpointerenter"); this.replaceWith(this.cloneNode(true))',
    duplicate: 'this.after(this.cloneNode(true))',
    overlay: 'document.querySelector("aside").hidden = false',
  }
  await using app = await site((path, response) => {
    if (path === '/reserve' || path === '/other') {
      sent.push(path)
      return response.end('Reserved')
    }
    const change = pages[path.slice(1) as keyof typeof pages]
    response.end(`<h1>Spruce</h1><h2>Circulation</h2>
      <ul><li><span>East</span><form action="/reserve">
        <button onpointerenter='${change.replaceAll("'", '&apos;')}'>Reserve</button>
      </form></li></ul>
      <aside hidden style="position: fixed; inset: 0">Closed today</aside>`)
  })
  await using client = await person(browser, app.settings)
  for (const name of Object.keys(pages)) {
    await client.open('/' + name)
    const { result, view } = await act(client, { ...button, in: { heading: 'Circulation', record: 'Spruce' } })
    expect([name, result.outcome]).toEqual([name, 'not sent'])
    if (name === 'heading') expect(view?.text).toContain('Maple')
    if (name === 'row') expect(view?.text).toContain('West')
    if (name === 'overlay') expect(result.blockedBy).toContain('Closed today')
  }
  expect(sent).toEqual([])
})

test.each([
  ['visibility', 'visibility: hidden', 'visibility: visible', '', 'Juniper'],
  ['display', 'display: none', 'display: inline', '', 'Juniper Free Details'],
  ['a fade and redraw', 'visibility: hidden', 'visibility: visible; transition: visibility .2s',
    'rows.innerHTML = rows.innerHTML', 'Juniper'],
  ['a new button', '', '', `tools.innerHTML = '<button>Print</button>'`, 'Juniper'],
  ['a named icon', '', '', `tools.innerHTML = '<button aria-label="Print"><svg width="14" height="14"></svg></button>'`, 'Juniper'],
  ['a new link', '', '', `tools.innerHTML = '<a href="/print">Print</a>'`, 'Juniper'],
  ['a late button', '', '', `setTimeout(() => { tools.innerHTML = '<button>Print</button>' }, 40)`, 'Juniper'],
  ['a new submit field', '', '', `tools.innerHTML = '<input type="submit" value="Print">'`, 'Juniper'],
])('a row can show another action on hover with %s', async (_kind, hidden, shown, enter, record) => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') {
      requests.push(path)
      return response.end('Details')
    }
    response.end(`<style>#tools { ${hidden} } tr:hover #tools { ${shown} }</style>
      <table><tbody id="rows">
        <tr><td>Laurel<td>Free<td><a href="/laurel">Details</a>
        <tr><td>Juniper<td>Free<td><span id="tools">${hidden && '<button>Print</button>'}</span> <a href="/juniper">Details</a>
      </tbody></table>
      <script>rows.addEventListener('pointerover', () => { ${enter} }, { once: true })</script>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  await done(client, { as, do: 'click', name: 'Details', role: 'link', in: { record } })
  expect(requests).toEqual(['/juniper'])
})

test.each(['tab', 'treeitem', 'option', 'link'])('a %s can show a button of its own on hover', async role => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') requests.push(path)
    response.end(`<style>div:not(:hover) > button { display: none }</style>${['Laurel', 'Juniper'].map(name => `
      <div role="${role}" tabindex="0" onclick="location.href='/${name}'">${name} <button aria-label="Close">×</button></div>`).join('')}`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  await done(client, { as, do: 'click', name: 'Juniper', role })
  expect(requests).toEqual(['/Juniper'])
})

test.each(['inside', 'beside', 'right behind'])('a list item reveals a hint %s its link on hover', async where => {
  const hint = where === 'right behind' ? '<span>in another tab</span>' : '<span> in another tab</span>'
  await using app = await site((path, response) => response.end(path === '/' ? `
    <style>li:not(:hover) span { display: none }</style>
    <ul><li>Tea <a href="/tea">Details</a></li>
      <li>Coffee <a href="/coffee">Details${where === 'beside' ? '' : hint}</a>${where === 'beside' ? hint : ''}</li></ul>` : 'Details'))
  await using client = await person(browser, { ...app.settings, javaScript: false })
  await client.open('/')
  const { view } = await done(client, { as, do: 'click', name: 'Details', role: 'link', in: { record: 'Coffee Details' } })
  expect(view.path).toBe('/coffee')
})

test.each([
  ['a button beside the name', 'tr:not(:hover) .more { display: none }', 'Juniper <button class="more">Print</button>', 'Free'],
  ['a date that makes room for a button', 'tr:not(:hover) .more, tr:hover .date { display: none }',
    'Juniper', '<span class="date">12 May</span><button class="more">Print</button>'],
  ['an arrow written by CSS', 'a:hover::after { content: " →" }', 'Juniper', 'Free'],
  ['a tooltip written by CSS', 'td:hover::after { content: attr(data-tip) }', 'Juniper', 'Free'],
  ['a hint right behind the name', 'tr:not(:hover) .more { display: none }', 'Juniper<span class="more">copy</span>', 'Free'],
  ['a date right behind the status', 'tr:hover .date { visibility: hidden }', 'Juniper', 'Seat F Free<span class="date">12 May</span>'],
  ['an icon with a title', 'tr:not(:hover) .more { display: none }', 'Juniper',
    'Free <button class="more"><svg width="14" height="14"><title>Print</title></svg></button>'],
  ['a submit field', 'tr:not(:hover) .more { display: none }', 'Juniper', 'Free <input class="more" type="submit" value="Print">'],
  ['fields and a list', 'tr:not(:hover) .more { display: none }', 'Juniper', `Free <span class="more"><input size="2" value="1" aria-label="Copies">
    <input type="password" size="4" value="maple" aria-label="Code"> <select aria-label="Send"><option>By post<option>By mail</select></span>`],
])('a row stays the same on hover beside %s', async (_kind, css, name, state) => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') requests.push(path)
    response.end(`<style>${css}</style><table><tr><td>Laurel<td>Free<td><a href="/laurel">Details</a>
      <tr><td>${name}<td>${state}<td data-tip="Opens the booking"><a href="/juniper">Details</a></table>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  await done(client, { as, do: 'click', name: 'Details', role: 'link', in: { record: 'Juniper' } })
  expect(requests).toEqual(['/juniper'])
})

test.each(['Read now', 'Read more'])('a hint makes Read into Read more beside a new %s button', async other => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') requests.push(path)
    response.end(`<style>tr:not(:hover) .more { display: none }</style><table><tr><td>Note 2<td>
      <button onclick="location.href='/note'">Read<span class="more"> more</span></button>
      <button class="more" onclick="location.href='/other'">${other}</button></table>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result } = await act(client, { ...button, name: 'Read', in: { record: 'Note 2' } })
  expect(requests).toEqual(other === 'Read more' ? [] : ['/note'])
  expect(result.outcome).toBe(other === 'Read more' ? 'not sent' : 'done')
})

test('a list redrawn under the pointer can show a button in place of a date', async () => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') requests.push(path)
    response.end(`<style>li:not(:hover) .more, li:hover .date { display: none }</style><ul id="list"><li>Juniper
      <button onclick="location.href='/juniper'">Reserve</button> <span class="date">12 May</span><button class="more">Move</button></li></ul>
      <script>list.addEventListener('mousemove', () => { list.innerHTML = list.innerHTML }, { once: true })</script>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  await done(client, { ...button, in: { record: 'Juniper Reserve 12 May' } })
  expect(requests).toEqual(['/juniper'])
})

test.each([
  ['Ticket 1 Reserve', { record: 'Ticket 1 Reserve' }, (n: number) => `Ticket ${n}`],
  ['a heading', { heading: 'Ticket 1' }, (n: number) => `<h3>Ticket ${n} <button class="more">Print</button></h3>`],
])('hover finds ticket 1 again by %s beside tickets 11 and 12', async (_kind, place, title) => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') requests.push(path)
    response.end(`<style>li:not(:hover) .more { visibility: hidden }</style><ul>${[12, 1, 11].map(n =>
      `<li>${title(n)} <button onclick="location.href='/${n}'">Reserve</button> <button class="more">Move</button></li>`).join('')}</ul>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  await done(client, { ...button, in: place })
  expect(requests).toEqual(['/1'])
})

test.each([
  ["state.textContent = 'Paid in May'", 'Paid'],
  ["state.textContent = '15 left'", '5 left'],
  ['warning.hidden = false', 'Open'],
  ['first.remove()', 'Free'],
  ['first.remove()', 'Free', '<a href="/tickets/12/edit">Edit</a>'],
  ['first.remove()', 'Free', '<button>Show 2 files</button>'],
  ['first.remove()', 'Free', '<button aria-label="2">2</button>'],
  ['warning.hidden = false', 'Free', '<button>Notify</button>'],
  ["state.textContent = 'Paid today'", 'Paid', '<a href="/today">Edit</a>'],
  ["state.textContent = 'Free today'", 'Free', '<span>Free today</span>'],
])('showing another action or hint cannot hide a change since the first reading (%#)', async (change, state, more = '<button>Move</button>') => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') requests.push(path)
    response.end(`<style>li:not(:hover) .more { visibility: hidden } li > button:first-of-type { float: right }</style><ul>
      <li id="first">Ticket 1 <span id="warning" hidden>Not </span><span id="state">${state}</span>
        <button onclick="location.href='/1'">Reserve</button> <span class="more">${more}</span></li>
      <li>Ticket 12 Free <button onclick="location.href='/12'">Reserve</button> <span class="more">${more}</span></li></ul>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const page = await pageFor(client)
  const read = page.ariaSnapshotJSON.bind(page)
  vi.spyOn(page, 'ariaSnapshotJSON').mockImplementationOnce(async options => {
    const snapshot = await read(options)
    await page.evaluate(change)
    return snapshot
  })
  const { result } = await act(client, { ...button, in: { record: `Ticket 1 ${state} Reserve` } })
  expect(requests).toEqual([])
  expect(result.outcome).toBe('not sent')
})

test.each([
  'warning.hidden = false',
  "state.textContent = 'Not free'",
  "state.textContent = 'Free today'",
  "choose.textContent = 'Reserve again'",
  "choose.value = 'laurel'",
  "choose.form.action = '/laurel'",
  "rows.innerHTML = rows.innerHTML.replace('Juniper', 'Juniper North')",
  'tools.after(choose.cloneNode(true))',
  "state.className = 'sold'",
  "tools.setAttribute('aria-label', 'Locked')",
])('showing another action cannot disguise a changed or ambiguous row (%#)', async change => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') requests.push(path)
    response.end(`<style>tr:not(:hover) #tools { visibility: hidden } .sold::after { content: " until noon" }</style>
      <form method="post" action="/reserve"><table><tbody id="rows"><tr>
        <td>Juniper<td id="state"><span id="warning" hidden>Not </span>Free<td><button id="choose" name="seat" value="juniper">Reserve</button>
        <button id="tools" type="button">Print</button></table></form>
      <script>rows.addEventListener('pointerover', () => { ${change} }, { once: true })</script>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result } = await act(client, button)
  expect(requests).toEqual([])
  expect(result.outcome).toBe('not sent')
})

test('a form cannot change destination while a second button is still fading in', async () => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') requests.push(path)
    response.end(`<style>
        .more { visibility: hidden }
        li:hover .more { visibility: visible; transition: visibility 0s 1s }
      </style>
      <form action="/juniper" method="post"><ul><li>Juniper
        <button onpointerenter="this.form.action='/laurel'">Reserve</button>
        <button type="button" class="more">Print</button>
      </li></ul></form>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result } = await act(client, button)
  expect(requests).toEqual([])
  expect(result.outcome).toBe('not sent')
})

test.each([1, 2])('a list redrawn on pointer move %i downloads just the selected file once', async move => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') {
      requests.push(path)
      return response.writeHead(200, { 'Content-Disposition': 'attachment; filename="copy.txt"' }).end(path)
    }
    response.end(`<table><tbody id="rows">
      <tr><td>Birch<td><a href="/birch">Fetch</a>
      <tr><td>Willow<td><a href="/willow">Fetch</a></table>
      <script>
        let moves = 0
        document.onmousemove = () => { if (++moves === ${move}) rows.innerHTML = rows.innerHTML }
      </script>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  await done(client, { as, do: 'click', role: 'link', name: 'Fetch', in: { record: 'Willow' } })
  expect(requests).toEqual(['/willow'])
})

test.each([
  'transition: visibility 0s .2s', 'transition: visibility .2s', '',
].flatMap(style => ['remove', 'archive'].map(destination => ({ style, destination }))))('a redraw while the pointer shows an icon keeps its original destination ($destination, $style)', async ({ style, destination }) => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') requests.push(path)
    response.end(`<style>
        .edit { visibility: hidden }
        li:hover .edit { visibility: visible; ${style} }
      </style>
      <ul><li><a href="/birch">Open</a> <a class="edit" href="/remove"><svg width="16" height="16"></svg></a></li></ul>
      <script>
        document.addEventListener('mousemove', () => {
          const list = document.querySelector('ul')
          list.innerHTML = list.innerHTML.replace('/remove', '/${destination}')
        }, { once: true })
      </script>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result } = await act(client, { as, do: 'click', role: 'link', name: 'Open' })
  expect(requests).toEqual(destination === 'remove' ? ['/birch'] : [])
  expect(result.outcome).toBe(destination === 'remove' ? 'done' : 'not sent')
})

test.each([
  ['', ''],
  ['<!doctype html>', ''],
  ['<!doctype html>', "order.action = '/willow'"],
  ['<!doctype html>', "reserve.value = 'willow'"],
  ['<!doctype html>', "edit.href = '/edit/willow'"],
])('leaving a preview keeps the original destination of a redrawn row (%#)', async (doctype, change) => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') {
      requests.push(path)
      return response.end('Reserved')
    }
    response.end(`${doctype}
      <style>.edit { visibility: hidden } li:hover .edit { visibility: visible }</style>
      <button id="previous">Preview</button>
      <form id="order" action="/birch" method="post">
        <ul id="list"><li>Birch
          <button id="reserve" name="seat" value="birch">Reserve</button>
          <a class="edit" id="edit" href="/edit/birch"><svg width="12" height="12"></svg></a></li></ul>
      </form>
      <script>
        previous.onpointerleave = () => { ${change} }
        reserve.onpointerenter = () => list.replaceWith(list.cloneNode(true))
      </script>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  await done(client, { ...button, name: 'Preview' })
  const { result } = await act(client, button)
  expect(requests).toEqual(change ? [] : ['/birch'])
  expect(result).toMatchObject(change ? { outcome: 'not sent', because: expect.stringMatching(/changed/) } : { outcome: 'done' })
})

test.each(['remove', 'archive'])('the pointer can reach a replacement before it is found, and its icon still counts (%s)', async destination => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') requests.push(path)
    response.end(`<style>.edit { visibility: hidden } li:hover .edit { visibility: visible }</style>
      <ul><li><a href="/birch">Open</a> <a class="edit" href="/remove"><svg width="16" height="16"></svg></a></li></ul>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const page = await pageFor(client)
  const link = await page.getByRole('link', { name: 'Open' }).elementHandle()
  // The list is written again after the first look at the row and before the pointer moves.
  using spy = vi.spyOn(Object.getPrototypeOf(link), 'isEnabled')
  spy.mockImplementationOnce(async () => {
    await page.locator('ul').evaluate((list, path) => { list.innerHTML = list.innerHTML.replace('/remove', path) }, '/' + destination)
    await page.getByRole('link', { name: 'Open' }).hover()
    return true
  })
  const { result } = await act(client, { as, do: 'click', role: 'link', name: 'Open' })
  expect(requests).toEqual(destination === 'remove' ? ['/birch'] : [])
  expect(result.outcome).toBe(destination === 'remove' ? 'done' : 'not sent')
})

test('a replacement while waiting for another person still submits once after one signal', async () => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path === '/') return response.end('<form action="/reserve" method="post"><button>Reserve</button></form>')
    requests.push(path)
    response.writeHead(409).end('Already taken')
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const page = await pageFor(client)
  const acting = vi.fn(() => page.getByRole('button').evaluate(node => node.replaceWith(node.cloneNode(true))))
  const observe = vi.fn()
  const { result } = await done(client, { ...button, timing: { acting, observe } })
  expect(acting).toHaveBeenCalledOnce()
  expect(observe).toHaveBeenCalledOnce()
  expect(requests).toEqual(['/reserve'])
  expect(result).toMatchObject({ form: { button: 'Reserve', outcome: 'refused' } })
})

test.each(['button', 'window'])('once the %s receives a press, replacing the button cannot repeat it', async target => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path === '/') return response.end(`<button>Reserve</button>
      <script>
        const button = document.querySelector('button')
        ${target}.addEventListener('pointerdown', event => {
          fetch('/reserve', { method: 'POST' })
          event.target.replaceWith(event.target.cloneNode(true))
        }, true)
      </script>`)
    requests.push(path)
    response.end('Reserved')
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result } = await act(client, button)
  expect(requests).toEqual(['/reserve'])
  expect(result.outcome).not.toBe('not sent')
})

test.each(['pointerdown', 'click'])('a replacement on the last move sends one %s to a window listener', async event => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path === '/') return response.end(`<button>Reserve</button>
      <script>
        let moves = 0
        document.onmousemove = event => {
          if (++moves === 2) event.target.replaceWith(event.target.cloneNode(true))
        }
        window.addEventListener('${event}', () => fetch('/reserve', { method: 'POST' }), true)
      </script>`)
    requests.push(path)
    response.end('Reserved')
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  await done(client, button)
  expect(requests).toEqual(['/reserve'])
})

test.each([
  ['check', 'done', 'row.outerHTML = row.outerHTML'],
  ['uncheck', 'done', 'row.outerHTML = row.outerHTML'],
  ['check', 'not sent', "row.querySelector('span').textContent = 'Willow'"],
  ['uncheck', 'not sent', "row.querySelector('span').textContent = 'Willow'"],
] as const)('%s is %s after a list refresh on the last move', async (action, outcome, change) => {
  await using app = await site((_path, response) => response.end(`
    <ul><li><label><input type="checkbox" ${action === 'uncheck' ? 'checked' : ''}>Reserve</label> <span>Birch</span></li></ul>
    <script>
      let moves = 0
      document.onmousemove = () => {
        if (++moves !== 2) return
        const row = document.querySelector('li')
        ${change}
      }
    </script>`))
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result, view } = await act(client, { as, do: action, role: 'checkbox', name: 'Reserve' })
  expect(result.outcome).toBe(outcome)
  if (outcome === 'not sent') expect(result).toMatchObject({ because: expect.stringMatching(/changed/) })
  expect(find(view!, 'checkbox', 'Reserve').checked).toBe(outcome === 'done' ? action === 'check' : action === 'uncheck')
})

test.each(['button.remove()', 'button.hidden = true'])('a button that disappears on the last move gets no click (%s)', async change => {
  await using app = await site((_path, response) => response.end(`
    <button onclick="document.body.append('Sent')">Reserve</button>
    <script>
      const button = document.querySelector('button')
      let moves = 0
      document.onmousemove = () => { if (++moves === 2) ${change} }
    </script>`))
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result, view } = await act(client, button)
  expect(view?.text).not.toContain('Sent')
  expect(result.outcome).toBe('not sent')
})

test('an exact entry identifies a repeated action even when reading order differs from DOM order', async () => {
  await using app = await site((path, response) => {
    if (path !== '/') return response.end('Reserved')
    response.end(`<ul aria-owns="west east"></ul>
      <li id="east">East<form action="/east"><button>Reserve</button></form></li>
      <li id="west">West<form action="/west"><button>Reserve</button></form></li>`)
  })
  await using client = await person(browser, app.settings)
  const view = await client.open('/')
  const names = all(view.tree).filter(n => n.role === 'button').map(n => n.record).toArray()
  expect(names).toEqual(['West Reserve', 'East Reserve'])
  expect((await act(client, { ...button, in: { record: 'West' } })).result.outcome).toBe('not sent')
  const reserved = await done(client, { ...button, in: { record: 'West Reserve' } })
  expect(reserved.view.path).toBe('/west')
})

test('one exact cell identifies the row again after editing a field', async () => {
  const row = (tool: string, id: string) => `<tr><th scope="row">${tool}</th><td>${id}</td>
    <td><form action="/${id}"><label>Units <input name="units" value="5"></label><button>Apply</button></form></td></tr>`
  await using app = await site((path, response) => response.end(path === '/'
    ? '<table>' + row('Spade, small', 'A1') + row('Spade', 'B2') + '</table>' : 'Updated'))
  await using client = await person(browser, app.settings)
  await client.open('/')
  const place = { as, in: { record: 'Spade' } }
  await done(client, { ...place, do: 'type', role: 'textbox', name: 'Units', text: '12' })
  const { view } = await done(client, { ...place, do: 'click', role: 'button', name: 'Apply' })
  expect(view.path).toBe('/B2?units=12')
})

test('resolve the row before looking for a control and check it again after hovering', async () => {
  await using app = await site((_, response) => response.end(`<table>
    <tr><td>Peach</td><td>Ripe</td><td><button onpointerenter="other.textContent='Peach'">Reserve</button></td></tr>
    <tr><td id="other">Plum</td><td>Ripe</td><td>Sold</td></tr></table>`))
  await using client = await person(browser, app.settings)
  await client.open('/')
  const reserve = async (record: string) => (await act(client, { ...button, in: { record } })).result
  expect(await reserve('Pea')).toMatchObject({ outcome: 'not sent', because: 'No row matches “Pea”.' })
  expect(await reserve('Ripe')).toMatchObject({ outcome: 'not sent', because: 'More than one row matches “Ripe”.' })
  expect(await reserve('Plum')).toMatchObject({ outcome: 'not sent', because: 'There is no matching button “Reserve”.' })
  expect(await reserve('Peach')).toMatchObject({ outcome: 'not sent', because: expect.stringMatching(/changed/) })
})

test('a script can submit, be refused and update the same document before a reload at the same URL', async () => {
  let submissions = 0
  await using app = await site(async (path, response, request) => {
    if (request.method === 'POST') {
      submissions++
      await setTimeout(100)
      response.writeHead(422).end('No seats left')
    } else response.end(`<!doctype html><main style="height: 2200px; padding-top: 320px">
      <form method="post"><button>Reserve</button><button type="button" onclick="location.reload()">Refresh</button></form>
      <p role="status"></p>
      <script>
        document.addEventListener('submit', async event => {
          event.preventDefault()
          const reply = await fetch('${path}', { method: 'POST' })
          const message = await reply.text()
          await fetch('/stock')
          document.querySelector('[role=status]').textContent = message
        })
      </script></main>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/shop')
  const scroll = await done(client, { do: 'scroll', as, y: 230 })
  expect(scroll.result).toMatchObject({ scrollBefore: 0, scrollAfter: 230 })
  const update = await done(client, button)
  expect(update.result).toMatchObject({ loaded: false, changed: true, scrollBefore: 230, scrollAfter: 230,
    form: { button: 'Reserve', path: '/shop', outcome: 'refused' } })
  expect(update.view.lines).toContain('No seats left')
  for (const step of [{ ...button, name: 'Refresh' }, { do: 'reload', as } as const]) {
    const next = await done(client, step)
    expect(next.result).toMatchObject({ loaded: true, changed: true, after: { path: '/shop' } })
    expect(next.view.lines).not.toContain('No seats left')
    expect(next.result).not.toHaveProperty('form.button')
  }
  expect(submissions).toBe(1)
})

test('no part of a page is drawn by a thread of the lowest priority', async () => {
  await using app = await site((_path, response) => response.end('<p>Maple</p>'.repeat(200)))
  await using client = await person(browser, app.settings)
  await done(client, { do: 'open', as, path: '/' })
  await browser.startTracing(await pageFor(client), { categories: ['cc'] })
  for (const y of [900, 1800, 2700]) await done(client, { do: 'scroll', as, y })
  type Event = { name: string, pid: number, tid: number, args: { name: string } }
  const { traceEvents } = JSON.parse(String(await browser.stopTracing())) as { traceEvents: Event[] }
  const at = ({ pid, tid }: Event) => pid + ' ' + tid
  const threads = new Map(traceEvents.filter(event => event.name === 'thread_name').map(event => [at(event), event.args.name]))
  const drawing = traceEvents.filter(event => event.name === 'RasterizerTaskImpl::RunOnWorkerThread').map(event => threads.get(at(event)))
  expect(new Set(drawing)).toEqual(new Set(['ThreadPoolForegroundWorker']))
})

test('declared dialogs keep the real answer and text, an unexpected prompt stops the step', async () => {
  await using app = await site((_path, response) => response.end(`
    <button onclick="reply.textContent = confirm('Are you sure?') ? 'Yes' : 'No'">Reserve</button>
    <button onclick="prompt('Enter a date')">Schedule</button>
    <button onclick="confirm('First') && confirm('Second')">Twice</button><p id="reply"></p>
    <script>alert('Welcome')</script>`))
  await using client = await person(browser, app.settings)
  const first = await done(client, { as, do: 'open', path: '/', dialog: 'accept' })
  expect(first.result.dialog).toEqual({ text: 'Welcome', answer: 'accept' })
  for (const dialog of ['accept', 'dismiss'] as const) {
    const { result, view } = await done(client, { ...button, dialog })
    expect(result.dialog).toEqual({ text: 'Are you sure?', answer: dialog })
    expect(view.lines).toContain(dialog === 'accept' ? 'Yes' : 'No')
  }
  const stopped = await act(client, { ...button, name: 'Schedule' })
  expect(stopped.result).toMatchObject({
    outcome: 'unknown', mismatch: true, dialog: { text: 'Enter a date', answer: 'dismiss' }, because: expect.stringMatching(/unexpected/),
  })
  expect((await act(client, { ...button, name: 'Twice', dialog: 'accept' })).result)
    .toMatchObject({ outcome: 'unknown', dialog: { text: 'Second', answer: 'dismiss' } })
})

test('a click is distinct from a key, a prevented submission and a newly opened tab', async () => {
  const posts: string[] = []
  await using app = await site((path, response, request) => {
    if (request.method === 'POST') posts.push(path)
    response.end(`<form method="post"><input aria-label="Topic" required><button>Reserve</button></form>
      <button onclick="reply.textContent='Clicked'" onkeydown="event.preventDefault(); reply.textContent=event.key">Test</button>
      <p id="reply"></p><a href="/print" target="_blank">Print</a>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  expect((await act(client, button)).result).not.toHaveProperty('form.button')
  const click = await done(client, { ...button, name: 'Test' })
  expect(click.view.lines).toContain('Clicked')
  const key = await done(client, { as, do: 'press', key: 'Enter' })
  expect(key.view.lines).toContain('Enter')
  const tab = await done(client, { as, do: 'click', role: 'link', name: 'Print' })
  expect(tab.result).toMatchObject({ loaded: false, observed: expect.stringMatching(/new tab/) })
  expect(tab.view.path).toBe('/')
  expect(posts).toEqual([])
})

test.each([true, false])('save the complete delayed file from one exact row with scripts %s', async javaScript => {
  const requested: string[] = []
  await using app = await site(async (path, response) => {
    if (path === '/') {
      response.end(`<h1>Issues</h1><table>${[1, 2, 3].map(number => `
        <tr><th scope="row">${number}</th><td><a href="/${number}">Fetch</a></td></tr>`).join('')}</table>`)
    } else {
      requested.push(path)
      await setTimeout(80)
      response.writeHead(200, { 'Content-Disposition': 'attachment; filename="copy.txt"' }).write('Issue ')
      await setTimeout(150)
      response.end(path)
    }
  })
  await using folder = await mkdtempDisposable(join(tmpdir(), 'collection-'))
  const destination = join(folder.path, 'issue.txt')
  await using client = await person(browser, { ...app.settings, javaScript })
  const view = await client.open('/', 'side')
  const link = all(view.tree).find(n => n.role === 'link' && n.record === '2 Fetch')!
  const saved = await file(client, link, destination, 'side')
  await client.close()
  expect(StepResult.parse(saved.result)).toMatchObject({ outcome: 'done', loaded: false, after: { path: '/' } })
  expect(await readFile(destination, 'utf8')).toBe('Issue /2')
  expect(requested).toEqual(['/2'])
})

test.each([
  ['done', 'finishes another row and writes the same state again', `third.append('ready'); state.textContent = 'ready'`],
  ['done', 'writes the same link again', `link.textContent = 'Fetch'; link.setAttribute('href', '2')`],
  ['done', 'writes the absolute address of the same link', `link.href = link.href`],
  ['done', 'changes the page address without redirecting the link', `history.replaceState(null, '', '/latest')`],
  ['done', 'writes the same heading again', `heading.outerHTML = heading.outerHTML`],
  ['done', 'replaces every row', `rows.innerHTML = rows.innerHTML`],
  ['not sent', 'replaces the row and redirects another link', `rows.innerHTML = rows.innerHTML; item.href = '/items/3'`],
  ['not sent', 'replaces the row and changes a field', `rows.innerHTML = rows.innerHTML; amount.value = '7'`],
  ['done', 'adds a row and puts the others in place again', `rows.prepend(document.createElement('tr')); rows.append(third, second)`],
  ['done', 'shows a message and renews a hidden token', `document.body.append('3 is ready'); token.value = 'new'`],
  ['not sent', 'changes the state', `state.textContent = 'withdrawn'`],
  ['not sent', 'changes two numbers that look the same side by side', `pages.textContent = '11'; prints.textContent = '2'`],
  ['not sent', 'changes the address', `link.setAttribute('href', '/3')`],
  ['not sent', 'changes the base of a relative address', `document.head.insertAdjacentHTML('beforeend', '<base href="/older/">')`],
  ['not sent', 'redirects a relative link through history', `history.replaceState(null, '', '/older/list')`],
  ['not sent', 'puts another item with the same text into the row', `item.setAttribute('href', '/items/3')`],
  ['not sent', 'changes the address of the form', `form.setAttribute('action', '/others')`],
  ['not sent', 'changes the label of an icon', `icon.setAttribute('alt', 'Private')`],
  ['not sent', 'shows another icon', `second.classList.add('private')`],
  ['not sent', 'changes the title of a picture', `picture.querySelector('title').textContent = 'Damaged'`],
  ['not sent', 'changes a field', `amount.value = '7'; state.textContent = 'ready'`],
  ['not sent', 'changes only the amount', `amount.value = '7'`],
  ['not sent', 'checks a box', `wrap.checked = true`],
  ['not sent', 'turns off a switch', `delivery.setAttribute('aria-checked', 'false')`],
  ['not sent', 'disables the link', `link.setAttribute('aria-disabled', 'true')`],
  ['not sent', 'changes the heading level', `heading.setAttribute('aria-level', '2')`],
  ['not sent', 'puts the row below another heading', `older.append(second)`],
])('a click is %s if the page %s on the last pointer move', async (outcome, _name, change) => {
  const requested: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') {
      requested.push(path)
      return response.writeHead(200, { 'Content-Disposition': 'attachment; filename="copy.txt"' }).end('Copy ' + path)
    }
    response.end(`<style>.private .public, .secret { display: none } .private .secret { display: inline }</style>
      <h1 id="heading">Copies</h1><form id="form" action="/all"><table>
        <thead><tr><th>Item<th>Seen by<th>State<th>Pages<th>Prints<th>Amount<th>File</thead>
        <tbody id="rows"><tr id="third"><td>3
          <tr id="second"><td><a id="item" href="/items/2">Fern</a>
            <td><img id="icon" class="public" alt="Public"><img class="secret" alt="Staff"><svg id="picture" role="img"><title>Intact</title></svg>
            <td id="state">ready<td id="pages">1<td id="prints">12
            <td><input id="amount" aria-label="Amount" value="1"><input type="hidden" id="token" value="old">
              <input type="checkbox" id="wrap" aria-label="Wrap">
              <span id="delivery" role="switch" aria-checked="true">Delivery</span>
            <td><a id="link" href="2">Fetch</a></table></form>
      <h1>Older</h1><table><tbody id="older"></table>
      <script>
        // The browser has these names, too, and an app can use them for something of its own.
        const URL = '/copies', Node = 'copy'
        let moves = 0
        document.onmousemove = () => {
          if (++moves === 2) { ${change} }
        }
      </script>`)
  })
  await using folder = await mkdtempDisposable(join(tmpdir(), 'collection-'))
  await using client = await person(browser, app.settings)
  const link = find(await client.open('/'), 'link', 'Fetch')
  const { result } = await file(client, link, join(folder.path, 'copy.txt'))
  expect(result.outcome).toBe(outcome)
  expect(requested).toEqual(outcome === 'done' ? ['/2'] : [])
})

test('a file deadline cancels the transfer even while another request is pending', async () => {
  let closed = false
  await using app = await site((path, response) => {
    if (path === '/') response.end(`<a href="/copy" onclick="fetch('/updates')">Fetch</a>`)
    if (path === '/copy') {
      response.once('close', () => { closed = true })
      response.writeHead(200, { 'Content-Disposition': 'attachment; filename="copy.txt"' }).write('First bytes')
    }
  })
  await using folder = await mkdtempDisposable(join(tmpdir(), 'collection-'))
  await using client = await person(browser, app.settings)
  const link = find(await client.open('/'), 'link', 'Fetch')
  const deadline = new AbortController()
  const page = await pageFor(client)
  page.once('download', () => deadline.abort())
  const { result } = await file(client, link, join(folder.path, 'issue.txt'), 'main', deadline.signal)
  expect(result).toMatchObject({ outcome: 'unknown', after: { path: '/' } })
  await expect.poll(() => closed).toBe(true)
  expect(await readdir(folder.path)).toEqual([])
})

test('a changed link is refused and cancellation does not leave a partial download', async () => {
  const attempt = new AbortController()
  const started = Promise.withResolvers<void>()
  const requested: string[] = []
  await using app = await site((path, response) => {
    if (path === '/') response.end('<a href="/one">Fetch</a>')
    else {
      requested.push(path)
      response.writeHead(200, { 'Content-Disposition': 'attachment; filename="copy.txt"' }).write('First bytes')
    }
  })
  await using folder = await mkdtempDisposable(join(tmpdir(), 'collection-'))
  const destination = join(folder.path, 'issue.txt')
  await using client = await person(browser, { ...app.settings, signal: attempt.signal })
  const link = find(await client.open('/'), 'link', 'Fetch')
  const page = await pageFor(client)
  await page.getByRole('link').evaluate(node => node.setAttribute('href', '/two'))
  expect((await file(client, link, destination)).result.outcome).toBe('not sent')
  page.once('download', download => {
    const save = download.saveAs.bind(download)
    vi.spyOn(download, 'saveAs').mockImplementation(path => {
      const saving = save(path)
      started.resolve()
      return saving
    })
  })
  const receiving = file(client, find(await client.look(), 'link', 'Fetch'), destination)
  await started.promise
  attempt.abort()
  await expect(receiving).rejects.toMatchObject({ name: 'AbortError' })
  await client.close()
  expect(requested).toEqual(['/two'])
  expect(await readdir(folder.path)).toEqual([])
})

test('a refused write whose body the page ignores is still a response', async () => {
  await using app = await site((path, response, request) => {
    if (request.method === 'POST') response.writeHead(409, { 'Content-Type': 'application/json' }).write('{"full":true}')
    else if (path === '/left') response.end('No seats left')
    else response.end(`
      <form method="post"><button>Reserve</button></form><p role="status"></p>
      <script>
        document.addEventListener('submit', async event => {
          event.preventDefault()
          window.last = await fetch('/reserve', { method: 'POST' })
          const seats = await fetch('/left')
          document.querySelector('p').textContent = await seats.text()
        })
      </script>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result, view } = await done(client, button)
  expect(result).toMatchObject({ loaded: false, form: { button: 'Reserve', outcome: 'refused' } })
  expect(view.lines).toContain('No seats left')
})

test('a lost answer after a submission is uncertain and is never sent again', async () => {
  let sent = 0
  await using app = await site((_path, response, request) => {
    if (request.method === 'POST') {
      sent++
      response.destroy()
    } else response.writeHead(200, { Connection: 'close' }).end(`
      <form method="post"><button>Reserve</button></form>
      <script>document.onsubmit = event => {
        event.preventDefault()
        fetch('/reserve', { method: 'POST' }).catch(() => {})
      }</script>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result, view } = await act(client, button)
  expect(StepResult.parse(result)).toMatchObject({ outcome: 'unknown', after: { path: '/' } })
  expect(result).not.toHaveProperty('form')
  expect(view?.notLoaded).toContainEqual({ kind: 'request', path: '/reserve' })
  expect(sent).toBe(1)
})

test('checking availability alone does not confirm a reservation', async () => {
  const calls: string[] = []
  await using app = await site((path, response, request) => {
    if (path === '/room') {
      calls.push(request.method!)
      response.end()
    } else response.end(`
      <form><button>Reserve</button></form><output></output>
      <script>
        document.onsubmit = async event => {
          event.preventDefault()
          const reply = await fetch('/room', { method: 'HEAD' })
          if (reply.ok) document.querySelector('output').textContent = 'Already booked'
          else await fetch('/room', { method: 'POST' })
        }
      </script>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result, view } = await done(client, button)
  expect(view.lines).toContain('Already booked')
  expect(calls).toEqual(['HEAD'])
  expect(result).not.toHaveProperty('form')
})

test.each([
  { method: 'HEAD', submit: true },
  { method: 'PATCH', submit: true },
  { method: 'PATCH', submit: false },
])('a $method on blur is separate from a form at the same address (submitted: $submit)', async ({ method, submit }) => {
  const calls: string[] = []
  await using app = await site((path, response, request) => {
    if (path === '/room') {
      calls.push(request.method!)
      if (request.method === 'POST') response.writeHead(409).end()
      else response.writeHead(200, { 'Cache-Control': 'no-store' }).end('Draft saved')
    } else response.end(`<form>
      <input aria-label="Name" onblur="window.draft = fetch('/room', { method: '${method}' })">
      <button>Reserve</button></form>
      <script>
        document.addEventListener('submit', event => {
          event.preventDefault()
          if (${submit}) fetch('/room', { method: 'POST' })
        }, true)
      </script>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/edit')
  await done(client, { as, do: 'type', role: 'textbox', name: 'Name', text: 'Kim' })
  const { result } = await done(client, button)
  if (submit) {
    expect(calls.toSorted()).toEqual([method, 'POST'])
    expect(result).toMatchObject({ form: { path: '/edit', button: 'Reserve', outcome: 'refused' } })
  } else {
    expect(calls).toEqual([method])
    expect(result).not.toHaveProperty('form')
  }
})

test.each(['GET', 'HEAD', 'POST'])('aborting an unanswered %s leaves only a write uncertain', async method => {
  const received = Promise.withResolvers<void>()
  const calls: string[] = []
  await using app = await site(async (path, response, request) => {
    if (path === '/reserve') {
      calls.push(request.method!)
      received.resolve()
    } else if (path === '/progress') {
      await received.promise
      response.end('Still pending')
    } else response.end(`
      <form><button>Reserve</button></form><output></output>
      <script>
        document.onsubmit = async event => {
          event.preventDefault()
          const controller = new AbortController()
          fetch('/reserve', { method: '${method}', signal: controller.signal }).catch(() => {
            document.querySelector('output').textContent = 'Stopped waiting'
          })
          await fetch('/progress')
          controller.abort()
        }
      </script>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result, view } = await act(client, button)
  expect(view?.lines).toContain('Stopped waiting')
  expect(calls).toEqual([method])
  expect(result.outcome).toBe(method === 'POST' ? 'unknown' : 'done')
  expect(result).not.toHaveProperty('form')
})

test.each([true, false])('a slow new tab is reported on the original page with scripts %s', async javaScript => {
  await using app = await site(async (path, response) => {
    if (path === '/print') {
      await setTimeout(350)
      response.end('Page for printing')
    } else response.end('<a target="_blank" href="/print">Print</a>')
  })
  await using client = await person(browser, { ...app.settings, javaScript })
  await client.open('/')
  const { result, view } = await done(client, { as, do: 'click', role: 'link', name: 'Print' })
  expect(result).toMatchObject({ loaded: false, observed: expect.stringMatching(/new tab/) })
  expect(view.path).toBe('/')
})

test('clickability reads leave the scroll position and refuse a changed record', async () => {
  await using app = await site((_path, response) => response.end(`
    <h1>Winter</h1><div style="height: 1800px"></div>
    <button onpointerenter="this.textContent = 'Changed'">Reserve</button>`))
  await using client = await person(browser, app.settings)
  const page = await client.open('/')
  const reserve = find(page, 'button', 'Reserve')
  expect(await clickable(client, reserve)).toMatchObject({ clickable: true })
  const live = await pageFor(client)
  expect(await live.evaluate(() => globalThis.scrollY)).toBe(0)
  await live.getByRole('heading').evaluate(node => { node.textContent = 'Spring' })
  await expect(clickable(client, reserve)).rejects.toThrow(/changed/)
})

test('a picture leaves a long page where it was, and the next click still hits its button', async () => {
  const orders: string[] = []
  const text = `<p>${'Oak and maple grow beside the path. '.repeat(12)}</p>`
  await using app = await site((path, response, request) => {
    if (request.method === 'POST') orders.push(path)
    response.end(`${text.repeat(20)}
      <form method="post" action="/orders"><p><label>Seats <input name="seats" type="number"></label></p><button>Reserve</button></form>
      ${text.repeat(7)}`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result: typed } = await done(client, { as, do: 'type', role: 'spinbutton', name: 'Seats', text: '4' })
  await client.picture()
  const { result: clicked } = await done(client, button)
  expect(orders).toEqual(['/orders'])
  expect(typed.scrollAfter).toBeGreaterThan(0)
  expect(clicked.scrollBefore).toBe(typed.scrollAfter)
})

test('a page can load again while its picture is taken', async () => {
  await using app = await site((_path, response) => response.end('<label>Seats <input name="seats"></label>'))
  await using client = await person(browser, app.settings)
  await client.open('/')
  const page = await pageFor(client)
  const taken = Buffer.from('taken')
  vi.spyOn(page, 'screenshot').mockImplementationOnce(async () => {
    await page.reload()
    return taken
  })
  expect(await client.picture()).toBe(taken)
})

test('a heading that changes while the final snapshot is being read prevents dispatch', async () => {
  const writes: string[] = []
  await using app = await site((path, response) => {
    if (path === '/reserve') writes.push(path)
    response.end('<h1>Hills</h1><form action="/reserve"><button>Reserve</button></form>')
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const page = await pageFor(client)
  const snapshot = page.ariaSnapshotJSON.bind(page)
  let count = 0
  using spy = vi.spyOn(page, 'ariaSnapshotJSON')
  spy.mockImplementation(async options => {
    const tree = await snapshot(options)
    if (++count === 2) await page.getByRole('heading').evaluate(node => { node.textContent = 'Lakes' })
    return tree
  })
  const { result, view } = await act(client, { ...button, in: { heading: 'Hills' } })
  expect(writes).toEqual([])
  expect(result.outcome).toBe('not sent')
  expect(view?.text).toContain('Lakes')
})

test.each([1, 2])('a button that moves down right after reading %s is still clicked', async reading => {
  await using app = await site((_path, response) => response.end(`
    <h1>Hills</h1><button onclick="this.textContent='Sent'">Reserve</button>`))
  await using client = await person(browser, app.settings)
  await client.open('/')
  const page = await pageFor(client)
  const snapshot = page.ariaSnapshotJSON.bind(page)
  let count = 0
  using spy = vi.spyOn(page, 'ariaSnapshotJSON')
  spy.mockImplementation(async options => {
    const tree = await snapshot(options)
    if (++count === reading) await page.getByRole('heading').evaluate(node => node.before('Another visit is ready'))
    return tree
  })
  const { view } = await done(client, button)
  expect(view.lines).toContain('Sent')
})

test.each(['record', 'address'])('a refresh cannot change the %s of a moving link', async change => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') requests.push(path)
    response.end(`<table>
      <tr><td>Birch<td>Ready<td><a href="/birch">Open</a>
      <tr><td>Willow<td>Waiting<td><a href="/willow">Open</a></table>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const page = await pageFor(client)
  const snapshot = page.ariaSnapshotJSON.bind(page)
  using spy = vi.spyOn(page, 'ariaSnapshotJSON')
  spy.mockImplementationOnce(async options => {
    const tree = await snapshot(options)
    await page.getByRole('table').evaluate((table: HTMLTableElement, kind) => {
      table.before('A new order has arrived')
      if (kind === 'address') table.querySelector('a')!.href = '/willow'
      else {
        table.rows[0]!.cells[1]!.textContent = 'Sent'
        table.rows[1]!.cells[1]!.textContent = 'Ready'
      }
    }, change)
    return tree
  })
  const { result } = await act(client, { as, do: 'click', role: 'link', name: 'Open', in: { record: 'Ready' } })
  expect(requests).toEqual([])
  expect(result).toMatchObject({ outcome: 'not sent', because: expect.stringMatching(/changed/) })
})

test.each([
  ['<h1>Summer</h1>', "document.querySelector('h1').textContent = 'Autumn'"],
  [`<style>body:not(.later) h1:last-of-type, .later h1:first-of-type { display: none }</style>
    <h1>Summer</h1><h1>Autumn</h1>`, "document.body.classList.add('later')"],
  ['<span hidden id="season">Summer</span><h1 aria-labelledby="season">Dates</h1>', "season.textContent = 'Autumn'"],
])('the last pointer move cannot send an action under a different heading (%#)', async (heading, change) => {
  await using app = await site((_path, response) => {
    response.end(`${heading}<button onclick="this.textContent='Sent'">Reserve</button>
      <script>
        let moves = 0
        document.onmousemove = () => {
          if (++moves === 2) ${change}
        }
      </script>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result, view } = await act(client, { ...button, in: { heading: 'Summer' } })
  expect(view?.text).toContain('heading "Autumn"')
  expect(view?.text).not.toContain('Sent')
  expect(result.outcome).toBe('not sent')
})

test.each([
  ['<form action="/save"><button name="seat" value="birch">Reserve</button></form>',
    "const button = document.querySelector('button'); button.value = 'willow'; button.replaceWith(button.cloneNode(true))"],
  ['<form id="order" action="/old"></form><button form="order">Reserve</button>', "order.setAttribute('action', '/new')"],
  ['<form id="order" action="/old"><input type="hidden" name="action" value="save"><button>Reserve</button></form>',
    "order.setAttribute('action', '/new')"],
  ['<form method="post" action="save"><button>Reserve</button></form>', "history.replaceState(null, '', '/other/list')"],
  ['<base href="/fixed/"><form method="post"><button>Reserve</button></form>', "history.replaceState(null, '', '/other')"],
  ['<base href="/fixed/"><form method="post" action="/old"><button formaction="">Reserve</button></form>',
    "history.replaceState(null, '', '/other')"],
])('the last pointer move cannot redirect a form submission (%#)', async (html, change) => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') requests.push(path)
    response.end(`${html}<script>
      let moves = 0
      document.onmousemove = () => {
        if (++moves === 2) { ${change} }
      }
    </script>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result } = await act(client, button)
  expect(requests).toEqual([])
  expect(result.outcome).toBe('not sent')
})

test.each([
  ['has another label', "document.querySelector('label').textContent = 'Mosses'", 'Mosses', false],
  ['is ticked already', 'box.checked = true', 'Ferns', true],
])('the last pointer move cannot click a box that now %s', async (_name, change, name, checked) => {
  await using app = await site((_path, response) => response.end(`
    <label for="box">Ferns</label><input type="checkbox" id="box">
    <script>
      let moves = 0
      document.onmousemove = () => {
        if (++moves === 2) ${change}
      }
    </script>`))
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result, view } = await act(client, { as, do: 'click', role: 'checkbox', name: 'Ferns' })
  expect(result.outcome).toBe('not sent')
  expect(find(view!, 'checkbox', name).checked).toBe(checked)
})

test.each([
  ['fades in under the pointer', ''],
  ['fades in while the page writes the same text again', 'state.textContent = state.textContent'],
  ['is gone once a message moves its row away', "document.querySelector('ul').before('Another visit is ready')"],
])('an icon that %s does not prevent the click', async (_name, refresh) => {
  const requests: string[] = []
  await using app = await site((path, response) => {
    if (path !== '/') requests.push(path)
    response.end(`<style>
        .remove { visibility: hidden }
        li:hover .remove { visibility: visible; transition: visibility 0s .2s }
      </style>
      <ul><li><span id="state">ready</span> <a href="/birch">Open</a> <a class="remove" href="/remove"><svg width="16" height="16"></svg></a></ul>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const page = await pageFor(client)
  const snapshot = page.ariaSnapshotJSON.bind(page)
  let count = 0
  using spy = vi.spyOn(page, 'ariaSnapshotJSON')
  spy.mockImplementation(async options => {
    const tree = await snapshot(options)
    if (++count === 2) {
      await page.locator('.remove').waitFor()
      await page.evaluate(refresh)
    }
    return tree
  })
  await done(client, { as, do: 'click', role: 'link', name: 'Open' })
  expect(requests).toEqual(['/birch'])
})

test.each([
  '', "state.textContent = 'Ready'", "token.value = 'new'",
])('a button can look different while it is pressed (%#)', async refresh => {
  await using app = await site((_path, response) => response.end(`
    <style>button:active .up, button:not(:active) .down { display: none }</style>
    <article><p id="state">Ready</p><input type="hidden" id="token" value="old">
      <button onclick="this.textContent = 'Sent'"><span class="up">Reserve</span><span class="down">Reserving</span></button>
    </article>
    <script>
      let moves = 0
      document.onmousemove = () => { if (++moves === 2) { ${refresh} } }
    </script>`))
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { view } = await done(client, button)
  expect(view.lines).toContain('Sent')
})

test('a heading changed by the action itself is an effect with scripts off', async () => {
  await using app = await site((_path, response) => response.end(`
    <style>body:has(:checked) h1 { display: none }</style>
    <h1>Next visit</h1><label><input type="checkbox">Hide visits</label>`))
  await using client = await person(browser, { ...app.settings, javaScript: false })
  await client.open('/')
  const { view } = await done(client, { as, do: 'check', role: 'checkbox', name: 'Hide visits' })
  expect(view.lines).not.toContain('Next visit')
})

test.each([false, true])('Enter records the actual submitter when a script chooses it, with fetch %s', async background => {
  const actions: string[] = []
  await using app = await site(async (_path, response, request) => {
    if (request.method === 'POST') {
      actions.push(await text(request))
      response.writeHead(409).end('No seats')
    } else response.end(`
      <form method="post"><input aria-label="Topic">
        <button name="intent" value="draft">Save</button>
        <button name="intent" value="book" aria-label="Save and reserve">Post</button>
      </form><output></output>
      <script>
        document.onkeydown = event => {
          if (event.key !== 'Enter') return
          event.preventDefault()
          document.forms[0].requestSubmit(document.querySelector('[value=book]'))
        }
        if (${background}) document.onsubmit = async event => {
          event.preventDefault()
          const data = new FormData(event.target, event.submitter)
          const reply = await fetch('/book', {method: 'POST', body: new URLSearchParams(data)})
          document.querySelector('output').textContent = await reply.text()
        }
      </script>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/edit')
  await done(client, { as, do: 'type', role: 'textbox', name: 'Topic', text: 'History' })
  const { result } = await done(client, { as, do: 'press', key: 'Enter' })
  expect(actions).toEqual(['intent=book'])
  expect(result).toMatchObject({
    loaded: !background, form: { path: '/edit', button: 'Save and reserve', outcome: 'refused' },
  })
})

test.each([true, false])('Space submits the focused button with scripts %s', async javaScript => {
  await using app = await site((path, response) => {
    if (path === '/reserve') response.writeHead(409).end('Full')
    else response.end(`<form action="/reserve" method="post">
      <input aria-label="Title"><button>Reserve</button></form>`)
  })
  await using client = await person(browser, { ...app.settings, javaScript })
  await client.open('/books')
  await done(client, { as, do: 'type', role: 'textbox', name: 'Title', text: 'Fly fishing' })
  const tab = await done(client, { as, do: 'press', key: 'Tab' })
  expect(tab.result).not.toHaveProperty('form')
  const { result } = await done(client, { as, do: 'press', key: 'Space' })
  expect(result).toMatchObject({ after: { status: 409 }, form: { path: '/books', button: 'Reserve', outcome: 'refused' } })
})

test.each([false, true])('ignore a draft saved on blur when the form passes validation (%s)', async valid => {
  const writes: string[] = []
  await using app = await site((path, response, request) => {
    if (request.method === 'POST') {
      writes.push(path)
      response.writeHead(path === '/draft' ? 200 : 409).end()
    } else response.end(`<form>
      <input aria-label="Title" onblur="fetch('/draft', { method: 'POST' })">
      <button>Reserve</button></form><output></output>
      <script>
        document.onsubmit = event => {
          event.preventDefault()
          if (${valid}) fetch('/reserve', { method: 'POST' })
          else document.querySelector('output').textContent = 'Choose a date'
        }
      </script>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/books')
  await done(client, { as, do: 'type', role: 'textbox', name: 'Title', text: 'Fly fishing' })
  const { result, view } = await done(client, button)
  if (valid) {
    expect(writes.toSorted()).toEqual(['/draft', '/reserve'])
    expect(result).toMatchObject({ form: { path: '/books', button: 'Reserve', outcome: 'refused' } })
  } else {
    expect(view.lines).toContain('Choose a date')
    expect(writes).toEqual(['/draft'])
    expect(result).not.toHaveProperty('form')
  }
})

test.each([false, true])('use the button that submits after a cancellation, with fetch %s', async background => {
  const writes: string[] = []
  await using app = await site((path, response, request) => {
    if (request.method === 'POST') {
      writes.push(path)
      response.writeHead(409).end('Full')
    } else response.end(`<form method="post" action="/reserve">
      <button>Reserve</button><button formaction="/wait">Join waiting list</button>
      </form><script>
        document.onsubmit = event => {
          if (!event.submitter.hasAttribute('formaction')) {
            event.preventDefault()
            const form = event.target
            setTimeout(() => form.requestSubmit(form.lastElementChild), 0)
          } else if (${background}) {
            event.preventDefault()
            fetch(event.submitter.formAction, { method: 'POST' })
          }
        }
      </script>`)
  })
  await using client = await person(browser, app.settings)
  await client.open('/books')
  const { result } = await done(client, button)
  expect(writes).toEqual(['/wait'])
  expect(result).toMatchObject({ form: { path: '/books', button: 'Join waiting list', outcome: 'refused' } })
})

test.each([true, false])('a redirect preserving the POST can still end in refusal with scripts %s', async javaScript => {
  await using app = await site((path, response, request) => {
    if (request.method === 'GET') response.end('<form action="/reserve" method="post"><button>Reserve</button></form>')
    else if (path === '/reserve') response.writeHead(307, { location: '/seats' }).end()
    else response.writeHead(409).end('Full')
  })
  await using client = await person(browser, { ...app.settings, javaScript })
  await client.open('/book')
  const { result } = await done(client, button)
  expect(result).toMatchObject({
    after: { path: '/seats', status: 409 }, form: { path: '/book', button: 'Reserve', outcome: 'refused' },
  })
})

test.each([false, true])('a cover on the last mouse move prevents dispatch even if it clears (%s)', async clears => {
  await using app = await site((_path, response) => response.end(`
    <button onclick="this.textContent='Sent'">Reserve</button>
    <aside hidden role="alert" style="position:fixed;inset:0;background:white">Loading</aside>
    <script>
      const cover = document.querySelector('aside')
      let moves = 0
      document.onmousemove = () => {
        if (++moves === 2) {
          cover.hidden = false
          if (${clears}) setTimeout(() => cover.hidden = true, 200)
        }
      }
    </script>`))
  await using client = await person(browser, app.settings)
  await client.open('/')
  const page = await pageFor(client)
  page.setDefaultTimeout(2000)
  const { result, view } = await act(client, button)
  expect(view?.lines).toContain('Reserve')
  expect(result).toMatchObject({ outcome: 'not sent', blockedBy: 'alert “Loading”' })
})

test('an option inserted before dispatch cannot take the place of the requested option', async () => {
  await using app = await site((_path, response) => response.end(`
    <label>Edition<select>
      <option value="one">First</option>
      <option disabled value="edition">Unavailable</option>
      <option value="three">Third</option>
      <option value="First">Special</option>
    </select></label><p></p>
    <script>document.onchange = event => document.querySelector('p').textContent = event.target.value</script>`))
  await using client = await person(browser, app.settings)
  await client.open('/')
  const choose = { as, do: 'choose', role: 'combobox', name: 'Edition' } as const
  for (const option of ['First', 'edition']) {
    const { result } = await act(client, { ...choose, option })
    expect(result.outcome).toBe('not sent')
    expect(result).not.toHaveProperty('absentUnder')
  }
  expect((await act(client, { ...choose, option: 'Third printing' })).result).toMatchObject({ outcome: 'not sent', absentUnder: 'Edition' })

  const page = await pageFor(client)
  await using field = await page.getByRole('combobox').elementHandle()
  const prototype = Object.getPrototypeOf(field) as typeof field
  const select = prototype.selectOption
  using spy = vi.spyOn(prototype, 'selectOption')
  spy.mockImplementationOnce(async function (this: typeof field, ...args) {
    await field.evaluate(node => (node as HTMLSelectElement).add(new globalThis.Option('Second', 'two'), 2))
    return select.apply(this, args)
  })
  const { result, view } = await done(client, { ...choose, option: 'Third' })
  expect(result).toMatchObject({ optionKeys: ['Third', 'three'] })
  expect(view.lines).toContain('three')
  expect(await field.inputValue()).toBe('three')
})
