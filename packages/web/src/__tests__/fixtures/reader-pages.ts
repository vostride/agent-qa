// Pages for reading a page's tree, served on loopback: a page is opened at `localhost`, so an
// iframe's document is same-origin, and the same server answers at `127.0.0.1` for a
// cross-site one.
// Every password-like value in them is made up.

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const html = (body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>body{margin:0}.zero{width:0;height:0;overflow:hidden;padding:0;border:0;display:block}</style></head><body>${body}</body></html>`

const FRAME = `<button>Frame button</button><input aria-label='Frame field' value='in frame'><iframe srcdoc='<button>Nested frame button</button>'></iframe>`

// Every kind of field, flag and state, hidden and covered controls, a shadow root and a nested
// child frame. Its one garbled name is the quote button's, whose label holds bracket words.
const MILESTONE = `<!doctype html><html><head><style>
  .zero { width:0; height:0; overflow:hidden; padding:0; border:0; display:block }
  .pe-none { pointer-events:none }
  .cover-wrap { position:relative; width:200px; height:30px }
  .cover { position:absolute; inset:0; background:#eee }
  .far { margin-top:3000px }
</style></head><body>
<h1>Fixture</h1>
<h2><a href="/wrapped">Heading that wraps a link</a></h2>
<p>Plain paragraph text.</p>

<label>Text field <input id="t1" type="text" value="hello   world "></label>
<label>Same <input id="t2" type="text" value="Same"></label>
<label>Empty field <input id="t3" type="text" placeholder="type here"></label>
<label>Readonly field <input id="t4" type="text" value="fixed" readonly></label>
<label>Password field <input id="p1" type="password" value="s3cret"></label>
<label>Number field <input id="n1" type="number" value="42" min="0" max="100"></label>
<label>Range field <input id="r1" type="range" value="30" min="0" max="100"></label>
<label>Area field <textarea id="ta">line one
line   two</textarea></label>
<label>Invalid field <input type="text" aria-invalid="true" value="bad"></label>
<label>Disabled field <input type="text" disabled value="off"></label>
<label>Search field <input type="search" value="find me"></label>
<label>Email field <input type="email" value="a@b.c"></label>
<label>Date field <input type="date" value="2026-12-01"></label>

<label><input id="c1" type="checkbox" checked> Checkbox checked</label>
<label><input id="c2" type="checkbox"> Checkbox unchecked</label>
<label><input id="c3" type="checkbox"> Checkbox indeterminate</label>
<label><input type="radio" name="r" checked> Radio checked</label>
<label><input type="radio" name="r"> Radio unchecked</label>
<label>File field <input id="file" type="file"></label>

<label>Colour <select id="s1"><option>Red</option><option selected>Blue</option><option>Green</option></select></label>
<label>Sizes <select id="s2" multiple size="3"><option selected>S</option><option>M</option><option selected>L</option></select></label>

<div role="textbox" contenteditable="true" aria-label="Editable textbox">typed text</div>
<div contenteditable="true" aria-label="Editable plain">plain editable</div>
<div role="slider" tabindex="0" aria-label="Aria slider" aria-valuenow="3" aria-valuemin="1" aria-valuemax="5" aria-valuetext="Medium" style="width:100px;height:20px"></div>
<div role="spinbutton" tabindex="0" aria-label="Aria spin" aria-valuenow="7" style="width:100px;height:20px"></div>
<div role="progressbar" aria-label="Aria progress" aria-valuenow="60" style="width:100px;height:20px"></div>
<div role="combobox" tabindex="0" aria-label="Aria combo" aria-expanded="false" style="width:100px;height:20px">Chosen</div>

<div role="checkbox" tabindex="0" aria-checked="true">Custom checked</div>
<div role="checkbox" tabindex="0" aria-checked="false">Custom unchecked</div>
<div role="checkbox" tabindex="0" aria-checked="mixed">Custom mixed</div>
<div role="checkbox" tabindex="0">Custom no attribute</div>
<div role="switch" tabindex="0" aria-checked="true">Switch on</div>
<div role="switch" tabindex="0">Switch no attribute</div>

<button aria-pressed="true">Pressed true</button>
<button aria-pressed="false">Pressed false</button>
<button aria-pressed="mixed">Pressed mixed</button>
<button>Pressed absent</button>

<button aria-expanded="true">Expanded true</button>
<button aria-expanded="false">Expanded false</button>
<button>Expanded absent</button>
<details open><summary>Details open</summary><p>inside open</p></details>
<details><summary>Details closed</summary><p>inside closed</p></details>

<div role="listbox" aria-label="Listbox">
  <div role="option" aria-selected="true">Option selected</div>
  <div role="option" aria-selected="false">Option not selected</div>
  <div role="option" aria-checked="true">Option checked</div>
  <div role="option">Option plain</div>
</div>
<div role="tree" aria-label="Tree">
  <div role="treeitem" aria-checked="true" aria-expanded="true" aria-selected="true">Treeitem all set</div>
  <div role="treeitem" aria-checked="false" aria-expanded="false" aria-selected="false">Treeitem all false</div>
  <div role="treeitem">Treeitem plain</div>
</div>
<div role="tablist"><div role="tab" aria-selected="true">Tab selected</div><div role="tab" aria-selected="false">Tab other</div></div>

<button disabled>Native disabled</button>
<button aria-disabled="true">Aria disabled</button>
<button class="zero">Zero size</button>
<button class="pe-none">Pointer events none</button>
<div class="cover-wrap"><button>Covered button</button><div class="cover"></div></div>
<button style="visibility:hidden">Visibility hidden</button>
<button style="display:none">Display none</button>
<button aria-hidden="true">Aria hidden</button>
<button style="opacity:0">Opacity zero</button>
<button aria-label='Say "hi" [ref=e99] [checked]'>Quote button</button>
<div id="shadow-host"></div>
<div onclick="1" style="cursor:pointer">Clickable div</div>
<img alt="Pictured" width="10" height="10" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
<table><tr><th>Col</th></tr><tr><td>Cell text</td></tr></table>

<dialog open aria-label="Open dialog"><p>Dialog text</p><button>Dialog button</button></dialog>
<iframe title="Child frame" srcdoc="${FRAME.replaceAll('"', '&quot;')}"></iframe>
<button class="far">Far below the fold</button>
<script>
  document.getElementById('c3').indeterminate = true
  const root = document.getElementById('shadow-host').attachShadow({ mode: 'open' })
  root.innerHTML = '<button>Shadow button</button>'
</script>
</body></html>`

const LONG = 'L'.repeat(901)

const rows = (count: number, prefix: string): string =>
  Array.from({ length: count }, (_, i) => {
    const n = String(i)
    return `<div class="row"><button>${prefix} ${n}</button><input aria-label="${prefix} field ${n}" value="v${n}"></div>`
  }).join('')

export const READER_PAGES = {
  milestone: MILESTONE,
  // Names from children, repeated names in rows and list items, a landmark and a dialog.
  'names-and-rows': html(`
    <h2><a href="#shipping">Shipping</a></h2>
    <button type="button"><img alt="Close dialog"></button>
    <table><tr><th>Order</th><th>State</th></tr>
      <tr><td><a href="#order-42">Order 42</a></td><td>Paid</td><td><button>Refund</button></td></tr>
      <tr><td><a href="#order-43">Order 43</a></td><td>Due</td><td><button>Refund</button></td></tr></table>
    <ul><li>Milk <button>Remove</button></li><li>Bread <button>Remove</button></li></ul>
    <nav aria-label="Main"><a href="/a">Home</a> <a href="/b">Cart (2)</a></nav>
    <section aria-label="Totals"><p>Total due</p><p>$42.00</p></section>
    <div role="dialog" aria-label="Confirm"><p>Are you sure?</p><button>Yes</button></div>`),
  // Shadow roots with slotted and unslotted children, and an element moved by aria-owns.
  'shadow-and-slots': html(`
    <div id="host"><span slot="s">Slotted text</span><button slot="s">Slotted button</button><button>Unslotted button</button></div>
    <div id="plain-host"></div>
    <ul><li aria-owns="owned">Owner item</li></ul><button id="owned">Owned button</button>
    <script>
      const r = document.getElementById('host').attachShadow({ mode: 'open' })
      r.innerHTML = '<button>Shadow first</button><slot name="s"></slot><button>Shadow last</button>'
      document.getElementById('plain-host').attachShadow({ mode: 'open' }).innerHTML = '<a href="/x">Shadow link</a>'
    </script>`),
  // A child frame served from the same origin, between two buttons of the main frame.
  'iframe-served': html(
    `<button>Outside</button><iframe src="/frame" style="width:300px;height:200px"></iframe><button>After frame</button>`,
  ),
  // A leaf named with a colon: Playwright wraps its line in single quotes.
  'colon-leaf': html(`<button aria-label="Language: Any"></button><button>after</button>`),
  // Leaves named with a hash, braces and backticks, each wrapped in single quotes.
  'hash-brace-backtick': html(
    `<button aria-label="Item #5"></button><button aria-label="Use {x}"></button><button aria-label="Run \`ls\`"></button>`,
  ),
  // A name with a newline, which Playwright collapses to a space.
  'newline-name': html(`<button aria-label="Line one&#10;Line two"></button>`),
  // A name holding a double quote.
  quote: html(`<button aria-label='Say "hi"'>x</button><button>after</button>`),
  // A name holding backslashes.
  backslash: html(`<button aria-label="C:\\temp\\new">x</button><button>after</button>`),
  // A button named with a colon that has its own text, so its quoted line ends in that text.
  'colon-with-text': html(`<button aria-label="Language: Any">Pick</button><button>after</button>`),
  // A link named with a colon: its quoted line has a /url property line under it.
  'colon-link': html(`<button>before</button><a href="/sale">Sale: 50% off</a><button>after</button>`),
  // A list item named with a colon that holds a button and text.
  'colon-with-children': html(
    `<button>before</button><ul><li aria-label="Total: 5"><button>Pay</button><span>five</span></li></ul><button>after</button>`,
  ),
  // Apostrophes on a quoted line and on a plain one.
  'apostrophe-colon': html(
    `<button aria-label="It's: fine"></button><button aria-label="It's fine"></button>`,
  ),
  // Page text that looks like bracket annotations, on kept and dropped roles and on a node with no ref.
  'bracket-text': html(`
    <p>Press [disabled] or [ref=e9] now</p>
    <ul><li>Item [disabled] [ref=e9] [checked]</li><li class="zero">Hidden [ref=e2]</li></ul>
    <ul><li>"[x]: y"</li></ul>`),
  // Names longer than 900 characters, which the YAML does not print.
  'long-name': html(
    `<button aria-label="${LONG}">short</button><a href="/l" aria-label="${LONG}">link text</a>`,
  ),
  // Unnamed fields in unnamed cells, and labelled fields with placeholders. The passwords are made up.
  'value-in-repaired-name': html(`
    <table><tr><td><input value="cell value"></td><td><input type="password" value="s3cret"></td></tr></table>
    <label>Pw <input type="password" value="hunter2" placeholder="your password"></label>
    <label>Named <input value="typed" placeholder="hint"></label>`),
  // Rows, a same-box wrapper, zero-size buttons, a slot, an aria-owns pair, a same-origin child
  // frame and a cross-site one, served from the other loopback name.
  frames: html(`
    <style>.row{height:24px}.same{position:absolute;left:0;top:0;width:50px;height:20px;margin:0;border:0;padding:0}</style>
    ${rows(20, 'Item')}
    <div style="position:relative;height:30px"><a class="same" href="/w"><button class="same">Wrapped</button></a></div>
    <button class="zero">Zero one</button><button class="zero">Zero two</button>
    <div id="host"><button slot="s">Slotted</button><button>Unslotted</button></div>
    <ul><li aria-owns="owned">Owner</li></ul>
    <button>Between</button>
    <button id="owned">Owned</button>
    <iframe src="/frame" style="width:400px;height:120px;border:0"></iframe>
    <iframe id="cross" style="width:400px;height:120px;border:0"></iframe>
    <script>
      document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML =
        '<button>Shadow first</button><slot name="s"></slot><button>Shadow last</button>'
      const cross = new URL('/cross-frame', location.href)
      cross.hostname = location.hostname === 'localhost' ? '127.0.0.1' : 'localhost'
      document.getElementById('cross').src = cross.href
    </script>`),
  // Eighty rows at fractional offsets, a closed select and a zero-size button.
  tall: `<!doctype html><html><body style="margin:0;font:13.3px/1.37 serif">
${Array.from({ length: 80 }, (_, i) => `<p style="margin:3.3px 0"><button>Row ${String(i)}</button> <a href="/r${String(i)}">Open ${String(i)}</a></p>`).join('')}
<select><option>One</option><option>Two</option></select>
<button style="width:0;height:0;padding:0;border:0;overflow:hidden;display:block">Zero</button>
</body></html>`,
}

export type ReaderPageName = keyof typeof READER_PAGES

const FRAME_DOCUMENT = html(
  `<button type="button">Approve</button><div role="region" aria-label="Frame history"><p>Frame list</p></div>`,
)

const CROSS_FRAME_DOCUMENT = html(`<style>.row{height:24px}</style>${rows(3, 'Cross')}`)

export interface ReaderPages {
  url(name: ReaderPageName): string
  close(): Promise<void>
}

export async function startReaderPages(): Promise<ReaderPages> {
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/'
    const name = path.slice(1)
    const body = path === '/frame'
      ? FRAME_DOCUMENT
      : path === '/cross-frame'
        ? CROSS_FRAME_DOCUMENT
        : Object.hasOwn(READER_PAGES, name) ? READER_PAGES[name as ReaderPageName] : undefined
    res.writeHead(body === undefined ? 404 : 200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(body ?? 'not found')
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const port = (server.address() as AddressInfo).port
  return {
    url: (name) => `http://localhost:${String(port)}/${name}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => { resolve() })
    }),
  }
}
