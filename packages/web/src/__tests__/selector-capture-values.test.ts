import { afterEach, describe, expect, it } from 'vitest'
import { ExplicitExtractor } from '@vostride/agent-qa-runner'
import type { CaptureResult } from '@vostride/agent-qa-runner'
import { WebPlatformAdapter } from '../adapter.js'

// The password is made up.
const PASSWORD = 'made-up-capture-pw'

const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body><main>
  <label>Email <input id="email"></label>
  <label>Nickname <input id="nickname"></label>
  <label>Country
    <select>
      <option value="us">United States</option><option value="in" selected>India</option>
    </select>
  </label>
  <div role="slider" tabindex="0" aria-label="Volume" aria-valuenow="3" aria-valuemin="0"
    aria-valuemax="5" aria-valuetext="Medium" style="width:100px;height:10px"></div>
  <div contenteditable="true" role="textbox" aria-label="Bio">Loves green tea</div>
  <label>Password <input id="password" type="password"></label>
</main></body></html>`

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

// A selector capture over the state the adapter observed, as the member runner hands it over.
async function captureEach(selectors: readonly string[]): Promise<CaptureResult[]> {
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
  await page.fill('#password', PASSWORD)
  const state = await created.observe()
  const extractor = new ExplicitExtractor()
  return Promise.all(
    selectors.map((selector) =>
      extractor.extract({ method: 'selector', variableName: 'captured', selector }, state),
    ),
  )
}

describe('what a selector capture returns on a real page', () => {
  it('returns the value of a field, of a select with one chosen option, of a slider and of a contenteditable', async () => {
    const captured = await captureEach(['Email', 'Country', 'Volume', 'Bio'])

    expect(captured.map(({ success, value }) => ({ success, value }))).toEqual([
      { success: true, value: 'ada@example.test' },
      { success: true, value: 'India' },
      { success: true, value: '3' },
      { success: true, value: 'Loves green tea' },
    ])
  })

  it('an empty field returns its name', async () => {
    const [captured] = await captureEach(['Nickname'])

    expect(captured).toMatchObject({ success: true, value: 'Nickname' })
  })

  it('a password field returns its name, never its value', async () => {
    const [captured] = await captureEach(['Password'])

    expect(captured).toMatchObject({ success: true, value: 'Password' })
    expect(JSON.stringify(captured).includes(PASSWORD), `found ${PASSWORD}`).toBe(false)
  })
})
