import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, test } from 'vitest'
import { introduced } from '../packages/answers/src/accessibility.ts'
import { scan } from '../packages/engine/src/accessibility.ts'
import { person, start } from '../packages/engine/src/context.ts'
import { Trace } from '../packages/protocol/src/facts.ts'

async function differences(before: string, after: string) {
  let content = ''
  await using server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end(`<!doctype html><html lang=en><title>Books</title><style>.dim, .note {color:#bbb}</style>
      <main><h1>Recent books</h1>${content}</main></html>`)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const bound = server.address()
  if (!bound || typeof bound === 'string') throw new Error('Missing test server')
  const address = 'http://127.0.0.1:' + bound.port
  const { signal } = new AbortController()
  await using browser = await start(signal)
  await using client = await person(browser, { address, proxy: address, signal })
  const step = { as: 'visitor', do: 'open', path: '/' } as const
  async function visit(build: 'before' | 'after') {
    content = build === 'before' ? before : after
    await client.open(step.path)
    const evidence = await scan(client, { ...step, signal, id: build })
    expect(evidence.scan.state).toBe('complete')
    return Trace.parse({ id: build, purpose: 'look', build, readings: [],
      steps: [{ number: 1, step, result: { outcome: 'done', scan: evidence.scan } }] })
  }
  const previous = await visit('before')
  const changed = await visit('after')
  const result = introduced({ attempts: [previous, changed], readings: [], recordings: [] })
  const current = changed.steps[0]!.result.scan!
  if (current.state !== 'complete') throw new Error(current.reason)
  expect(result.gaps).toEqual([])
  return result.introduced.map(item => current.violations[item.violation])
}

test('reusing a class and moving entries with numbered IDs report only the newly pale text', async () => {
  function books(earlier: boolean, titles: string[], extra: string) {
    return `<p class="dim">Out of print</p>${extra}<small style="color:#bbb">${earlier ? 3 : 4} copies</small><ul>` +
      titles.map((title, index) =>
        `<li><h2>${title}</h2><span id="stock-${index}" style="color:#bbb">One copy</span></li>`).join('') + `</ul>
      <header><a href="/" class="${earlier ? 'note' : ''}">Help</a></header>
      <footer><a href="/" class="${earlier ? '' : 'note'}">Help</a></footer>
      <article><h2>Deals</h2>
        <span id="print" style="color:${earlier ? '#bbb' : 'black'}">Sale</span>
        <span id="digital" style="color:${earlier ? 'black' : '#bbb'}">Sale</span>
      </article>`
  }
  const before = books(true, ['Cedar', 'Birch'], '<p>New editions</p>')
  const after = books(false, ['Birch', 'Willow'], '<p class="dim">New editions</p>')
  expect(await differences(before, after)).toMatchObject([
    { text: 'New editions' }, { text: 'One copy', record: 'Willow' },
    { text: 'Help' }, { text: 'Sale', target: ['#digital'] },
  ])
})

test('a row keeps its own controls as values change and badges move', async () => {
  const before = `<article><h2>Plum</h2><span id="stock" class="dim">3 copies</span>
    <span id="print" class="dim">Sale</span><span id="digital">Sale</span></article>`
  const after = `<article><h2>Plum</h2><span>New</span>
    <span id="digital" class="dim">Sale</span><span id="print">Sale</span><span id="stock" class="dim">4 copies</span></article>`
  expect(await differences(before, after)).toMatchObject([{ text: 'Sale', target: ['#digital'] }])
})

test('fixing one label or paragraph does not cover up a problem on its neighbor', async () => {
  const before = `<button class="reserve"></button><button class="cancel" aria-label="Cancel"></button>
    <p class="dim">Out of print</p><p>In stock</p>`
  const after = `<button class="reserve" aria-label="Reserve"></button><button class="cancel"></button>
    <p>Out of print</p><p class="dim">In stock</p>`
  expect(await differences(before, after)).toMatchObject([
    { rule: 'button-name', target: ['.cancel'] }, { rule: 'color-contrast', text: 'In stock' },
  ])
})

test('wrapping an existing notice does not make the same warning new', async () => {
  const notice = '<small class="dim">Opening times</small>'
  expect(await differences(`<div>${notice}</div>`, `<div><p>${notice}</p></div>`)).toEqual([])
})

test('numbered IDs follow the position when headings repeat or are absent', async () => {
  function list(titles: string[], pale: string[]) {
    return '<ul>' + titles.map((title, i) => {
      const heading = i < 2 ? '<h2>Available</h2>' : ''
      return `<li>${heading}<span id="book-${i}" style="color:${pale.includes(title) ? '#bbb' : 'black'}">${title}</span></li>`
    }).join('') + '</ul>'
  }
  const before = list(['Ash', 'Alder', 'Elm', 'Maple'], ['Ash', 'Elm'])
  const after = list(['Alder', 'Ash', 'Maple', 'Elm'], ['Alder', 'Elm'])
  expect(await differences(before, after)).toMatchObject([{ text: 'Alder' }])
})
