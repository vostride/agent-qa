// Pages for the tests on the refs a caller holds: which elements get one, and what a held ref
// reaches.

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const html =(head: string, body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>body{margin:8px}</style>${head}</head><body>${body}</body></html>`

export interface ClicksPage {
  __clicks: string[]
}

// Controls Playwright gives no native ref, beside ones it does: a control that takes no pointer
// input, one disabled the way component libraries do it, one of zero size, and a container that
// takes no pointer input with one child that takes it back.
export const NODES_WITHOUT_A_NATIVE_REF_PAGE = html(
  `<script>window.__clicks = []</script>`,
  `<button type="button" onclick="window.__clicks.push('Plain')">Plain</button>
  <button type="button" style="pointer-events:none">No pointer events</button>
  <button type="button" disabled style="pointer-events:none">Disabled the library way</button>
  <button type="button" disabled>Disabled natively</button>
  <button type="button" style="width:0;height:0;padding:0;border:0;overflow:hidden">Zero size</button>
  <div role="region" aria-label="Toasts" style="pointer-events:none">
    <ul>
      <li style="pointer-events:auto">Saved <button type="button">Undo</button></li>
      <li>Quiet <button type="button">Dismiss</button></li>
    </ul>
  </div>`,
)

export interface FileInputsPage {
  filesOf: (id: string) => string[]
}

// Three hidden file inputs: one shown as one transparent pixel, one of zero size inside the label
// that wraps it, and one with `display: none` behind a button that opens its picker.
export const HIDDEN_FILE_INPUTS_PAGE = html(
  `<script>
    window.filesOf = (id) => Array.from(document.getElementById(id).files).map((file) => file.name)
  </script>`,
  `<input id="one-pixel" type="file" aria-label="Attachment" style="opacity:0;position:absolute;width:1px;height:1px">
  <label>Wrapped <input id="zero-size" type="file" style="width:0;height:0;opacity:0"></label>
  <input id="hidden" type="file" aria-label="Hidden file" style="display:none">
  <button type="button" onclick="document.getElementById('hidden').click()">Upload</button>`,
)

// A page of its own document: "First <letter>" and "Pay", whose clicks write the letter and what
// was clicked into the title.
export function letterPage(letter: 'a' | 'b'): string {
  const name = letter.toUpperCase()
  return html(
    `<title>${letter}</title>`,
    `<button type="button" onclick="document.title = '${letter}-first'">First ${name}</button>
  <button type="button" onclick="document.title = '${letter}-pay'">Pay</button>`,
  )
}

export interface OpenerPage {
  // Sends the popup "Open blank" opened to `/b`.
  sendBlankToB: () => void
}

// An opener whose "Pay" writes into its own title, beside three ways to open another page: a
// popup straight to `/b`, a popup on about:blank into which the opener writes a document with its
// own "Pay", and a link to `/b` with `target=_blank`.
const OPENER_PAGE = html(
  `<title>opener</title><script>
    window.openBlank = () => {
      window.blank = window.open('about:blank')
      window.blank.document.write(
        '<title>blank</title><button type="button" onclick="document.title = \\'blank-pay\\'">Pay</button>')
      window.blank.document.close()
    }
    window.sendBlankToB = () => { window.blank.location = '/b' }
  </script>`,
  `<button type="button" onclick="document.title = 'opener-pay'">Pay</button>
  <button type="button" onclick="window.open('/b')">Open b</button>
  <button type="button" onclick="window.openBlank()">Open blank</button>
  <a href="/b" target="_blank">New tab</a>`,
)

export interface RowsPage extends ClicksPage {
  // The first row moves to the end, so the second row comes first and the third takes its place.
  reorderRows: () => void
  // The rows are written again with the same markup: new nodes with the same content.
  rerenderRows: () => void
  // Adds one to the counter that "Refresh (n)" shows as its name and "Sync now" shows as its text.
  advance: () => void
}

// Three rows, each with its own text and a "Delete" button that records its row; a button whose
// name holds a counter, and one with a fixed label over text that holds the same counter. Nothing
// changes until the test calls one of the page's functions.
export const ROWS_PAGE = html(
  `<script>
    window.__clicks = []
    let count = 0
    window.reorderRows = () => {
      const rows = document.getElementById('rows')
      rows.append(rows.firstElementChild)
    }
    window.rerenderRows = () => {
      const rows = document.getElementById('rows')
      rows.innerHTML = rows.innerHTML
    }
    window.advance = () => {
      count += 1
      document.getElementById('refresh').textContent = 'Refresh (' + count + ')'
      document.getElementById('sync').textContent = 'updated ' + count + ' s ago'
    }
  </script>`,
  `<ul id="rows">
    <li>Invoice 1 <button type="button" onclick="window.__clicks.push('Invoice 1')">Delete</button></li>
    <li>Invoice 2 <button type="button" onclick="window.__clicks.push('Invoice 2')">Delete</button></li>
    <li>Invoice 3 <button type="button" onclick="window.__clicks.push('Invoice 3')">Delete</button></li>
  </ul>
  <button type="button" id="refresh" onclick="window.__clicks.push('Refresh')">Refresh (0)</button>
  <button type="button" id="sync" aria-label="Sync now" onclick="window.__clicks.push('Sync')">updated 0 s ago</button>`,
)

export interface HostPage {
  loadInner: (path: string) => void
  removeInner: () => void
  // Puts a new iframe element in the old one's place, on the same inner document.
  replaceInner: () => void
}

// A page whose script fixes its own `performance.timeOrigin`, as a careless shim could, with one
// "Pay" button whose click writes the letter into the title.
export function shadowingPage(letter: 'a' | 'b'): string {
  return html(
    `<title>shadow-${letter}</title><script>
    Object.defineProperty(performance, 'timeOrigin', { value: 1000, configurable: true })
  </script>`,
    `<button type="button" onclick="document.title = 'shadow-${letter}-pay'">Pay</button>`,
  )
}

// A page whose script puts a plain object in place of the browser's `performance`, as a fake clock
// does, with one element marked as agent-qa's own and a "Pay" button whose click writes the letter
// into the title.
const clockPage = (letter: 'a' | 'b'): string =>
  html(
    `<title>${letter}</title><script>window.performance = { now: () => 0 }</script>`,
    `<div id="overlay" data-agent-qa-internal>Overlay</div>
  <button type="button" onclick="document.title = '${letter}-pay'">Pay</button>`,
  )

// The clock page whose script then makes its document take no new property, so agent-qa cannot
// keep a token on it.
const SEALED_CLOCK_PAGE = html(
  `<title>a</title><script>
    window.performance = { now: () => 0 }
    Object.preventExtensions(document)
  </script>`,
  `<div id="overlay" data-agent-qa-internal>Overlay</div>
  <button type="button" onclick="document.title = 'a-pay'">Pay</button>`,
)

// The same page, whose script declares a top-level `Performance` of its own, as a metrics module
// can.
const metricsPage = (letter: 'a' | 'b'): string =>
  html(
    `<title>${letter}</title><script>var Performance = { mark: () => undefined }</script>`,
    `<div id="overlay" data-agent-qa-internal>Overlay</div>
  <button type="button" onclick="document.title = '${letter}-pay'">Pay</button>`,
  )

// An inner document that replaces its `performance`, with a field that holds a value, a natively
// disabled button and a "Pay" that posts its letter to the host.
const clockInnerPage = (letter: 'a' | 'b'): string =>
  html(
    `<title>clock-inner-${letter}</title><script>window.performance = { now: () => 0 }</script>`,
    `<input type="text" aria-label="Note" value="kept">
  <button type="button" disabled>Archive</button>
  <button type="button" onclick="parent.postMessage('${letter}', '*')">Pay</button>`,
  )

// A host with one iframe on `innerSrc`; `loadInner` points the iframe at another document. A
// message from the iframe is written into the host's title.
const hostPage = (innerSrc: string): string =>
  html(
    `<title>host</title><script>
    addEventListener('message', (event) => { document.title = String(event.data) })
    window.loadInner = (path) => { document.getElementById('inner').src = path }
    window.removeInner = () => { document.getElementById('inner').remove() }
    window.replaceInner = () => {
      const old = document.getElementById('inner')
      const next = document.createElement('iframe')
      next.id = 'inner'
      next.title = 'Inner'
      next.src = old.src
      old.replaceWith(next)
    }
  </script>`,
    `<button type="button" onclick="document.title = 'top'">Top</button>
  <iframe id="inner" title="Inner" src="${innerSrc}"></iframe>`,
  )

export interface NestedFramePage {
  loadChild: (path: string) => void
}

// The top of three nested frames, `/nest-1` holding `/nest-2` holding `/nest-3`. Each level has
// one button that posts its level to the top page, which writes it into its title, and each level
// with a child exposes `loadChild`, which points its iframe at another document.
const NESTED_TOP_PAGE = html(
  `<title>nest</title><script>
    addEventListener('message', (event) => { document.title = String(event.data) })
  </script>`,
  `<iframe title="Level 1 frame" src="/nest-1"></iframe>`,
)

const nestedLevel = (level: 1 | 2 | 3): string =>
  html(
    `<script>
    window.loadChild = (path) => { document.querySelector('iframe').src = path }
  </script>`,
    `<button type="button" onclick="top.postMessage('level-${String(level)}', '*')">Level ${String(level)}</button>
  ${level < 3 ? `<iframe title="Level ${String(level + 1)} frame" src="/nest-${String(level + 1)}"></iframe>` : ''}`,
  )

// A host with one iframe whose document holds one text field. Chromium gave an iframe node a native
// ref in every case tried where the snapshot listed anything inside it, one that takes no pointer
// input included.
const NOTE_HOST_PAGE = html(
  `<title>note-host</title>`,
  `<iframe id="note-frame" title="Note frame" src="/note"></iframe>`,
)

const NOTE_PAGE = html('<title>note</title>', '<input type="text" aria-label="Note">')

// Both inner documents have the same two buttons; "Pay" posts its document's letter to the host.
const innerPage = (letter: 'a' | 'b'): string =>
  html(
    `<title>inner-${letter}</title>`,
    `<button type="button" onclick="parent.postMessage('${letter}-first', '*')">First</button>
  <button type="button" onclick="parent.postMessage('${letter}', '*')">Pay</button>`,
  )

export interface ListPage {
  renameRows: () => void
  removeList: () => void
  // The container's scroll offset, or -1 when it is gone.
  listOffset: () => number
  pageOffset: () => number
}

const rowsOf = (label: string): string =>
  Array.from({ length: 40 }, (_, i) => `<li>${label} ${String(i + 1)}</li>`).join('')

// A scroll container of forty rows inside a table row, so the row text of the container holds
// its rows, above a spacer that makes the document scroll too. `renameRows` re-renders the rows
// with other text and `removeList` takes the container out of the page.
const LIST_PAGE = html(
  `<title>list</title><script>
    window.renameRows = () => {
      document.getElementById('rows').innerHTML =
        Array.from({ length: 40 }, (_, i) => '<li>Renamed ' + (i + 1) + '</li>').join('')
    }
    window.removeList = () => { document.getElementById('results').remove() }
    window.listOffset = () => document.getElementById('results')?.scrollTop ?? -1
    window.pageOffset = () => document.scrollingElement.scrollTop
  </script>`,
  `<table><tr><td>
    <div id="results" role="region" aria-label="Results" style="height:150px;overflow:auto">
      <ul id="rows">${rowsOf('Row')}</ul>
    </div>
  </td></tr></table>
  <div style="height:3000px">Below</div>`,
)

const REF_PAGES: Record<string, string> = {
  '/a': letterPage('a'),
  '/b': letterPage('b'),
  '/opener': OPENER_PAGE,
  '/host': hostPage('/inner-a'),
  '/inner-a': innerPage('a'),
  '/inner-b': innerPage('b'),
  '/list': LIST_PAGE,
  '/shadow-a': shadowingPage('a'),
  '/shadow-b': shadowingPage('b'),
  '/nest': NESTED_TOP_PAGE,
  '/nest-1': nestedLevel(1),
  '/nest-2': nestedLevel(2),
  '/nest-3': nestedLevel(3),
  '/note-host': NOTE_HOST_PAGE,
  '/note': NOTE_PAGE,
  '/clock-a': clockPage('a'),
  '/clock-b': clockPage('b'),
  '/sealed-clock': SEALED_CLOCK_PAGE,
  '/metrics-a': metricsPage('a'),
  '/metrics-b': metricsPage('b'),
  '/clock-host': hostPage('/clock-inner-a'),
  '/clock-inner-a': clockInnerPage('a'),
  '/clock-inner-b': clockInnerPage('b'),
}

export interface RefPages {
  // The page on `localhost`.
  url(path: string): string
  // The page on `127.0.0.1`, a cross-site origin to `url`'s.
  otherOrigin(path: string): string
  close(): Promise<void>
}

export async function startRefPages(): Promise<RefPages> {
  let port = 0
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    // `/host-cross-origin` is the host with its iframe's first document on the other origin.
    const body = path === '/host-cross-origin'
      ? hostPage(`http://127.0.0.1:${String(port)}/inner-a`)
      : REF_PAGES[path]
    res.writeHead(body === undefined ? 404 : 200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(body ?? 'not found')
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  port = (server.address() as AddressInfo).port

  return {
    url: (path: string) => `http://localhost:${String(port)}${path}`,
    otherOrigin: (path: string) => `http://127.0.0.1:${String(port)}${path}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => { resolve() })
    }),
  }
}
