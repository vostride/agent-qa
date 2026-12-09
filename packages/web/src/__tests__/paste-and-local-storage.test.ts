import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ActionResult, ActionsFor } from '@vostride/agent-qa-ctrl/adapter'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { WebPlatformAdapter } from '../adapter.js'
import { refuseWithoutChromium } from './fixtures/remote-browsers.js'

const CELL_TIMEOUT_MS = 60_000

// Every paste event the page sees is logged with its plain-text data, its target and its flags.
const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<textarea id="note" aria-label="Note"></textarea>
<script>
  window.__pastes = []
  document.addEventListener('paste', (event) => {
    window.__pastes.push({
      text: event.clipboardData ? event.clipboardData.getData('text/plain') : null,
      target: event.target.id,
      bubbles: event.bubbles,
      cancelable: event.cancelable,
    })
  }, true)
</script>
</body></html>`

const PASTED = 'She said "it\'s done" in C:\\temp\nthen ${total} </script><b>bold</b>'

let server: Server
let origin: string
let adapter: WebPlatformAdapter | undefined

beforeAll(async () => {
  refuseWithoutChromium()
  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(PAGE)
  })
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, CELL_TIMEOUT_MS)

afterAll(async () => {
  await new Promise<void>((closed) => server.close(() => closed()))
})

async function opened(): Promise<WebPlatformAdapter> {
  const created = new WebPlatformAdapter()
  adapter = created
  await created.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  await act(created, { type: 'navigate', to: 'url', url: `${origin}/` })
  return created
}

async function act(on: WebPlatformAdapter, action: ActionsFor<'web'>): Promise<ActionResult> {
  const result = await on.execute(action)
  expect(result.error).toBeUndefined()
  expect(result.success).toBe(true)
  return result
}

describe('a paste on a real page', () => {
  it('hands the focused field one paste event that carries the text', async () => {
    const page = await opened()
    const state = await page.observe()
    const note = state.elements.find((e) => e.role === 'textbox' && e.name === 'Note')
    if (note === undefined) throw new Error('no textbox "Note" in the observation')

    await act(page, { type: 'paste', ref: note.ref!, value: PASTED })

    const pastes = await page
      .getPage()!
      .evaluate(() => (globalThis as unknown as { __pastes: unknown[] }).__pastes)
    expect(pastes).toEqual([{ text: PASTED, target: 'note', bubbles: true, cancelable: true }])
  }, CELL_TIMEOUT_MS)
})

describe('local storage on a real page', () => {
  it('reads an entry a step wrote back by its key, with every entry, and by a storage check', async () => {
    const page = await opened()
    await act(page, {
      type: 'setLocalStorage',
      entries: [
        { key: 'draft', value: 'kept' },
        { key: 'theme', value: 'dark' },
      ],
    })

    const byKey = await act(page, { type: 'inspect', what: 'localStorage', key: 'draft' })
    expect(byKey.data).toBe('kept')
    const every = await act(page, { type: 'inspect', what: 'localStorage' })
    expect(every.data).toEqual({ draft: 'kept', theme: 'dark' })
    const checked = await act(page, { type: 'assertValue', source: 'storage', op: 'isDefined' })
    expect(checked.data).toEqual({ draft: 'kept', theme: 'dark' })
  }, CELL_TIMEOUT_MS)

  it('reads a key the page does not hold as null', async () => {
    const page = await opened()
    const absent = await act(page, { type: 'inspect', what: 'localStorage', key: 'absent' })
    expect(absent.data).toBeNull()
  }, CELL_TIMEOUT_MS)
})
