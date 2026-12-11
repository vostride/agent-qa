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
  '#quoted-token': 'made-up"to\\ken-9052',
}
const DECLARED = ['#token', '#quoted-token']
const PASSWORDS = Object.entries(TYPED)
  .filter(([selector]) => !DECLARED.includes(selector))
  .map(([, typed]) => typed)
const FILLED_LATER = 'made-up-later-pw'

const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body><main>
  <table><tr><td><input id="in-cell" type="password"></td></tr></table>
  <input id="with-hint" type="password" aria-label="With hint" placeholder="your password">
  <input id="odd-role" type="password" role="combobox" aria-label="Odd role">
  <input id="shown" type="text" autocomplete="current-password" aria-label="Shown">
  <input id="signup" type="text" autocomplete="section-join username new-password"
    aria-label="Sign-up">
  <input id="empty" type="password" aria-label="Empty">
  <input id="token" aria-label="Token">
  <input id="quoted-token" aria-label="Quoted token">
</main></body></html>`

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function openPage(): Promise<WebPlatformAdapter> {
  const created = new WebPlatformAdapter()
  try {
    await created.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  adapter = created
  await created.getPage()!.setContent(PAGE)
  return created
}

async function observeTyped(): Promise<CtrlObservation> {
  const created = await openPage()
  const page = created.getPage()!
  for (const [selector, typed] of Object.entries(TYPED)) await page.fill(selector, typed)
  const redactor = new SecretRedactor(
    new SecretStore({ API_TOKEN: TYPED['#token'], QUOTED_TOKEN: TYPED['#quoted-token'] }),
  )
  return createCtrlSession(created).observe({ secretRedactor: redactor })
}

// What a line says after its head: the role, the name, the ref and the box.
function afterHead(tree: string, role: string, name: string): string {
  const head = new RegExp(
    `^- ${role} ${JSON.stringify(name)}( \\[ref=[^\\]]+\\])?( @\\(-?\\d+,-?\\d+ \\d+x\\d+\\))?(?= |$)`,
  )
  const found = tree.split('\n').filter((line) => head.test(line.trimStart()))
  if (found.length !== 1) {
    throw new Error(`expected one ${role} "${name}" line, found ${String(found.length)}:\n${tree}`)
  }
  return found[0]!.trimStart().replace(head, '')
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

describe("a password field's line in the tree", () => {
  it('reads withheld, empty before a password is typed and withheld, holds a value after, and the tree holds the password nowhere', async () => {
    const web = await openPage()
    const before = await web.observe()
    const field = one(before.elements, 'textbox', 'Empty')

    expect(afterHead(before.tree, 'textbox', 'Empty')).toBe(' value: withheld, empty')

    const filled = await web.execute({
      type: 'fill',
      ref: field.ref!,
      text: FILLED_LATER,
      clearMode: 'replace',
      submit: false,
    })
    expect(filled.success).toBe(true)
    const after = await web.observe()

    expect(afterHead(after.tree, 'textbox', 'Empty')).toMatch(/ value: withheld, holds a value$/)
    expect(after.tree).not.toContain(FILLED_LATER)
  })

  it('every password field typed into reads withheld, holds a value, and no typed password is in the tree', async () => {
    const { state } = await observeTyped()

    expect(afterHead(state.tree, 'textbox', 'With hint')).toBe(
      ' placeholder: "your password" value: withheld, holds a value',
    )
    expect(afterHead(state.tree, 'combobox', 'Odd role')).toBe(' value: withheld, holds a value')
    for (const password of PASSWORDS) {
      expect(state.tree.includes(password), `found ${password}`).toBe(false)
    }
  })

  it('a declared secret typed into an ordinary field prints as its marker in the value, a secret with a quote and a backslash included, and is in the tree nowhere', async () => {
    const { state } = await observeTyped()

    expect(afterHead(state.tree, 'textbox', 'Token')).toBe(' value: "[secret:API_TOKEN]"')
    expect(afterHead(state.tree, 'textbox', 'Quoted token')).toMatch(
      / value: "\[secret:QUOTED_TOKEN\]"$/,
    )
    for (const secret of [TYPED['#token'], TYPED['#quoted-token']]) {
      expect(state.tree).not.toContain(secret)
      expect(state.tree).not.toContain(JSON.stringify(secret).slice(1, -1))
    }
  })
})
