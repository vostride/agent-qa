import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { expect } from 'vitest'
import { talk, type Handler } from '../packages/protocol/src/talk.ts'
import { launch } from '../packages/runner/src/rooms/launch.ts'
import { connectPeople } from '../packages/runner/src/rooms/proxy.ts'

export function start(handlers: Handler[] = []) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../packages/worker/src/main.ts', import.meta.url))])
  const done = once(child, 'close')
  const errors = text(child.stderr)
  const peer = talk({ input: child.stdout, output: child.stdin, handlers })
  async function close() {
    await peer.close()
    expect(await done, await errors).toEqual([0, null])
  }
  return { ...peer, close, [Symbol.asyncDispose]: close }
}

const app = String.raw`
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import { setTimeout } from 'node:timers/promises'

const visits = []
let title = ''
function row(key, stage = 'Ready') {
  return '<tr><td>' + key + '</td><td>' + stage + '</td><td><a href="/print/' + key + '">Save</a></td></tr>'
}
createServer({ keepAliveTimeout: 0 }, async (request, response) => {
  const path = request.url
  const reader = request.headers.cookie?.slice(7) ?? 'Guest'
  visits.push(path)
  response.setHeader('Content-Type', 'text/html; charset=utf-8')
  if (path.startsWith('/enter/')) {
    response.setHeader('Set-Cookie', 'reader=' + path.slice(7) + '; Path=/; HttpOnly')
    return response.end('<h1>Welcome</h1>')
  }
  if (path === '/visits') return response.end(JSON.stringify(visits))
  if (path === '/books') {
    if (request.method === 'PATCH' && reader === 'Lou') title = JSON.parse(await text(request)).title
    return response.end('{"id":99999999999999999,"title":' + JSON.stringify(title) + ',"reader":"' + reader + '"}')
  }
  if (path === '/lost') return request.socket.destroy()
  if (path === '/print-list') {
    return response.end('<h1>1 print</h1><button onclick="add(2)">Order</button>' +
      '<button onclick="add(3)">Another</button><button onclick="add(4);add(5)">Two</button>' +
      '<button onclick="add(6)">Slow</button><button onclick="add(7)">Malformed</button>' +
      '<button onclick="rows.removeChild(rows.children[1])">Remove</button>' +
      '<table><thead><tr><th>Job</th><th>Stage</th><th>Copy</th></tr></thead><tbody id="rows">' + row(1) +
      '</tbody></table><script>' + row + '; function add(key) { ' +
      'rows.insertAdjacentHTML("beforeend", row(key, key === 2 ? "Printing" : "Ready"));' +
      'if (key === 2) { document.querySelector("h1").textContent="2 prints";' +
      'document.querySelector("table").insertAdjacentHTML("beforebegin", "<h2>Print ordered</h2>") }' +
      'if (key === 3) setTimeout(() => rows.children[1].children[1].textContent="Ready", 600)' +
      '}</script>')
  }
  if (path.startsWith('/print/')) {
    response.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="../receipt.csv"' })
    response.write('Job,Title\r\n')
    if (path === '/print/6') return
    await setTimeout(150)
    return response.end(path === '/print/7' ? '7,"' : path.slice(7) + ',"Rocks\nby the sea"\r\n')
  }
  if (path === '/reserve') return response.writeHead(409).end('All taken')
  if (path === '/desk') return response.end('<h1>' + reader + '</h1><p role="status"></p>' +
    '<form onsubmit="event.preventDefault();if(confirm(\'Continue?\'))fetch(\'/reserve\',{method:\'POST\'}).then(r=>r.text()).then(t=>document.querySelector(\'p\').textContent=t)">' +
    '<button>Reserve</button></form><form method="post" action="/waiting"><button>Join</button></form>')
  if (path === '/shelves' || path === '//shelves') return response.end('<p role="status">Not counted</p><a>Shelves</a>' +
    '<form method="post"><button>Save</button></form>' +
    '<button onclick="count()">Count</button><script>const base = location.origin + "/";' +
    'document.querySelector("a").href = base + "/shelves";document.querySelector("form").action = base + "/shelves";' +
    'const count = () => fetch(base + "/count").then(r => { document.querySelector("p").textContent = r.ok ? "3 shelves" : "Could not count" })</script>')
  if (path === '//count') return response.writeHead(404).end('Not found')
  if (path === '/waiting') return response.writeHead(409).end('<main></main><script>setTimeout(()=>' +
    'document.querySelector("main").innerHTML=\'<p role="status">The list is full</p>\',1500)</script>')
  if (path === '/cover') return response.end('<button>Return</button><aside style="position:fixed;inset:0">Closed</aside>')
  if (path === '/noise') return response.end('<h1>Desk</h1><script>throw TypeError("detail")</script>')
  if (path === '/blank') return response.end('<script>throw Error()</script>')
  if (path === '/broken') return response.writeHead(503).end('<h1>Later</h1>')
  if (path === '/redirect' || path === '/redirect-font') {
    const next = path === '/redirect' ? '/unfinished' : '/font'
    return response.end('<p role="status">Starting</p><script>setTimeout(() => location.href="' + next + '", 1500)</script>')
  }
  if (path === '/unfinished' || path === '/font') {
    // A late poll misses the status, but a slow screenshot still shows the same text.
    const status = '<p role="status">Loading</p>' +
      '<script>setTimeout(() => document.querySelector("p").removeAttribute("role"), 25000)</script>'
    if (path === '/unfinished') return response.write(status)
    return response.end('<style>@font-face{font-family:Book;src:url(/book.woff)}p{font-family:Book}</style>' + status)
  }
  if (path === '/book.woff') return
  if (path === '/summary') {
    await setTimeout(6000)
    return response.end('<p role="status">Loading</p><script>fetch("/total").then(r=>r.text()).then(t=>document.querySelector("p").textContent=t)</script>')
  }
  if (path === '/total') {
    await setTimeout(11000)
    return response.end('Ready')
  }
  if (path === '/busy') response.setHeader('Set-Cookie', 'reader=Busy; Path=/; HttpOnly')
  if (path === '/later') return response.end('<main></main><script>fetch("https://images.example/cover").catch(()=>{});setTimeout(()=>' +
    'document.querySelector("main").innerHTML=\'<h1>Orders</h1><p role="status">Ready</p>\',600)</script>')
  response.end('<h1>' + reader + '</h1><p role="status">Queued</p><script>document.querySelector("p").textContent="Running"</script>')
}).listen(8080, '127.0.0.1', () => console.log('Library open'))`

export async function library(source = app) {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'library-'))
  await writeFile(join(folder.path, 'library.mjs'), source)
  const { signal } = new AbortController()
  const server = await launch({
    folder: folder.path, run: folder.path, image: 'node:24', signal, build: 'after', attempt: { id: 'a1', purpose: 'first' },
    recipe: { image: 'node:24', start: ['node', 'library.mjs'], ready: 'Library open', environment: {}, people: {}, startData: {} },
  })
  if ('stop' in server) throw new Error(server.stop.lastLines.join('\n'))
  await using resources = new AsyncDisposableStack()
  resources.use(server)
  const { id, address } = server
  const { proxies, exchanges } = resources.use(await connectPeople({ id, address, people: ['Lou', 'Jae', 'visitor'], signal }))
  const people = {
    Lou: { proxy: proxies.Lou!, signIn: '/enter/Lou' },
    Jae: { proxy: proxies.Jae!, signIn: '/enter/Jae', javaScript: false },
    visitor: { proxy: proxies.visitor! },
  }
  const saved = resources.move()
  return { address, people, exchanges, close: () => saved.disposeAsync() }
}
