import { afterEach, describe, expect, it } from 'vitest'
import { createCtrlSession, SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import type { CtrlObservation } from '@vostride/agent-qa-ctrl'
import type { ElementInfo } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'

// Every password and the declared secret here are made up.
const TYPED = {
  '#in-cell': 'made-up-cell-pw',
  '#with-hint': 'made-up-hint-pw',
  '#odd-role': 'made-up-role-pw',
  '#shown': 'made-up-shown-pw',
  '#signup': 'made-up-signup-pw',
  '#token': 'made-up-token-4417',
}
const PASSWORDS = Object.entries(TYPED)
  .filter(([selector]) => selector !== '#token')
  .map(([, typed]) => typed)

const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body><main>
  <table><tr><td><input id="in-cell" type="password"></td></tr></table>
  <input id="with-hint" type="password" aria-label="With hint" placeholder="your password">
  <input id="odd-role" type="password" role="combobox" aria-label="Odd role">
  <input id="shown" type="text" autocomplete="current-password" aria-label="Shown">
  <input id="signup" type="text" autocomplete="section-join username new-password"
    aria-label="Sign-up">
  <input id="empty" type="password" aria-label="Empty">
  <input id="token" aria-label="Token">
</main></body></html>`

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function observeTyped(): Promise<CtrlObservation> {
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
  for (const [selector, typed] of Object.entries(TYPED)) await page.fill(selector, typed)
  const redactor = new SecretRedactor(new SecretStore({ API_TOKEN: TYPED['#token'] }))
  return createCtrlSession(created).observe({ secretRedactor: redactor })
}

function one(elements: readonly ElementInfo[], role: string, name: string): ElementInfo {
  const found = elements.filter((element) => element.role === role && element.name === name)
  if (found.length !== 1) {
    throw new Error(`expected one ${role} "${name}", found ${String(found.length)}`)
  }
  return found[0]!
}

describe("a password field's value through the adapter and the session", () => {
  it('a password typed into any kind of password field is in no string of the observation', async () => {
    const observation = await observeTyped()

    expect(observation.fullTree).toBeDefined()
    const serialized = JSON.stringify(observation)
    for (const password of PASSWORDS) {
      expect(serialized.includes(password), `found ${password}`).toBe(false)
    }
  })

  it('each password field says only that it is withheld and whether it holds a value', async () => {
    const { state } = await observeTyped()

    const unnamed = state.elements.filter((e) => e.role === 'textbox' && e.name === '')
    const fields = [
      ...unnamed,
      one(state.elements, 'textbox', 'With hint'),
      one(state.elements, 'combobox', 'Odd role'),
      one(state.elements, 'textbox', 'Shown'),
      one(state.elements, 'textbox', 'Sign-up'),
      one(state.elements, 'textbox', 'Empty'),
    ]
    expect(fields.map(({ valueStatus, holdsValue }) => ({ valueStatus, holdsValue }))).toEqual([
      { valueStatus: 'withheld', holdsValue: true },
      { valueStatus: 'withheld', holdsValue: true },
      { valueStatus: 'withheld', holdsValue: true },
      { valueStatus: 'withheld', holdsValue: true },
      { valueStatus: 'withheld', holdsValue: true },
      { valueStatus: 'withheld', holdsValue: false },
    ])
    for (const field of fields) {
      const keys = [...Object.keys(field), ...Object.keys(field.attributes)]
      expect(keys).not.toContain('value')
      expect(keys.filter((key) => /length|size|count/i.test(key))).toEqual([])
    }
  })

  it('the cell and the row around an unnamed password field are not named after its value', async () => {
    const { state } = await observeTyped()

    const wrappers = state.elements.filter((e) => e.role === 'cell' || e.role === 'row')
    expect(wrappers.map(({ role, name }) => ({ role, name }))).toEqual([
      { role: 'row', name: '' },
      { role: 'cell', name: '' },
    ])
  })

  it('a declared secret typed into an ordinary field reads as its marker in the observation', async () => {
    const observation = await observeTyped()

    expect(one(observation.state.elements, 'textbox', 'Token').value).toBe('[secret:API_TOKEN]')
    expect(JSON.stringify(observation)).not.toContain(TYPED['#token'])
  })
})
