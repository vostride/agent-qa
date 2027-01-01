import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { setTimeout } from 'node:timers/promises'
import { StepReply } from '@vostride/protocol/worker'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { act } from './actions.ts'
import { person, start, tabFor, type Person } from './context.ts'

const { signal } = new AbortController()
let browser: Awaited<ReturnType<typeof start>>
beforeAll(async () => {
  browser = await start(signal)
})
afterAll(async () => {
  await browser?.close()
})

async function site(html: string, answer = (path: string, response: ServerResponse, _request: IncomingMessage) => {
  response.end(path.slice(1))
}) {
  const server = createServer((request, response) => {
    const path = new URL(request.url!, 'http://' + request.headers.host).pathname
    if (path === '/') response.writeHead(200, { 'Content-Type': 'text/html' }).end(html)
    else answer(path, response, request)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const listener = server.address()
  if (!listener || typeof listener === 'string') throw new Error('No listener')
  const address = 'http://127.0.0.1:' + listener.port
  return Object.assign(server, { settings: { address, proxy: address, signal } })
}

const as = 'reader'
const button = (name: string) => ({ as, do: 'click', role: 'button', name } as const)
async function done(client: Person, step: Parameters<typeof act>[1]) {
  const observation = await act(client, step)
  expect(StepReply.parse(observation.result).outcome).toBe('done')
  return observation
}

test.each(['replace', 'ignore', 'cancel'])('a later selection finishes before the earlier reply (%s)', async mode => {
  const sent: string[] = []
  await using app = await site(`
    <button>Fern</button><button>Oak</button><p></p>
    <script>
      let previous
      document.onclick = async event => {
        const name = event.target.textContent
        if ('${mode}' === 'cancel') previous?.abort()
        const current = previous = new AbortController()
        try {
          const reply = await fetch('/' + name, { signal: current.signal })
          const value = await reply.text()
          if ('${mode}' !== 'ignore' || previous === current) document.querySelector('p').textContent = value
        } catch {}
      }
    </script>`, (path, response) => {
    sent.push(path)
    response.end(path.slice(1))
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { page, late } = await tabFor(client)
  const received: string[] = []
  page.on('response', response => received.push(new URL(response.url()).pathname))
  const title = page.locator('p')
  late.hold()
  expect(await done(client, button('Fern'))).toMatchObject({ requested: true, live: false })
  expect(late.pass()).toBe(true)
  expect(sent).toEqual(['/Fern'])
  expect(await title.textContent()).toBe('')
  await done(client, button('Oak'))
  expect(await title.textContent()).toBe('Oak')
  const { timing, first } = await late.arrive()
  expect(timing).toBe(mode === 'cancel' ? 'cancelled' : 'late')
  expect(first?.result.outcome).toBe('done')
  expect(received).toEqual(mode === 'cancel' ? ['/Oak'] : ['/Oak', '/Fern'])
  expect(await title.textContent()).toBe(mode === 'replace' ? 'Fern' : 'Oak')
  await done(client, button('Fern'))
  expect(await title.textContent()).toBe('Fern')
  expect(sent).toEqual(['/Fern', '/Oak', '/Fern'])
})

test.each([200, 500])('both searches wait for the last key and a pause of %i ms', async delay => {
  await using app = await site(`
    <label>Find<input></label><p></p>
    <script>
      let timer
      document.oninput = event => {
        clearTimeout(timer)
        const term = event.target.value
        if (term === 'rain') new Image().src = '/spinner'
        timer = setTimeout(async () => {
          const answer = await fetch('/' + term)
          document.querySelector('p').append(await answer.text())
        }, ${delay})
      }
    </script>`)
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { page, late } = await tabFor(client)
  const field = { as, do: 'type', role: 'textbox', name: 'Find' } as const
  late.hold()
  await done(client, { ...field, text: 'wind' })
  expect(late.pass()).toBe(true)
  expect(await done(client, { ...field, text: 'rain' })).toMatchObject({ requested: true })
  expect(await page.locator('p').textContent()).toBe('rain')
  expect((await late.arrive()).timing).toBe('late')
  expect(await page.locator('p').textContent()).toBe('rainwind')
})

test('two submits keep their own replies, including a redirect and a row that arrives after a refusal', async () => {
  const sent: string[] = []
  await using app = await site(`
    <form><button>Reserve</button><button>Release</button></form>
    <table><tr><th>Result</th></tr></table>
    <script>
      document.onsubmit = async event => {
        event.preventDefault()
        const reply = await fetch('/' + event.submitter.textContent, { method: 'POST' })
        const text = await reply.text()
        document.querySelector('table').insertRow().insertCell().textContent = text
      }
    </script>`, (path, response, request) => {
    sent.push(request.method + ' ' + path)
    if (path === '/Reserve') response.writeHead(307, { Location: '/places' }).end()
    else if (path === '/places') response.writeHead(409).end('Already taken')
    else response.end('Released')
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { late } = await tabFor(client)
  late.hold()
  await done(client, button('Reserve'))
  late.pass()
  const second = await done(client, button('Release'))
  expect(second.result).toMatchObject({ form: { path: '/', button: 'Release', outcome: 'accepted' } })
  expect(second.view?.lines).toContain('Released')
  expect(second.view?.lines).not.toContain('Already taken')
  const { first, timing } = await late.arrive()
  expect(timing).toBe('late')
  expect(StepReply.parse(first?.result)).toMatchObject({
    outcome: 'done', form: { path: '/', button: 'Reserve', outcome: 'refused' },
    after: { notLoaded: [{ kind: 'refused', path: '/places', status: 409 }] },
  })
  expect(first?.view?.lines).toContain('Already taken')
  expect(sent).toEqual(['POST /Reserve', 'POST /places', 'POST /Release'])
})

test.each([200, 503])('a cancelled query already answered with %i is distinct from an unanswered POST', async status => {
  await using app = await site(`
    <button onclick="query()">Find</button><button onclick="controller.abort()">Stop</button>
    <button onclick="fetch('/save',{method:'POST'}).catch(() => {})">Save</button>
    <script>
      const controller = new AbortController()
      function query() {
        fetch('/query', {
          method: 'POST', signal: controller.signal, body: JSON.stringify({query:'{ books { topic } }'})
        }).catch(() => {})
      }
    </script>`, (path, response) => {
    if (path === '/save') response.destroy()
    else response.writeHead(status, { 'X-Example': 'internal-header' }).write('private-text')
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { late } = await tabFor(client)
  late.hold()
  await done(client, button('Find'))
  expect(late.pass()).toBe(true)
  expect(await done(client, button('Stop'))).toMatchObject({ requested: false })
  const arrival = await late.arrive()
  expect(arrival.timing).toBe('cancelled')
  expect(StepReply.parse(arrival.first?.result)).toMatchObject({
    outcome: 'done', after: { notLoaded: status < 500 ? [] : [{ kind: 'response', status, path: '/query' }] },
  })
  expect(JSON.stringify(arrival)).not.toMatch(/private-text|internal-header|books/)
  late.hold()
  const lost = await act(client, button('Save'))
  expect(lost).toMatchObject({ requested: true, result: { outcome: 'unknown', because: expect.stringContaining('complete reply') } })
  expect(late.pass()).toBe(false)
  expect((await late.arrive()).timing).toBeUndefined()
})

test('a failed follow-up write stays with the action whose reply triggered it', async () => {
  await using app = await site(`
    <button onclick="find()">Find</button>
    <button onclick="fetch('/second')">Next</button><p></p>
    <script>
      async function find() {
        await fetch('/first')
        const more = await (await fetch('/more')).text()
        await new Promise(requestAnimationFrame)
        await new Promise(requestAnimationFrame)
        await fetch('/save', { method:'POST' }).catch(() => {})
        document.querySelector('p').textContent = more
      }
    </script>`, async (path, response) => {
    if (path === '/more') await setTimeout(100)
    if (path === '/save') response.destroy()
    else response.end(path.slice(1))
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { late } = await tabFor(client)
  late.hold()
  await done(client, button('Find'))
  late.pass()
  const second = await done(client, button('Next'))
  expect(second.view?.lines).not.toContain('more')
  const { first, timing } = await late.arrive()
  expect(timing).toBe('late')
  expect(first?.result).toMatchObject({ outcome: 'unknown', because: expect.stringContaining('complete reply') })
  expect(first?.view?.lines).toContain('more')
  expect(second.result.outcome).toBe('done')
})

test('an XHR poll and a batch larger than the connection pool arrive in response order', async () => {
  const size = 512 * 1024
  const answers: string[] = []
  await using app = await site(`
    <button onclick="start()">Start</button><button onclick="load('/last')">Finish</button>
    <p></p>
    <script>
      const output = document.querySelector('p')
      async function load(path) {
        const response = await fetch(path)
        output.append((await response.text()).slice(0, 1))
      }
      function start() {
        for (let i = 0; i < 9; i++) load('/' + i)
        const timer = setInterval(() => {
          clearInterval(timer)
          const poll = new XMLHttpRequest()
          poll.onload = () => output.append(poll.responseText)
          poll.open('GET', '/poll')
          poll.send()
        }, 20)
      }
    </script>`, (path, response) => {
    if (path === '/poll') response.end('p')
    else if (path === '/last') response.end('L')
    else response.end(path.slice(1).repeat(size))
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { page, session, late } = await tabFor(client)
  session.on('Fetch.requestPaused', ({ request, responseStatusCode }) => {
    if (responseStatusCode) answers.push(new URL(request.url).pathname)
  })
  const delivered: string[] = []
  page.on('response', response => delivered.push(new URL(response.url()).pathname))
  late.hold()
  await done(client, button('Start'))
  late.pass()
  expect(answers).toHaveLength(10)
  expect(answers).toContain('/poll')
  expect(delivered).toEqual([])
  await done(client, button('Finish'))
  expect(await page.locator('p').textContent()).toBe('L')
  expect((await late.arrive()).timing).toBe('late')
  expect(delivered).toEqual(['/last', ...answers])
  expect(await page.locator('p').textContent()).toMatch(/^L[0-8p]{10}$/)
})

test('only the replies of the main frame wait, even across same-address requests in other frames and tabs', async () => {
  await using app = await site(`
    <button onclick="fetch('/data').then(() => document.querySelector('p').textContent = 'here')">Read</button><p></p>
    <iframe src="/frame"></iframe>`, (path, response) => {
    if (path === '/frame') response.writeHead(200, { 'Content-Type': 'text/html' }).end(`
      <script>onmessage = async () => { await fetch('/data'); document.body.append('there') }</script><body>`)
    else response.end('ok')
  })
  await using client = await person(browser, app.settings)
  await Promise.all([client.open('/'), client.open('/', 'other')])
  const { page, late } = await tabFor(client)
  late.hold()
  await done(client, button('Read'))
  await page.locator('iframe').evaluate(node => (node as HTMLIFrameElement).contentWindow!.postMessage('read', '*'))
  await page.frameLocator('iframe').getByText('there').waitFor()
  const outside = await done(client, { ...button('Read'), tab: 'other' })
  expect(outside.view?.lines).toContain('here')
  expect((await client.look()).lines).not.toContain('here')
  late.pass()
  const { first } = await late.arrive()
  expect(first?.view?.lines).toContain('here')
})

test('a blocked redirect cannot supply timing or reach the other app', async () => {
  let reached = false
  await using other = await site('', (_, response) => {
    reached = true
    response.end()
  })
  await using app = await site(`<button onclick="fetch('/out').catch(() => {})">Go</button>`, (_, response) => {
    response.writeHead(302, { Location: other.settings.address + '/away' }).end()
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { late } = await tabFor(client)
  late.hold()
  const first = await done(client, button('Go'))
  expect(late.pass()).toBe(false)
  expect((await late.arrive()).timing).toBeUndefined()
  expect(first).toMatchObject({ requested: true, result: { after: {
    notLoaded: [{ kind: 'blocked', origin: other.settings.address }],
  } } })
  expect(reached).toBe(false)
})

test('only an outgoing socket frame distinguishes a live request from a local filter', async () => {
  await using app = await site(`
    <button onclick="navigator.sendBeacon('/seen');document.querySelector('p').textContent = 'Local'">Filter</button>
    <button onclick="socket.send('example message')">Send</button><p></p>
    <script>
      const socket = new WebSocket('ws://' + location.host + '/live')
      socket.onopen = () => document.querySelector('p').textContent = 'Ready'
    </script>`)
  app.on('connect', (_request, socket, head) => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length) socket.unshift(head)
    app.emit('connection', socket)
  })
  app.on('upgrade', (request, socket) => {
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    socket.resume().on('end', () => socket.end())
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { page, late } = await tabFor(client)
  await page.getByText('Ready').waitFor()
  late.hold()
  const local = await done(client, button('Filter'))
  expect(local).toMatchObject({ requested: false, live: false })
  expect(local.view?.lines).toContain('Local')
  expect(late.pass()).toBe(false)
  const sent = await done(client, button('Send'))
  expect(sent).toMatchObject({ requested: false, live: true })
  expect(JSON.stringify(sent)).not.toContain('example message')
  expect((await late.arrive()).timing).toBeUndefined()
  // At the same moment as another person's action, the frame ends the wait for a request before the clock does.
  using timeout = vi.spyOn(AbortSignal, 'timeout')
  timeout.mockReturnValue(signal)
  const timed = await done(client, { ...button('Send'), timing: { acting: async () => {}, observe() {} } })
  expect(timed).toMatchObject({ requested: false, live: true })
})

test('a control that goes off right before its input is given up, and works once the held reply has arrived', async () => {
  await using app = await site(`
    <button onclick="load()">Load</button><button id="pick" onclick="show('Oak')">Oak</button>
    <label>Note<input id="note" oninput="show(this.value)"></label>
    <label>Tree<select id="tree" onchange="show(this.value)"><option>Elm</option><option>Oak</option></select></label><p></p>
    <script>
      const show = text => document.querySelector('p').append(text)
      const oak = tree.options[1]
      const load = () => fetch('/Fern').then(reply => reply.text()).then(text => {
        show(text)
        pick.disabled = note.disabled = note.readOnly = oak.disabled = false
        if (!oak.isConnected) tree.append(oak)
      })
    </script>`)
  async function play(later: Parameters<typeof act>[1], block: string) {
    await using client = await person(browser, app.settings)
    await client.open('/')
    const { page, late } = await tabFor(client)
    late.hold()
    await done(client, button('Load'))
    expect(late.pass()).toBe(true)
    // Many pages show that they are loading only after a moment. Here it comes after the last look at the control.
    const acting = () => page.evaluate(block)
    const blocked = await act(client, { ...later, timing: { acting, observe() {} } })
    expect(blocked).toMatchObject({ retryable: true, result: { outcome: 'not sent' } })
    expect((await late.arrive()).timing).toBe('late')
    await done(client, later)
    expect(await page.locator('p').textContent()).toBe('FernOak')
  }
  const typed = { as, do: 'type', role: 'textbox', name: 'Note', text: 'Oak' } as const
  const choice = { as, do: 'choose', role: 'combobox', name: 'Tree', option: 'Oak' } as const
  await Promise.all([
    play(button('Oak'), 'pick.disabled = true'), play(typed, 'note.disabled = true'), play(typed, 'note.readOnly = true'),
    play(choice, 'oak.disabled = true'), play(choice, 'oak.remove()'),
  ])
})

test('a page that stays busy with a typed text has received it', async () => {
  await using app = await site(`
    <label>Note<input oninput="work(this.value)"></label><p></p>
    <script>
      function work(text) {
        const end = performance.now() + 5500
        while (performance.now() < end);
        document.querySelector('p').textContent = text
      }
    </script>`)
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { page, late } = await tabFor(client)
  late.hold()
  await done(client, { as, do: 'type', role: 'textbox', name: 'Note', text: 'Oak' })
  expect(await page.locator('p').textContent()).toBe('Oak')
  late.pass()
  await late.arrive()
})

test('a question that opens only with the late reply gets the answer of the first action', async () => {
  await using app = await site(`
    <button onclick="remove()">Delete</button><button>Oak</button><p></p>
    <script>
      async function remove() {
        const count = await (await fetch('/3')).text()
        document.querySelector('p').textContent = confirm('Delete ' + count + '?') ? 'Deleted' : 'Kept'
      }
    </script>`)
  async function play(answer: { dialog?: 'accept' | 'dismiss' }) {
    await using client = await person(browser, app.settings)
    await client.open('/')
    const { page, late } = await tabFor(client)
    late.hold()
    await done(client, { ...button('Delete'), ...answer })
    late.pass()
    await done(client, button('Oak'))
    const { first } = await late.arrive()
    return { result: first?.result, text: await page.locator('p').textContent() }
  }
  expect(await play({ dialog: 'accept' }))
    .toMatchObject({ text: 'Deleted', result: { outcome: 'done', dialog: { text: 'Delete 3?', answer: 'accept' } } })
  expect(await play({})).toMatchObject({ text: 'Kept', result: { outcome: 'unknown', mismatch: true } })
})

test('a visit can hold data fetched by the new page, but the document and a submitted form load normally', async () => {
  await using app = await site(`<form action="/answer"><button>Search</button></form>
    <script>fetch('/list').then(() => document.body.append('Later'))</script>`)
  await using client = await person(browser, app.settings)
  const { late } = await tabFor(client, 'main', true)
  late.hold()
  const first = await done(client, { as, do: 'open', path: '/' })
  expect(first).toMatchObject({ requested: true, result: { loaded: true } })
  expect(first.result).not.toHaveProperty('form')
  expect(first.view?.lines).not.toContain('Later')
  expect(late.pass()).toBe(true)
  const second = await done(client, button('Search'))
  expect(second.result).toMatchObject({ loaded: true, form: { button: 'Search', outcome: 'accepted' } })
  expect((await late.arrive()).timing).toBe('cancelled')
  expect((await client.look()).lines).toEqual(['answer'])
  late.hold()
  const plain = await done(client, { as, do: 'open', path: '/plain' })
  expect(plain.result).not.toHaveProperty('form')
  expect(plain).toMatchObject({ requested: true, result: { loaded: true } })
  expect(late.pass()).toBe(false)
  expect((await late.arrive()).timing).toBeUndefined()
})

test('closing an attempt while a reply is draining frees delivery and the next attempt', async () => {
  const disconnected = Promise.withResolvers<void>()
  await using app = await site(`<button onclick="fetch('/stream')">Connect</button>`, (path, response) => {
    if (path === '/stream') {
      response.once('close', () => disconnected.resolve())
      response.writeHead(200, { 'Content-Length': '100' }).write('start')
    } else response.end('Still here')
  })
  const attempt = new AbortController()
  await using client = await person(browser, { ...app.settings, signal: attempt.signal })
  await client.open('/')
  const { late, page } = await tabFor(client)
  late.hold()
  await done(client, button('Connect'))
  expect(late.pass()).toBe(true)
  const release = late.arrive()
  attempt.abort()
  await expect(release).rejects.toThrow()
  await disconnected.promise
  await client.close()
  expect(page.isClosed()).toBe(true)
  await using next = await person(browser, app.settings)
  expect((await next.open('/ok')).lines).toEqual(['Still here'])
})

test('an incomplete held write cannot inherit another tab’s error or count as accepted', async () => {
  const paused = Promise.withResolvers<void>()
  await using app = await site('', (path, response, request) => {
    if (request.method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'text/html', Connection: 'close' }).end(`
        <form><button>Send</button></form>
        <script>document.onsubmit = event => {
          event.preventDefault()
          fetch(location.pathname, { method:'POST' }).then(r => r.text()).catch(() => {})
        }</script>`)
    } else if (path === '/lost') response.destroy()
    else {
      response.writeHead(200, { 'Content-Length': '800', Connection: 'close' })
      response.write('too short')
      void paused.promise.then(() => response.destroy())
    }
  })
  await using client = await person(browser, app.settings)
  await client.open('/lost', 'other')
  await client.open('/short')
  const { late } = await tabFor(client)
  late.hold()
  await done(client, button('Send'))
  paused.resolve()
  expect(late.pass()).toBe(true)
  const other = await act(client, { ...button('Send'), tab: 'other' })
  const { first } = await late.arrive()
  expect(StepReply.parse(first?.result)).toMatchObject({ outcome: 'unknown', after: { path: '/short' } })
  expect(first?.result).not.toHaveProperty('form')
  expect(other.result).toMatchObject({ outcome: 'unknown', after: { path: '/lost' } })
})

test('a search disabled until delivery waits for its own request again on retry', async () => {
  const sent: string[] = []
  await using app = await site(`
    <label>Term<input></label><p></p>
    <script>
      document.oninput = event => {
        const field = event.target
        field.disabled = true
        setTimeout(async () => {
          const response = await fetch('/' + field.value)
          document.querySelector('p').textContent = await response.text()
          field.disabled = false
        }, 200)
      }
    </script>`, (path, response) => {
    sent.push(path)
    response.end(sent.length + ' results')
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { late } = await tabFor(client)
  const input = { do: 'type', as, role: 'textbox', name: 'Term', privateInput: 'withheld' } as const
  const next = { ...input, text: 'west' }
  late.hold()
  await done(client, { ...input, text: 'east' })
  expect(late.pass()).toBe(true)
  expect(await act(client, next)).toMatchObject({ requested: false, result: { outcome: 'not sent' } })
  expect((await late.arrive()).timing).toBe('late')
  late.pass()
  const retry = await done(client, next)
  expect(retry.requested).toBe(true)
  expect(retry.view?.lines).toContain('2 results')
  expect(retry.view?.text).not.toContain('west')
  expect(retry.view?.text).toContain('[private]')
  expect((await late.arrive()).timing).toBeUndefined()
  expect(sent).toEqual(['/east', '/west'])
})

test('a streamed reply can arrive before the connection closes', async () => {
  await using app = await site(`<button onclick="watch()">Watch</button><p></p>
    <script>
      async function watch() {
        const stream = await fetch('/changes')
        const { value } = await stream.body.getReader().read()
        document.querySelector('p').textContent = new TextDecoder().decode(value)
      }
    </script>`, (_, response) => {
    response.writeHead(200, { 'Content-Type': 'text/plain' }).write('First update')
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { late } = await tabFor(client)
  late.hold()
  const before = await done(client, button('Watch'))
  expect(before.view?.lines).not.toContain('First update')
  expect(late.pass()).toBe(true)
  const { timing, first } = await late.arrive()
  expect(timing).toBe('late')
  expect(first?.view?.lines).toContain('First update')
})

test('a form that writes only after a lookup keeps its own submitter and ignores a draft on blur', async () => {
  const calls: string[] = []
  await using app = await site(`
    <form><input aria-label="Name" onblur="fetch('/seat',{method:'PATCH'})">
    <button>Book</button><button>Check in</button></form>
    <script>
      document.onsubmit = async event => {
        event.preventDefault()
        if (event.submitter.textContent === 'Book') {
          await fetch('/seat')
          await fetch('/seat', { method: 'POST' })
        } else await fetch('/arrival', { method: 'POST' })
      }
    </script>`, (path, response, request) => {
    calls.push(request.method + ' ' + path)
    response.writeHead(path === '/seat' && request.method === 'POST' ? 409 : 200).end()
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  await done(client, { as, do: 'type', role: 'textbox', name: 'Name', text: 'Taylor' })
  const { late } = await tabFor(client)
  late.hold()
  expect((await done(client, button('Book'))).result).not.toHaveProperty('form')
  expect(late.pass()).toBe(true)
  const second = await done(client, button('Check in'))
  expect(second.result).toMatchObject({ form: { button: 'Check in', outcome: 'accepted' } })
  expect(calls.toSorted()).toEqual(['GET /seat', 'PATCH /seat', 'POST /arrival'])
  const { timing, first } = await late.arrive()
  expect(timing).toBe('late')
  expect(calls.at(-1)).toBe('POST /seat')
  expect(StepReply.parse(first?.result)).toMatchObject({ form: { button: 'Book', outcome: 'refused' } })
})

test('cancelling one held request cannot hide another still waiting at the same address', async () => {
  const release = Promise.withResolvers<void>()
  const paused = Promise.withResolvers<void>()
  await using app = await site(`
    <button onclick="load()">Load</button><p></p>
    <script>
      const old = new AbortController()
      window.onmessage = () => old.abort()
      function load() {
        fetch('/list', { method: 'POST', signal: old.signal }).catch(() => {
          setTimeout(() => new Image().src = '/ready', 250)
        })
        fetch('/list', { method: 'POST', headers: { 'X-Choice': 'new' } })
          .then(async reply => document.querySelector('p').textContent = await reply.text())
      }
    </script>`, (path, response, request) => {
    if (path === '/ready') {
      release.resolve()
      response.end()
    } else if (request.headers['x-choice']) void release.promise.then(() => response.writeHead(503).end('Unavailable'))
    else response.end('Old')
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { late, page, session } = await tabFor(client)
  const answers: number[] = []
  session.on('Fetch.requestPaused', ({ responseStatusCode }) => {
    if (!responseStatusCode) return
    answers.push(responseStatusCode)
    paused.resolve()
  })
  late.hold()
  const loading = done(client, button('Load'))
  await paused.promise
  await page.evaluate(() => globalThis.postMessage('cancel', '*'))
  const before = await loading
  late.pass()
  expect(answers).toEqual([200, 503])
  expect(before.view?.lines).not.toContain('Unavailable')
  const { first, timing } = await late.arrive()
  expect(timing).toBe('late')
  expect(first?.view?.lines).toContain('Unavailable')
  expect(first?.result).toMatchObject({ outcome: 'done', after: { notLoaded: [{ kind: 'response', path: '/list', status: 503 }] } })
})

test('a held failure stays with the submitter even when reading it opens another page', async () => {
  await using app = await site(`
    <form><button>Save</button></form><button onclick="fetch('/check')">Check</button>
    <script>
      document.onsubmit = async event => {
        event.preventDefault()
        const reply = await fetch('/save', { method: 'POST' })
        if (!reply.ok) location = '/retry'
      }
    </script>`, (path, response) => {
    if (path === '/save') response.writeHead(503).end()
    else response.end(path.slice(1))
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { late } = await tabFor(client)
  late.hold()
  await done(client, button('Save'))
  late.pass()
  const second = await done(client, button('Check'))
  const { first, timing } = await late.arrive()
  expect(timing).toBe('late')
  expect(first?.result).toMatchObject({
    loaded: true, after: { path: '/retry', notLoaded: [{ kind: 'response', status: 503, path: '/save' }] },
  })
  expect(first?.result).not.toHaveProperty('form')
  expect(second.result.after?.notLoaded).toEqual([])
  expect((await client.look()).notLoaded).toEqual([])
})

test('a visit that loses its answer still sent a request and never submitted a form', async () => {
  await using app = await site('<p>Start</p>', (_, response) => response.destroy())
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { late } = await tabFor(client)
  late.hold()
  const lost = await act(client, { as, do: 'open', path: '/unavailable' })
  expect(late.pass()).toBe(false)
  const { timing, first } = await late.arrive()
  expect(timing).toBeUndefined()
  expect(first).toEqual(lost)
  expect(lost).toMatchObject({ requested: true, live: false, result: { outcome: 'unknown' } })
  expect(lost.result).not.toHaveProperty('form')
  expect((await client.open('/')).lines).toEqual(['Start'])
})

test('a poll abandoned by the previous document cannot hide the next page’s status', async () => {
  const polling = Promise.withResolvers<void>()
  await using app = await site(`
    <p>Orders</p>
    <script>addEventListener('beforeunload', () => fetch('/poll').catch(() => {}))</script>
  `, async (path, response) => {
    if (path === '/poll') {
      polling.resolve()
      return
    }
    if (path === '/closed') {
      await polling.promise
      response.writeHead(503).end('Closed')
    } else response.end()
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { result } = await done(client, { as, do: 'open', path: '/closed' })
  expect(result.after).toMatchObject({
    path: '/closed', status: 503, notLoaded: [{ kind: 'response', path: '/closed', status: 503, document: true }],
  })
})

test('a web worker fetches for the page, both in an ordinary visit and while replies are held', async () => {
  const source = `onmessage = async ({ data }) => {
    try {
      postMessage(await (await fetch(data, { method: data === '/lost' ? 'POST' : 'GET' })).text())
    } catch { postMessage('Offline') }
  }`
  await using app = await site(`
    <button>Fern</button><button>Oak</button><button>lost</button><p>Nothing yet</p>
    <script>
      const worker = new Worker('/worker.js')
      worker.onmessage = event => { document.querySelector('p').textContent = event.data }
      document.onclick = event => worker.postMessage('/' + event.target.textContent)
      worker.postMessage('/Birch')
    </script>`, async (path, response) => {
    if (path === '/worker.js') return response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(source)
    await setTimeout(300)
    if (path === '/lost') response.destroy()
    else response.end(path.slice(1))
  })
  await using client = await person(browser, app.settings)
  expect((await client.open('/')).lines).toContain('Birch')
  const ordinary = await done(client, button('Fern'))
  expect(ordinary.view?.lines).toContain('Fern')
  const { late } = await tabFor(client)
  late.hold()
  await done(client, button('Oak'))
  expect(late.pass()).toBe(true)
  const second = await done(client, button('Fern'))
  expect(second.view?.lines).toContain('Fern')
  const { timing, first } = await late.arrive()
  expect(timing).toBe('late')
  expect(first?.view?.lines).toContain('Oak')
  const lost = await act(client, button('lost'))
  expect(lost).toMatchObject({ requested: true, result: { outcome: 'unknown', because: expect.stringContaining('complete reply') } })
})

test('a reply that first redirects to its own address is waited for and can be held', async () => {
  await using app = await site(`<button onclick="load()">Load</button><p></p>
    <script>
      let day = 0
      async function load() {
        document.querySelector('p').textContent = await (await fetch('/news/' + ++day)).text()
      }
    </script>`, async (path, response, request) => {
    if (!request.headers.cookie) {
      response.writeHead(302, { Location: path, 'Set-Cookie': 'seen=yes' }).end()
      return
    }
    await setTimeout(1500)
    response.writeHead(200, { 'Set-Cookie': 'seen=; Max-Age=0' }).end('Opening hours')
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  expect((await done(client, button('Load'))).view?.lines).toContain('Opening hours')
  const { late } = await tabFor(client)
  late.hold()
  await done(client, button('Load'))
  expect(late.pass()).toBe(true)
  expect((await late.arrive()).timing).toBe('late')
})

test('a slow poll neither passes for a search nor keeps the page from settling', async () => {
  const sent: string[] = []
  await using app = await site(`
    <label>Find<input></label><p></p>
    <script>
      let timer
      document.oninput = ({ target }) => {
        clearTimeout(timer)
        timer = setTimeout(async () => {
          const answer = await fetch('/find/' + target.value)
          document.querySelector('p').append(await answer.text())
        }, 400)
        if (target.value === 'wind') setInterval(() => fetch('/pulse'), 150)
      }
    </script>`, async (path, response) => {
    if (path === '/pulse') await setTimeout(400)
    else sent.push(path)
    response.end(path.slice(6))
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { late, page } = await tabFor(client)
  const field = { as, do: 'type', role: 'textbox', name: 'Find' } as const
  late.hold()
  await done(client, { ...field, text: 'wind' })
  expect(sent).toEqual(['/find/wind'])
  late.pass()
  await done(client, { ...field, text: 'rain' })
  expect(await page.locator('p').textContent()).toBe('rain')
  expect((await late.arrive()).timing).toBe('late')
  expect(await page.locator('p').textContent()).toBe('rainwind')
})

test('a poll that overlaps itself does not keep a step waiting while replies are held', async () => {
  let polls = 0
  await using app = await site(`
    <button>Fern</button><p></p>
    <script>
      const check = () => fetch('/pulse')
      document.onclick = async () => {
        check()
        setInterval(check, 100)
        const reply = await fetch('/Fern')
        document.querySelector('p').textContent = await reply.text()
      }
    </script>`, async (path, response) => {
    // Several polls wait for the first answer. After three answers the rest stay open.
    if (path === '/pulse' && ++polls > 3) return
    if (path === '/pulse' && polls === 1) await setTimeout(500)
    response.end(path.slice(1))
  })
  await using client = await person(browser, { ...app.settings, signal: AbortSignal.timeout(15_000) })
  await client.open('/')
  const { late, page } = await tabFor(client)
  late.hold()
  await done(client, button('Fern'))
  expect(polls).toBe(4)
  expect(late.pass()).toBe(true)
  expect((await late.arrive()).timing).toBe('late')
  expect(await page.locator('p').textContent()).toBe('Fern')
})

test('a request given up at once is not mistaken for the next one at the same address', async () => {
  const names = ['Ash', 'Elm', 'Fir', 'Yew', 'Lime']
  await using app = await site(`
    ${names.map(name => `<button>${name}</button>`).join(' ')} <p></p>
    <script>
      function load(name) {
        const control = new AbortController()
        fetch('/plants', { signal: control.signal, headers: { 'X-Name': name } }).then(async reply => {
          document.querySelector('p').textContent = await reply.text()
        }, () => {})
        return control
      }
      document.onclick = event => {
        const name = event.target.textContent
        load(name).abort()
        load(name)
        const end = performance.now() + 100
        while (performance.now() < end);
      }
    </script>`, async (_, response, request) => {
    await setTimeout(10)
    response.end('About ' + request.headers['x-name'])
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { late, page } = await tabFor(client)
  // Chromium may or may not hear of the first request before it is gone.
  for (const name of names) {
    late.hold()
    await done(client, button(name))
    expect(late.pass()).toBe(true)
    await done(client, button('Ash'))
    expect(await page.locator('p').textContent()).toBe('About Ash')
    expect((await late.arrive()).timing).toBe('late')
    expect(await page.locator('p').textContent()).toBe('About ' + name)
  }
})

test('an error caused by a later action stays with that action', async () => {
  await using app = await site(`
    <button>Fern</button><button>Oak</button><p></p>
    <script>
      document.onclick = async event => {
        const name = event.target.textContent
        const reply = await fetch('/' + name)
        document.querySelector('p').textContent = await reply.text()
        if (!reply.ok) throw new TypeError(name)
      }
    </script>`, (path, response) => response.writeHead(path === '/Oak' ? 503 : 200).end(path.slice(1)))
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { late } = await tabFor(client)
  late.hold()
  await done(client, button('Fern'))
  late.pass()
  const second = await done(client, button('Oak'))
  expect(second.result.after).toMatchObject({
    notLoaded: [{ kind: 'response', path: '/Oak', status: 503 }], scriptErrors: ['TypeError'],
  })
  const { first } = await late.arrive()
  expect(first?.view?.lines).toContain('Fern')
  expect(first?.result).toMatchObject({ outcome: 'done', after: { notLoaded: [], scriptErrors: [] } })
})

test('a document cannot count as delivery of a cancelled fetch at the same address', async () => {
  await using app = await site('', (path, response, request) => {
    if (request.headers.accept?.includes('text/html')) {
      response.writeHead(200, { 'Content-Type': 'text/html' }).end(`
        <button onclick="controller.abort(); fetch('/today')">Today</button>
        <script>
          const controller = new AbortController()
          fetch(location.href, { signal: controller.signal }).catch(() => {})
        </script>`)
    } else response.end(path)
  })
  await using client = await person(browser, app.settings)
  const { late } = await tabFor(client, 'main', true)
  late.hold()
  await done(client, { as, do: 'open', path: '/calendar' })
  expect(late.pass()).toBe(true)
  await done(client, button('Today'))
  expect((await late.arrive()).timing).toBe('cancelled')
})

test('a slow retry is still part of the action, before and after delivery', async () => {
  const asked = new Set<string>()
  await using app = await site(`
    <button>Fern</button><button>Oak</button><p></p>
    <script>
      document.onclick = async event => {
        const path = '/' + event.target.textContent
        let reply = await fetch(path)
        if (reply.status === 401) {
          await fetch('/refresh', { method: 'POST' })
          reply = await fetch(path)
        }
        document.querySelector('p').append(await reply.text())
      }
    </script>`, async (path, response) => {
    if (path === '/refresh') return response.end()
    if (!asked.has(path)) {
      asked.add(path)
      response.writeHead(401).end()
      return
    }
    await setTimeout(1500)
    response.writeHead(path === '/Fern' ? 503 : 200).end(path.slice(1))
  })
  await using client = await person(browser, app.settings)
  await client.open('/')
  const { late } = await tabFor(client)
  late.hold()
  await done(client, button('Fern'))
  late.pass()
  const second = await done(client, button('Oak'))
  const { first, timing } = await late.arrive()
  expect(timing).toBe('late')
  expect.soft(second.view?.lines).toContain('Oak')
  expect.soft(first?.view?.lines).toContain('OakFern')
  expect(first?.result.after?.notLoaded).toContainEqual({ kind: 'response', path: '/Fern', status: 503 })
})
