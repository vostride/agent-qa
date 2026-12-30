import { once } from 'node:events'
import { createServer } from 'node:http'
import { AxeBuilder } from '@axe-core/playwright'
import { Scan } from '@vostride/protocol/facts'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { scan } from './accessibility.ts'
import { act } from './actions.ts'
import { pageFor, person, start } from './context.ts'

const { signal } = new AbortController()
const visit = { as: 'Elle', step: 3, path: '/catalogue', signal }
let browser: Awaited<ReturnType<typeof start>>

beforeAll(async () => {
  browser = await start(signal)
})
afterAll(async () => {
  await browser?.close()
})

async function site(content: string) {
  const server = createServer((request, response) => {
    const path = new URL(request.url!, 'http://localhost').pathname
    response.writeHead(path === '/down' ? 503 : path === '/full' ? 409 : 200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html lang=en><title>Records</title><main><h1>Releases</h1>${content}</main></html>`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const bound = server.address()
  if (!bound || typeof bound === 'string') throw new Error('Missing test server')
  const address = 'http://127.0.0.1:' + bound.port
  return Object.assign(server, { settings: { address, proxy: address, signal } })
}

test('a scan on a named tab keeps every measured element and its entry, even after reordering', async () => {
  const items = Array.from({ length: 12 }, (_, i) => `<li><h2>Album ${i}</h2><span>Limited edition</span></li>`)
  await using app = await site(`<style>span { color: #bbb }</style><ul>${items.join('')}</ul>`)
  await using client = await person(browser, app.settings)
  const tab = 'shop'
  await client.open('/music?year=2012#recent', tab)
  const result = await scan(client, { ...visit, tab })
  const saved = Scan.parse(result.scan)
  expect(saved).toMatchObject({ as: visit.as, step: visit.step, path: '/music?year=2012#recent', state: 'complete' })
  expect(result.picture?.subarray(1, 4).toString()).toBe('PNG')
  if (saved.state !== 'complete') throw new Error(saved.reason)
  expect(saved.violations).toHaveLength(12)
  expect(saved.violations[10]).toMatchObject({
    rule: 'color-contrast', text: 'Limited edition', record: 'Album 10', actual: 1.91, required: 4.5,
    reason: expect.stringContaining('contrast'), target: [expect.stringContaining('11')],
  })
  const page = await pageFor(client, tab)
  await page.locator('ul').evaluate(list => {
    list.querySelector('span')!.style.color = 'black'
    list.prepend(list.lastElementChild!)
  })
  const next = await scan(client, { ...visit, tab })
  expect(next.scan).toMatchObject({ state: 'complete', violations: expect.any(Array) })
  if (next.scan.state !== 'complete') throw new Error(next.scan.reason)
  expect(next.scan.violations).toHaveLength(11)
  expect(next.scan.violations[0]?.record).toBe('Album 11')
  expect((await scan(client, { ...visit, tab })).scan).toEqual(next.scan)
})

test('a page without frames is checked where it is, and finds the same as together with a frame', async () => {
  await using app = await site('<p style="color:#bbb">Sold out</p><button></button>')
  await using client = await person(browser, app.settings)
  await client.open(visit.path)
  const page = await pageFor(client)
  const opened = vi.fn()
  page.context().on('page', opened)
  const alone = await scan(client, visit)
  expect(alone.scan).toMatchObject({ violations: [{ rule: 'button-name' }, { rule: 'color-contrast', text: 'Sold out' }] })
  expect(opened).not.toHaveBeenCalled()
  await page.locator('main').evaluate(main => { main.innerHTML += '<iframe></iframe>' })
  const framed = await scan(client, visit)
  expect(framed.scan).toMatchObject({ violations: expect.arrayContaining((alone.scan as { violations: unknown[] }).violations) })
})

test('uncertain contrast on a gradient needs neither a finding nor a picture', async () => {
  await using app = await site('<p style="background-image:linear-gradient(red,salmon);color:#aaa">Mixed</p>')
  await using client = await person(browser, app.settings)
  await client.open(visit.path)
  expect(await scan(client, visit)).toEqual({
    scan: { as: visit.as, step: visit.step, path: visit.path, state: 'complete', status: 200, violations: [] },
  })
})

test('the text belongs to the reported frame or web component', async () => {
  await using app = await site(`<span id="cover"></span>
    <script>document.querySelector('#cover').attachShadow({mode:'open'}).innerHTML='<b style="color:#bbb">Sleeve</b>'</script>
    <iframe title="Publisher" srcdoc="<html lang=en><title>Label</title><p style='color:#aaa'>Publisher</p></html>"></iframe>`)
  await using client = await person(browser, app.settings)
  await client.open(visit.path)
  const result = await scan(client, visit)
  expect(result.scan).toMatchObject({ state: 'complete', violations: expect.arrayContaining([
    expect.objectContaining({ text: 'Sleeve', target: ['#cover >>> b'] }),
    expect.objectContaining({ text: 'Publisher', target: ['iframe', 'p'] }),
  ]) })
})

test('the checker can run twice with scripts off without losing an edit or turning scripts back on', async () => {
  await using app = await site(`<form><label>Artist <input></label>
    <button type="button" onclick="document.title='Changed'">Preview</button></form>
    <p style="color:#aaa">Preview only</p><script>document.title='Changed'</script>`)
  await using client = await person(browser, { ...app.settings, javaScript: false })
  await client.open(visit.path)
  const page = await pageFor(client)
  await page.getByRole('textbox').fill('Orchard')
  const disabled = () => page.evaluate('matchMedia("(scripting: none)").matches')
  for (let i = 0; i < 2; i++) {
    const { scan: result } = await scan(client, visit)
    expect(result).toMatchObject({ state: 'complete', violations: [{ rule: 'color-contrast', text: 'Preview only' }] })
    expect(await disabled()).toBe(true)
    await page.getByRole('button').click()
    expect(await page.title()).toBe('Records')
    expect(await page.getByRole('textbox').inputValue()).toBe('Orchard')
  }
  await client.open('/elsewhere')
  expect(await page.title()).toBe('Records')
  expect(await disabled()).toBe(true)
})

test.each([
  '<style>@media (scripting: enabled) {p {color:#bbb}}</style><p>Release date</p>',
  '<style>p {color:if(media(scripting: enabled): #bbb; else:black)}</style><p>Release date</p>',
  '<p style="color:if(media(scripting: enabled): #bbb; else:black)">Release date</p>',
])('a scan cannot use colors that appear only after enabling scripts in %s', async content => {
  await using app = await site(content)
  await using client = await person(browser, { ...app.settings, javaScript: false })
  await client.open(visit.path)
  const result = await scan(client, visit)
  expect(result.scan).toMatchObject({ state: 'failed', reason: expect.stringContaining('styles') })
  expect(result.picture).toBeUndefined()
  const page = await pageFor(client)
  expect(await page.evaluate('matchMedia("(scripting: none)").matches')).toBe(true)
})

test('a missing label never saves private values from the HTML or the selector', async () => {
  await using app = await site('<input type="password" value="first-example"><input type="password" value="second-example">')
  await using client = await person(browser, app.settings)
  await client.open(visit.path)
  const result = await scan(client, visit)
  expect(result.scan).toMatchObject({ state: 'complete', violations: [{ rule: 'label' }, { rule: 'label' }] })
  expect(JSON.stringify(result.scan)).not.toContain('-example')
})

test('a form refusal is a page people read, even with an HTTP error status', async () => {
  await using app = await site(`<form method="post" action="/full"><button>Book</button></form>
    <p style="color:#bbb">No seats left</p>`)
  await using client = await person(browser, { ...app.settings, javaScript: false })
  await client.open(visit.path)
  const reply = await act(client, { as: visit.as, do: 'click', role: 'button', name: 'Book' })
  expect(reply.result).toMatchObject({ outcome: 'done', form: { outcome: 'refused' } })
  const result = await scan(client, visit)
  expect(Scan.parse(result.scan)).toMatchObject({
    path: '/full', status: 409, state: 'complete', violations: [{ text: 'No seats left', rule: 'color-contrast' }],
  })
})

test('a failed page and a failed checker supply no baseline, and cancellation restores the script setting', async () => {
  await using app = await site('<p>Ready</p>')
  await using client = await person(browser, { ...app.settings, javaScript: false })
  await client.open('/down')
  expect((await scan(client, visit)).scan).toMatchObject({ path: '/down', state: 'failed', reason: expect.stringContaining('503') })
  await client.open(visit.path)
  using analyze = vi.spyOn(AxeBuilder.prototype, 'analyze')
  analyze.mockRejectedValueOnce(new Error('page details'))
  const failure = await scan(client, visit)
  expect(failure.scan.state).toBe('failed')
  expect(JSON.stringify(failure)).not.toContain('page details')
  const deadline = new AbortController()
  using timeout = vi.spyOn(AbortSignal, 'timeout')
  timeout.mockReturnValueOnce(deadline.signal)
  analyze.mockImplementationOnce(() => {
    deadline.abort()
    return new Promise(() => {})
  })
  expect((await scan(client, visit)).scan).toMatchObject({ state: 'failed', reason: expect.stringContaining('timed out') })
  const stop = new AbortController()
  analyze.mockImplementationOnce(() => {
    stop.abort()
    return new Promise(() => {})
  })
  await expect(scan(client, { ...visit, signal: stop.signal })).rejects.toMatchObject({ name: 'AbortError' })
  const page = await pageFor(client)
  expect(await page.evaluate('matchMedia("(scripting: none)").matches')).toBe(true)
})

test('a document replaced mid-scan or left empty by a script error cannot serve as a clean baseline', async () => {
  await using app = await site(`<script>if (location.search) { document.body.replaceChildren(); throw new Error() }</script>`)
  await using client = await person(browser, app.settings)
  await client.open(visit.path)
  const page = await pageFor(client)
  using picture = vi.spyOn(client, 'picture')
  await page.locator('main').evaluate(main => { main.innerHTML += '<p style="color:#bbb">Sold</p>' })
  picture.mockImplementationOnce(async () => {
    await page.reload()
    return Buffer.alloc(0)
  })
  expect((await scan(client, visit)).scan.state).toBe('failed')
  await client.open(visit.path + '?empty')
  expect((await scan(client, visit)).scan.state).toBe('failed')
})
