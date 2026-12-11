import { afterEach, describe, expect, it } from 'vitest'
import { ExplicitExtractor } from '@vostride/agent-qa-runner'
import type { CaptureResult } from '@vostride/agent-qa-runner'
import { WebPlatformAdapter } from '../adapter.js'

const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body><main>
  <h1>Checkout</h1>
  <label>Email <input id="email"></label>
  <p>Your order ID is ORD-456</p>
  <button>Continue</button>
</main></body></html>`

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

// A regex capture over the state the adapter observed, as the member runner hands it over.
async function captureEach(patterns: readonly string[]): Promise<CaptureResult[]> {
  const created = new WebPlatformAdapter()
  try {
    await created.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  adapter = created
  const page = created.getPage()!
  await page.setContent(PAGE)
  await page.fill('#email', 'ada@example.test')
  const state = await created.observe()
  const extractor = new ExplicitExtractor()
  return Promise.all(
    patterns.map((pattern) =>
      extractor.extract({ method: 'regex', variableName: 'captured', pattern }, state),
    ),
  )
}

describe('what a regex capture returns on a real page', () => {
  it("returns a field's value and the words of a paragraph under no kept element", async () => {
    const captured = await captureEach([
      '- textbox "Email"[^\\n]* value: "([^"]*)"',
      '- text "(Your order[^"]*)"',
    ])

    expect(captured.map(({ success, value }) => ({ success, value }))).toEqual([
      { success: true, value: 'ada@example.test' },
      { success: true, value: 'Your order ID is ORD-456' },
    ])
  })
})
