import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { text } from 'node:stream/consumers'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { pageFor, person, start, type PageNode } from './context.ts'

const { signal } = new AbortController()
let browser: Awaited<ReturnType<typeof start>>

beforeAll(async () => {
  browser = await start(signal)
})
afterAll(async () => {
  await browser?.close()
})

// The listener answers for the app, both as an HTTP proxy and inside the request client's tunnel.
// Any direct connection to the assigned address reaches the other listener instead.
type Respond = (url: URL, response: ServerResponse, request: IncomingMessage) => void
async function listen(respond: Respond) {
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    respond(new URL(request.url!, 'http://' + request.headers.host), response, request)
  })
  server.on('connect', (_request, socket, head) => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length) socket.unshift(head)
    server.emit('connection', socket)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No HTTP listener')
  return Object.assign(server, { url: 'http://127.0.0.1:' + address.port })
}

function* all(nodes: PageNode[]): Generator<PageNode> {
  for (const node of nodes) {
    yield node
    yield* all(node.children)
  }
}

test('each person signs in once and shares only their own cookies and storage across tabs and requests', async () => {
  const entries: string[] = []
  const direct: string[] = []
  await using trap = await listen((url, response) => {
    direct.push(url.pathname)
    response.writeHead(500).end()
  })
  await using site = await listen((url, response, request) => {
    if (url.pathname === '/enter') {
      const who = url.searchParams.get('as')!
      entries.push(who)
      response.writeHead(303, { Location: '/', 'Set-Cookie': 'ticket=seat-' + who + '; Path=/; HttpOnly' }).end()
      return
    }
    const who = request.headers.cookie?.slice('ticket=seat-'.length) ?? 'Guest'
    if (url.pathname === '/me') {
      response.writeHead(who === 'Guest' ? 401 : 200).end(who)
      return
    }
    response.end(`<h1>${who}</h1><p id="zone">scripts off</p><p id="last"></p>
      <script>
        zone.textContent = Intl.DateTimeFormat().resolvedOptions().timeZone
        last.textContent = localStorage.getItem('last') || 'New here'
        localStorage.setItem('last', '${who}')
      </script>`)
  })
  const settings = { address: trap.url, proxy: site.url, signal }
  await using writer = await person(browser, { ...settings, signIn: '/enter?as=Ida' })
  await using reader = await person(browser, { ...settings, signIn: '/enter?as=Ray', javaScript: false })
  await using visitor = await person(browser, settings)
  const [first, second, guest] = await Promise.all([writer.look(), reader.look(), visitor.open('/')])
  expect(first.lines).toEqual(['Ida', 'UTC', 'New here'])
  expect(second.lines).toEqual(['Ray', 'scripts off'])
  expect(guest.lines).toEqual(['Guest', 'UTC', 'New here'])
  expect((await writer.open('/books?all=1#top', 'catalogue')).lines).toEqual(['Ida', 'UTC', 'Ida'])
  expect((await writer.look('catalogue')).path).toBe('/books?all=1#top')
  expect((await writer.look()).path).toBe('/')
  await expect(reader.look('catalogue')).rejects.toThrow(/tab/)
  for (const [client, name] of [[writer, 'Ida'], [reader, 'Ray'], [visitor, 'Guest']] as const) {
    const result = await client.request({ path: '/me', method: 'GET' })
    expect(result).toEqual({ status: name === 'Guest' ? 401 : 200, body: Buffer.from(name) })
    expect(JSON.stringify(await client.look())).not.toContain('seat-')
  }
  const picture = await writer.picture('catalogue')
  expect(picture.subarray(1, 4).toString()).toBe('PNG')
  expect(entries).toEqual(['Ida', 'Ray'])
  expect(direct).toEqual([])
  await Promise.all([writer.close(), writer.close()])
  expect((await reader.open('/books')).text).toContain('Ray')
})

test('the request client sends JSON once, preserves bytes, and leaves redirects to the caller', async () => {
  const calls: string[] = []
  const bytes = Buffer.from([0, 255, 13, 10, 32, 34, 0])
  await using site = await listen(async (url, response, request) => {
    calls.push(request.method + ' ' + url.pathname + ' ' + await text(request))
    if (url.pathname === '/change') {
      response.writeHead(307, { Location: '/forwarded', 'Set-Cookie': 'mode=quiet; Path=/' }).end(bytes)
    } else {
      response.writeHead(request.headers.cookie === 'mode=quiet' ? 200 : 403).end('<h1>Reading room</h1>')
    }
  })
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  for (const body of [{ note: 'two\nlines' }, '42', false, null]) {
    expect(await client.request({ method: 'PATCH', path: '/change', body })).toEqual({ status: 307, body: bytes })
  }
  expect(calls).toEqual(['PATCH /change {"note":"two\\nlines"}', 'PATCH /change "42"', 'PATCH /change false', 'PATCH /change null'])
  expect((await client.open('/')).status).toBe(200)
})

test('the request client sends a form as the page of the app would', async () => {
  const calls: unknown[] = []
  await using site = await listen(async (_url, response, request) => {
    const { origin, 'content-type': type } = request.headers
    calls.push({ origin, type, body: await text(request) })
    response.writeHead(422).end('<p role="alert">At most 5 copies.</p>')
  })
  const { origin } = new URL(site.url)
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  const body = { title: 'Tide & sand', copies: 101, gift: true, note: '' }
  expect(await client.request({ method: 'POST', path: '/order', form: true, body }))
    .toEqual({ status: 422, body: Buffer.from('<p role="alert">At most 5 copies.</p>') })
  expect(calls).toEqual([{ origin, type: 'application/x-www-form-urlencoded', body: 'title=Tide+%26+sand&copies=101&gift=true&note=' }])
})

// Adapted from agent-qa 0.3.16's row-text and values-in-the-tree browser tests.
test('the full tree keeps enclosing headings, repeated controls, terms, rows, links and live values', async () => {
  await using site = await listen((_url, response) => response.end(`<!doctype html><main>
    <h1>Spring reading</h1><h2>Notes <strong>2</strong></h2>
    <ul>
      <li><h3><a href="chapters/1">Streams</a></h3><p>Shallow</p><button>Change</button></li>
      <li><h3>Mountains</h3><p>Far away</p><button>Change</button></li>
    </ul>
    <dl><dt>Editor</dt><dd>Lee <strong>Yuan</strong></dd></dl>
    <h2>Revise</h2>
    <label>Pages <input type="number" value="4"></label>
    <label>Summary <textarea>First line
Second  line</textarea></label>
    <label>Cover <select><option>Oak</option><option selected value="p">Pine</option></select></label>
    <label>Pinned <input type="checkbox" checked></label><button>Save</button>
    <p role="status">Still here</p><p>No reviews<br>Try later</p>
    <h2>Prints</h2>
    <table><thead><tr><th>Issue</th><th>Pages</th><th>Copy</th></tr></thead>
    <tbody><tr><th scope="row">A | B</th><td></td><td><a href="../print">Read</a></td></tr></tbody></table>
  </main>`))
  await using client = await person(browser, { address: site.url, proxy: site.url, signal, javaScript: false })
  const first = await client.open('/books/9')
  const nodes = all(first.tree).toArray()
  const byRole = (role: string) => nodes.filter(node => node.role === role)
  expect(byRole('button').map(node => [node.name, node.headings])).toEqual([
    ['Change', ['Spring reading', 'Notes 2', 'Streams']],
    ['Change', ['Spring reading', 'Notes 2', 'Mountains']],
    ['Save', ['Spring reading', 'Revise']],
  ])
  expect(byRole('button')[1]?.record).toBe('Mountains Far away Change')
  expect(byRole('link').map(link => link.url)).toEqual([site.url + '/books/chapters/1', site.url + '/print'])
  expect(byRole('term')[0]?.text).toBe('Editor')
  expect(byRole('definition')[0]?.text).toBe('Lee Yuan')
  expect(byRole('columnheader').map(header => header.name)).toEqual(['Issue', 'Pages', 'Copy'])
  expect(byRole('row')[1]?.children.map(cell => cell.text)).toEqual(['A | B', '', 'Read'])
  expect(byRole('spinbutton')[0]?.value).toBe('4')
  expect(byRole('textbox')[0]?.value).toBe('First line\nSecond  line')
  expect(byRole('combobox')[0]).toMatchObject({ value: 'Pine', selectedOptions: [{ label: 'Pine', value: 'p' }] })
  expect(byRole('checkbox')[0]?.checked).toBe(true)
  expect(byRole('status')[0]).toMatchObject({ name: '', text: 'Still here' })
  expect(first.text).toContain('heading "Notes 2" [level=2]')
  expect(first.text).toContain('button "Save"')
  expect(first.text).toContain('textbox "Summary" [value="First line\\nSecond  line"]')
  expect(first.lines).toEqual(expect.arrayContaining(['No reviews', 'Try later']))
  const page = await pageFor(client)
  await page.getByRole('textbox').fill('  A new\nnote  ')
  expect(all((await client.look()).tree).find(node => node.role === 'textbox')?.value).toBe('  A new\nnote  ')
})

test('no direct, background or redirected request can reach another origin', async () => {
  const foreign: string[] = []
  const background: string[] = []
  await using outside = await listen((url, response) => {
    foreign.push(url.href)
    response.end('Other app')
  })
  await using site = await listen((url, response) => {
    if (url.pathname === '/background.js') background.push(url.pathname)
    if (url.origin !== site.url) {
      foreign.push(url.href)
      response.writeHead(403).end()
      return
    }
    if (url.pathname === '/leave') {
      response.writeHead(302, { Location: outside.url + '/destination' }).end()
      return
    }
    if (url.pathname === '/again') {
      response.writeHead(303, { Location: '/leave' }).end()
      return
    }
    response.end(`<h1>Here</h1><img src="${outside.url}/asset"><img src="/leave">
      <script>navigator.serviceWorker.register('/background.js').catch(() => {})</script>`)
  })
  const settings = { address: site.url, proxy: site.url, signal }
  await using client = await person(browser, settings)
  for (const path of [outside.url + '/', '//' + new URL(outside.url).host, '/\\not-here', 'file:///books', '/books/%2e%2e/more']) {
    await expect(client.open(path)).rejects.toThrow(/path/)
    await expect(client.request({ method: 'GET', path })).rejects.toThrow(/path/)
  }
  const view = await client.open('/')
  expect(view.notLoaded).toContainEqual({ kind: 'blocked', origin: outside.url })
  expect(view.text).toContain('not loaded')
  expect((await client.request({ method: 'GET', path: '/leave' })).status).toBe(302)
  await expect(client.open('/again', 'side')).rejects.toThrow()
  await expect(person(browser, { ...settings, signIn: '/leave' })).rejects.toThrow()
  expect((await client.look()).path).toBe('/')
  expect(foreign).toEqual([])
  expect(background).toEqual([])
})

test('polling does not delay a view and failures belong to the document that saw them', async () => {
  let pendingPoll: ServerResponse | undefined
  await using site = await listen((url, response) => {
    switch (url.pathname) {
      case '/pulse':
        // Keep the network busy while leaving connections free for the next page.
        pendingPoll?.end()
        pendingPoll = response
        response.writeHead(200).write('still loading')
        break
      case '/broken.js':
        response.writeHead(503).end()
        break
      case '/busy':
        response.end(`<main><h1>Shipping</h1></main>
          <script src="/broken.js"></script>
          <script>fetch('/pulse'); setInterval(() => fetch('/pulse'), 100); throw new TypeError('not ready')</script>`)
        break
      case '/blank':
        response.end('<script>throw new ReferenceError("missing")</script>')
        break
      case '/stopped':
        response.writeHead(502).end('<p>Temporary problem</p>')
        break
      default:
        response.end('<h1>Available</h1>')
    }
  })
  await using client = await person(browser, { address: site.url, proxy: site.url, signal: AbortSignal.timeout(5000) })
  const live = await client.open('/busy')
  expect(live.text).toContain('script error TypeError')
  expect(live).toMatchObject({
    status: 200, empty: false, scriptErrors: ['TypeError'],
    notLoaded: [{ kind: 'response', path: '/broken.js', status: 503 }],
  })
  expect(await client.open('/blank', 'empty')).toMatchObject({ empty: true, scriptErrors: ['ReferenceError'], notLoaded: [] })
  expect(await client.open('/stopped')).toMatchObject({
    status: 502, scriptErrors: [], notLoaded: [{ kind: 'response', path: '/stopped', status: 502 }],
  })
  expect(await client.open('/')).toMatchObject({ empty: false, scriptErrors: [], notLoaded: [] })
  expect((await client.look('empty')).scriptErrors).toEqual(['ReferenceError'])
  expect(live.scriptErrors).toEqual(['TypeError'])
})

test.each(['redirect', 'short body'])('only a successful retry counts as a recovery after a %s', async failure => {
  let available = false
  await using site = await listen(({ pathname }, response) => {
    if (pathname === '/login') return response.writeHead(401).end()
    if (pathname !== '/trips') return response.end('<h1>Trips</h1>')
    if (available) return response.write('Sail')
    if (failure === 'redirect') return response.writeHead(302, { Location: '/login' }).end()
    response.writeHead(200, { 'Content-Length': 20, Connection: 'close' }).end('Sa')
  })
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  await client.open('/')
  const page = await pageFor(client)
  async function failedLoad() {
    const body = await page.evaluate(async () => {
      try {
        const reply = await fetch('/trips')
        return await reply.text()
      } catch {
        return null
      }
    })
    expect(body).toBe(failure === 'redirect' ? '' : null)
    return client.look()
  }
  const first = await failedLoad()
  expect(first.notLoaded).toEqual(failure === 'redirect'
    ? [{ kind: 'response', path: '/login', status: 401 }]
    : [{ kind: 'request', path: '/trips' }])
  expect((await failedLoad()).recoveries).toBe(0)
  available = true
  // The page can stop a stream after reading the first trip.
  const stopped = page.waitForEvent('requestfailed', request => request.url() === site.url + '/trips')
  const trip = await page.evaluate(async () => {
    const stop = new AbortController()
    const reply = await fetch('/trips', { signal: stop.signal })
    const first = await reply.body!.getReader().read()
    stop.abort()
    return new TextDecoder().decode(first.value)
  })
  await stopped
  expect(trip).toBe('Sail')
  expect(await client.look()).toMatchObject({ recoveries: 1, notLoaded: first.notLoaded })
})

test('a page that shows the copy it kept after a 304 has recovered', async () => {
  const answers = [503, 304]
  await using site = await listen(({ pathname }, response) => {
    if (pathname === '/trips') response.writeHead(answers.shift()!).end()
    else response.end('<h1>Trips</h1>')
  })
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  await client.open('/')
  const page = await pageFor(client)
  const load = () => page.evaluate(async () => (await fetch('/trips', { headers: { 'If-None-Match': '"1"' } })).status)
  expect([await load(), await load()]).toEqual([503, 304])
  expect(await client.look()).toMatchObject({ recoveries: 1, notLoaded: [{ kind: 'response', path: '/trips', status: 503 }] })
})

test('a refused form or request is told apart from a part that did not load', async () => {
  const answers: Record<string, number> = { '/order': 422, '/stock': 409, '/down': 503 }
  await using site = await listen((url, response, request) => {
    if (request.method === 'POST') response.writeHead(answers[url.pathname]!).end('<h1>Sold out</h1>')
    else if (url.pathname !== '/') response.writeHead(404).end()
    else response.end(`<form method="post" action="/order"><button>Order</button></form><img src="/seeds.png">
      <script>for (const path of ['/stock', '/down']) fetch(path, { method: 'POST' })</script>`)
  })
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  const { notLoaded } = await client.open('/')
  expect(notLoaded.toSorted((a, b) => a.kind === b.kind ? 0 : a.kind < b.kind ? -1 : 1)).toMatchObject([
    { kind: 'refused', path: '/stock', status: 409 }, { kind: 'response' }, { kind: 'response' },
  ])
  expect(notLoaded).toContainEqual({ kind: 'response', path: '/down', status: 503 })
  expect(notLoaded).toContainEqual({ kind: 'response', path: '/seeds.png', status: 404 })
  const page = await pageFor(client)
  await page.getByRole('button', { name: 'Order' }).click()
  await page.getByText('Sold out').waitFor()
  expect(await client.look()).toMatchObject({
    path: '/order', status: 422, notLoaded: [{ kind: 'refused', path: '/order', status: 422, document: true }],
  })
  expect((await client.open('/order')).notLoaded).toEqual([{ kind: 'response', path: '/order', status: 404, document: true }])
})

test('passwords in a table stay out of the tree, enclosing names and picture', async () => {
  await using site = await listen((_url, response) => response.end(`
    <table><tr><td><label>Code <input type="password" value="invented word"></label></td></tr></table>
    <input type="text" autocomplete="new-password" aria-label="New code" value="fictional phrase">
    <input type="password" role="button" aria-label="Extra code" value="invented phrase">`))
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  const view = await client.open('/')
  expect(JSON.stringify(view)).not.toMatch(/invented word|fictional phrase|invented phrase/)
  const picture = await client.picture()
  const page = await pageFor(client)
  await page.getByLabel('Code', { exact: true }).fill('new')
  await page.getByLabel('New code').fill('also new')
  await page.getByLabel('New code').blur()
  expect((await client.picture()).equals(picture)).toBe(true)
})

test('cancellation closes an unfinished navigation and request without ending another attempt', async () => {
  const { promise, resolve } = Promise.withResolvers<void>()
  let waiting = 0
  await using site = await listen((url, response) => {
    if (url.pathname === '/wait') {
      if (++waiting === 2) resolve()
    } else if (url.pathname === '/denied') {
      response.writeHead(403).end()
    } else response.end('<h1>Ready</h1>')
  })
  const settings = { address: site.url, proxy: site.url, signal }
  await using other = await person(browser, settings)
  await other.open('/')
  await expect(person(browser, { ...settings, signIn: '/denied' })).rejects.toThrow(/403/)
  const attempt = new AbortController()
  await using client = await person(browser, { ...settings, signal: attempt.signal })
  const pending = Promise.allSettled([client.open('/wait'), client.request({ path: '/wait', method: 'POST' })])
  await promise
  attempt.abort()
  await client.close()
  expect((await pending).map(result => result.status)).toEqual(['rejected', 'rejected'])
  expect(browser.contexts()).toHaveLength(1)
  expect((await other.look()).text).toContain('Ready')
  await expect(client.picture()).rejects.toThrow()
  await expect(person(browser, { ...settings, signal: attempt.signal })).rejects.toThrow()
})

test('cancellation while a tab is opening ends the visit and leaves no browser context', async () => {
  await using site = await listen((_url, response) => response.end('<h1>Ready</h1>'))
  const attempt = new AbortController()
  const client = await person(browser, { address: site.url, proxy: site.url, signal: attempt.signal })
  const opening = client.open('/')
  attempt.abort()
  await expect(opening).rejects.toThrow()
  await client.close()
  expect(browser.contexts()).toEqual([])
})

test('field values follow the accessible controls even when their reading order differs from the DOM', async () => {
  await using site = await listen((_url, response) => response.end(`
    <div role="group" aria-owns="to from"></div>
    <input id="from" aria-label="From" value="First">
    <input id="to" aria-label="To" value="Last">`))
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  const view = await client.open('/')
  expect(all(view.tree).filter(node => node.role === 'textbox').map(node => [node.name, node.value]).toArray())
    .toEqual([['To', 'Last'], ['From', 'First']])
})

test('passwords in web components stay private without changing unrelated names', async () => {
  await using site = await listen((_url, response) => response.end(`
    <h1>Keys</h1><input type="password" value="   ">
    <div><template shadowrootmode="open"><input type="password" aria-label="Enter" value="fictional phrase"></template></div>`))
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  const view = await client.open('/')
  expect(all(view.tree).find(node => node.role === 'heading')?.name).toBe('Keys')
  expect(JSON.stringify(view)).not.toContain('fictional phrase')
})

test('an attachment and a no-content response keep the failures of the page still on screen', async () => {
  await using site = await listen((url, response) => {
    if (url.pathname === '/copy') response.writeHead(200, { 'Content-Disposition': 'attachment; filename="copy.txt"' }).end('Sample')
    else if (url.pathname === '/same') response.writeHead(204).end()
    else response.end('<a href="/copy">Copy</a><a href="/same">Stay</a><script>throw new TypeError()</script>')
  })
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  await client.open('/')
  const page = await pageFor(client)
  const download = page.waitForEvent('download')
  await page.getByRole('link', { name: 'Copy' }).click()
  await download
  expect(await client.look()).toMatchObject({ path: '/', status: 200, scriptErrors: ['TypeError'] })
  const received = page.waitForResponse('**/same')
  await page.getByRole('link', { name: 'Stay' }).click()
  await received
  expect(await client.look()).toMatchObject({ path: '/', status: 200, scriptErrors: ['TypeError'] })
})

test('simultaneous attempts use their own proxy at the same address, including repeated requests', async () => {
  await using trap = await listen((_url, response) => response.writeHead(500).end())
  await using first = await listen((_url, response) => response.end('<h1>East</h1>'))
  await using second = await listen((_url, response) => response.end('<h1>West</h1>'))
  await Promise.all([first, second].map(async (site, index) => {
    const name = index === 0 ? 'East' : 'West'
    await using client = await person(browser, { address: trap.url, proxy: site.url, signal })
    expect((await client.open('/')).lines).toEqual([name])
    for (let i = 0; i < 2; i++) {
      const answer = await client.request({ method: 'GET', path: '/' })
      expect(answer.body.toString()).toBe('<h1>' + name + '</h1>')
    }
  }))
})

test('a page can move, fill itself or redirect while it is read', async () => {
  const pages: Record<string, string> = {
    '/turning': `<style>@keyframes turn { to { rotate: 1turn } }</style><h1>Seeds</h1>
      <div role="progressbar" style="width: 40px; height: 40px; animation: turn 1s linear infinite"></div>`,
    '/growing': `<h1>Seeds</h1><ul id="list"></ul><label>Search <input value="oak"></label>
      <script>setInterval(() => list.append(document.createElement('li')), 5)</script>`,
    '/range': `<h1>Seeds</h1><style>input { position: absolute; top: 80px; left: 0 }</style>
      <input type="range" aria-label="From" value="10"><input type="range" aria-label="To" value="90">`,
    '/moved': `<p>One moment</p><script>addEventListener('load', () => location.replace('/still'))</script>`,
    '/refreshed': '<meta http-equiv="refresh" content="0; url=/still"><p>One moment</p>',
    '/renamed': `<h1>Seeds</h1><script>addEventListener('load', () => setTimeout(() => history.replaceState({}, '', '/still'), 5))</script>`,
    '/again': `<h1>Seeds</h1><script>addEventListener('load', () => sessionStorage.again ??= location.reload() ?? 1)</script>`,
  }
  await using site = await listen((url, response) => response.end(pages[url.pathname] ?? '<h1>Seeds</h1>'))
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  for (const path of Object.keys(pages)) {
    for (let i = 0; i < 5; i++) {
      const { tree, status } = await client.open(path, path.slice(1))
      expect([path, status, all(tree).find(node => node.role === 'heading')?.name]).toEqual([path, 200, 'Seeds'])
    }
  }
  const values = async (tab: string) => all((await client.look(tab)).tree).filter(node => node.value !== undefined)
    .map(node => [node.name, node.value]).toArray()
  expect(await values('growing')).toEqual([['Search', 'oak']])
  expect(await values('range')).toEqual([['From', '10'], ['To', '90']])
  expect((await client.look('moved')).path).toBe('/still')
})

test('a visit works right after visits that failed', async () => {
  const visited: string[] = []
  await using site = await listen((url, response, request) => {
    visited.push(url.pathname)
    if (url.pathname === '/away') response.writeHead(302, { Location: 'http://other.test/' }).end()
    else if (url.pathname === '/broken') request.socket.destroy()
    else response.end('<h1>Seeds</h1>')
  })
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  for (const failing of [['/away'], ['/broken'], ['/broken', '/broken', '/away']]) {
    for (const path of failing) await expect(client.open(path)).rejects.toThrow('net::ERR_')
    visited.length = 0
    expect(await client.open('/')).toMatchObject({ path: '/', status: 200, lines: ['Seeds'], notLoaded: [] })
    expect(visited).toEqual(['/'])
  }
  await expect(client.open('/away')).rejects.toThrow('net::ERR_')
  await expect(client.look()).rejects.toThrow('The page is outside this app')
})

test('fields keep their own values while they move', async () => {
  await using site = await listen((_url, response) => response.end(`<style>@keyframes slide { from { translate: 300px } }</style>
    <div style="animation: slide .3s linear"><seed-key></seed-key><label>Name <input value="June"></label></div>
    <script>
      customElements.define('seed-key', class extends HTMLElement {
        connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<label>Password <input type="password" value="oak"></label>' }
      })
    </script>`))
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  for (let i = 0; i < 8; i++) {
    const { tree } = await client.open('/')
    expect(all(tree).filter(node => node.role === 'textbox').map(node => [node.name, node.text, node.value]).toArray())
      .toEqual([['Password', '[private]', undefined], ['Name', 'June', 'June']])
  }
})

test('overlapping fields can be in a different order in the tree', async () => {
  await using site = await listen((_url, response) => response.end(`
    <style>input { position: absolute; top: 0; left: 0 }</style>
    <div role="group" aria-owns="to from high low"></div>
    <input type="range" id="from" aria-label="From" value="10">
    <input type="range" id="to" aria-label="To" value="90">
    <input type="range" id="low" value="25"><input type="range" id="high" value="75">
    <login-box><template shadowrootmode="open">
      <input style="position: absolute; top: 0; left: 0" type="password" aria-label="Code" value="invented word">
    </template></login-box>
    <input aria-label="Name" value="June">`))
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  const view = await client.open('/')
  expect(JSON.stringify(view)).not.toContain('invented word')
  expect(all(view.tree).filter(node => node.value !== undefined).map(node => [node.name, node.value]).toArray())
    .toEqual([['To', '90'], ['From', '10'], ['', '75'], ['', '25'], ['Name', 'June']])
})

test('a field taking the place of another during a read cannot uncover a password', async () => {
  await using site = await listen((_url, response) => response.end(`
    <style>input, [role=textbox] { display: block; width: 160px; height: 24px; box-sizing: border-box }</style>
    <input aria-label="Name" value="June"><input type="password" aria-label="Code" value="invented word">
    <div role="textbox" contenteditable aria-label="Notes">New</div>`))
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  await client.open('/')
  const page = await pageFor(client)
  const snapshot = page.ariaSnapshotJSON.bind(page)
  using spy = vi.spyOn(page, 'ariaSnapshotJSON')
  for (const change of [
    '<p style="margin: 0; height: 24px">Notice</p>',
    '<input aria-label="Town" value="York">',
    '<style>input[type=password] { translate: 0 24px } [role=textbox] { translate: 0 -24px }</style>',
  ]) {
    spy.mockImplementationOnce(async options => {
      const tree = await snapshot(options)
      await page.locator('body').evaluate((body, html) => body.insertAdjacentHTML('afterbegin', html), change)
      return tree
    })
    const view = await client.look()
    expect(JSON.stringify(view)).not.toContain('invented word')
    expect(all(view.tree).find(node => node.name === 'Name')?.value).toBe('June')
    expect(all(view.tree).find(node => node.name === 'Code')?.text).toBe('[private]')
  }
})

test('replacing a password with an editor during a read keeps the password out of the row', async () => {
  await using site = await listen((_url, response) => response.end(`
    <table><tr><td><input type="password" aria-label="Code" value="invented word"></td></tr></table>`))
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  await client.open('/')
  const page = await pageFor(client)
  const snapshot = page.ariaSnapshotJSON.bind(page)
  using spy = vi.spyOn(page, 'ariaSnapshotJSON')
  spy.mockImplementationOnce(async options => {
    const tree = await snapshot(options)
    await page.locator('td').evaluate(cell => {
      cell.innerHTML = '<div role="textbox" aria-label="Notes" contenteditable>Draft</div>'
    })
    return tree
  })
  const view = await client.look()
  expect(JSON.stringify(view)).not.toContain('invented word')
  expect(all(view.tree).find(node => node.role === 'textbox')).toMatchObject({ name: 'Notes', value: 'Draft' })
})

test('the text of web components counts as text of the page', async () => {
  await using site = await listen((_url, response) => response.end(`<seed-shop></seed-shop>
    <script>
      customElements.define('seed-row', class extends HTMLElement {
        connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<style>p { color: red }</style><p>Two left</p>' }
      })
      customElements.define('seed-shop', class extends HTMLElement {
        connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '3 kinds <b>of oak</b><seed-row></seed-row><p hidden>Sold out</p>' }
      })
      throw new TypeError('late')
    </script>`))
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  expect(await client.open('/')).toMatchObject({ empty: false, lines: ['3 kinds of oak', 'Two left'], scriptErrors: ['TypeError'] })
})

test('hidden text in a web component cannot hide a blank page after a script fails', async () => {
  await using site = await listen((_url, response) => response.end(`
    <stock-list style="visibility: hidden"><template shadowrootmode="open">Loading</template></stock-list>
    <script>throw new TypeError()</script>`))
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  expect(await client.open('/')).toMatchObject({ empty: true, lines: [], scriptErrors: ['TypeError'] })
})

test('web components keep line breaks and slotted text together with their labels', async () => {
  await using site = await listen((_url, response) => response.end(`
    <stock-list><template shadowrootmode="open">Available<br>Today<p>Stock: <slot></slot> bags</p></template>5</stock-list>`))
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  expect((await client.open('/')).lines).toEqual(['Available', 'Today', 'Stock: 5 bags'])
})

test('a control belongs to the nearest heading above it, also in a page header or a link', async () => {
  await using site = await listen((_url, response) => response.end(`<header><h1>Seeds</h1></header>
    <main><button>Add</button><ul>
      <li><a href="/1"><h2>Oak</h2></a><button>Order</button></li>
      <li><a href="/2"><h2>Elm</h2></a><button>Order</button></li>
    </ul><button>Print</button></main>`))
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  const { tree } = await client.open('/')
  expect(all(tree).filter(node => node.role === 'button').map(node => [node.name, ...node.headings]).toArray())
    .toEqual([['Add', 'Seeds'], ['Order', 'Seeds', 'Oak'], ['Order', 'Seeds', 'Elm'], ['Print', 'Seeds']])
})

test('the live connection of the app works, one to another origin does not', async () => {
  const connected: string[] = []
  await using site = await listen((_url, response) => response.end(`<p id="own">Waiting</p><p id="other">Waiting</p>
    <script>
      new WebSocket('ws://' + location.host + '/live').onmessage = event => own.textContent = event.data
      new WebSocket('ws://other.test/live').onclose = () => other.textContent = 'Closed'
    </script>`))
  site.on('upgrade', (request, socket) => {
    connected.push(request.headers.host!)
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    socket.write(Buffer.from([0x81, 4, ...Buffer.from('Oak!')]))
    socket.resume().on('end', () => socket.end())
  })
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  await client.open('/')
  await expect.poll(async () => (await client.look()).lines).toEqual(['Oak!', 'Closed'])
  expect((await client.look()).notLoaded).toEqual([{ kind: 'blocked', origin: 'ws://other.test' }])
  expect(connected).toEqual([new URL(site.url).host])
})

test('going back shows the page as it was, unless the app forbids keeping it', async () => {
  let version = 0
  await using site = await listen((url, response) => {
    if (url.pathname === '/fresh') response.setHeader('Cache-Control', 'no-store')
    response.end('<h1>Version ' + ++version + '</h1>')
  })
  await using client = await person(browser, { address: site.url, proxy: site.url, signal })
  for (const [path, lines] of [['/kept', ['Version 1']], ['/fresh', ['Version 5']]] as const) {
    await client.open(path)
    await client.open('/next')
    await (await pageFor(client)).goBack()
    expect(await client.look()).toMatchObject({ path, status: 200, lines })
  }
})

test('ending the whole run closes its browser and everybody in it quietly', async () => {
  await using site = await listen((_url, response) => response.end('<h1>Seeds</h1>'))
  const run = new AbortController()
  const own = await start(run.signal)
  const people = await Promise.all(Array.from({ length: 5 }, () => person(own, { address: site.url, proxy: site.url, signal: run.signal })))
  await Promise.all(people.map(client => client.open('/')))
  run.abort()
  await expect.poll(() => own.isConnected()).toBe(false)
  await Promise.all(people.map(client => client.close()))
  expect(own.contexts()).toEqual([])
})
