import { afterEach, describe, expect, it } from 'vitest'
import type { Page } from 'playwright-core'
import { createCtrlSession, SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import type { CtrlObservation } from '@vostride/agent-qa-ctrl'
import type { ElementInfo, ObservedNode } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import { observeTree, recaptureTree } from '../observation.js'

// Every password, note and the declared secret here are made up; no option's or hint's text holds
// one.
const PASSWORD = 'made-up-owned-pw'
const CARD = 'made-up-card-4417'
const NOTE = 'made-up heading note 71'

const OWNED_STATUS = `<!doctype html><html><body><main>
  <label for="pw">Password</label>
  <input id="pw" type="password" aria-owns="meter">
  <div id="meter" role="status">Strength: weak</div>
</main></body></html>`

const UNNAMED_IN_CELL = `<!doctype html><html><body><main>
  <table><tr><td><input id="pw" type="password" aria-owns="eye"></td></tr></table>
  <span id="eye" role="img" aria-label="eye"></span>
</main></body></html>`

const OWNED_LIST = `<!doctype html><html><body><main>
  <input id="card" role="combobox" aria-label="Card" aria-expanded="true" aria-owns="cards">
  <ul id="cards" role="listbox"><li role="option">Visa</li><li role="option">Other card</li></ul>
</main></body></html>`

const EDITOR_LINES = `<!doctype html><html><body><main>
  <table><tr><td><div role="textbox" contenteditable="true"><div>made-up line one</div><div
    >made-up line two</div></div></td></tr></table>
  <div role="textbox" aria-label="Notes" contenteditable="true"><p>made-up para one</p><p
    >made-up para two</p></div>
</main></body></html>`

const EDITOR_WITH_SECRET = `<!doctype html><html><body><main>
  <div role="textbox" aria-label="Notes" contenteditable="true"><div>card ${CARD}</div><div
    >made-up line two</div></div>
</main></body></html>`

const EDITOR_IN_DIALOG = `<!doctype html><html><body><main>
  <div role="dialog" aria-label="Compose"><div contenteditable="true"><p>hello</p><p
    >${CARD}</p></div></div>
</main></body></html>`

const UNNAMED_BUTTON_PASSWORD = `<!doctype html><html><body><main>
  <input id="pw" type="password" role="button">
</main></body></html>`

const GENERIC_PASSWORD_IN_ROW = `<!doctype html><html><body><main>
  <ul><li><input id="pw" type="password" role="generic"><span>first</span>
    <button type="button">Go</button></li></ul>
</main></body></html>`

const HEADING_TEXTAREA = `<!doctype html><html><body><main>
  <textarea id="note" role="heading"></textarea>
</main></body></html>`

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function observePage(
  html: string,
  typed: Record<string, string> = {},
): Promise<{ observation: CtrlObservation; page: Page }> {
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
  await page.setContent(html)
  for (const [selector, value] of Object.entries(typed)) await page.fill(selector, value)
  const redactor = new SecretRedactor(new SecretStore({ CARD_NUMBER: CARD }))
  const observation = await createCtrlSession(created).observe({ secretRedactor: redactor })
  return { observation, page }
}

function one(elements: readonly ElementInfo[], role: string, name: string): ElementInfo {
  const found = elements.filter((element) => element.role === role && element.name === name)
  if (found.length !== 1) {
    throw new Error(`expected one ${role} "${name}", found ${String(found.length)}`)
  }
  return found[0]!
}

function wrappers(elements: readonly ElementInfo[]) {
  return elements
    .filter((element) => element.role === 'row' || element.role === 'cell')
    .map(({ role, name }) => ({ role, name }))
}

// Every text of the whole tree: each node's own and each string under a node, at every depth.
function textsOf(nodes: readonly (ObservedNode | string)[]): string[] {
  return nodes.flatMap((node) =>
    typeof node === 'string'
      ? [node]
      : [...(node.text !== undefined ? [node.text] : []), ...textsOf(node.children ?? [])],
  )
}

// The re-capture before dispatch gives every node the role, name and text of the reading the
// observation keeps for the binding check, the one it makes without the page's facts.
async function expectRecaptureAgrees(page: Page): Promise<void> {
  const shape = (nodes: Awaited<ReturnType<typeof recaptureTree>>['nodes']) =>
    nodes.map(({ role, name, text }) => ({ role, name, text }))
  const observed = shape((await observeTree(page)).comparedNodes)
  expect(observed.length).toBeGreaterThan(0)
  expect(shape((await recaptureTree(page)).nodes)).toEqual(observed)
}

// The reading the observation shows and the one it compares hold the same nodes in the same order.
async function expectReadingsAlign(page: Page): Promise<void> {
  const { nodes, comparedNodes } = await observeTree(page)
  expect(nodes.length).toBeGreaterThan(0)
  expect(nodes.map(({ role }) => role)).toEqual(comparedNodes.map(({ role }) => role))
}

describe("a field's value through the adapter and the session, when the field has an element child", () => {
  it('a password field that owns a status line is withheld, and its password is in no string of the observation', async () => {
    const { observation, page } = await observePage(OWNED_STATUS, { '#pw': PASSWORD })

    const field = one(observation.state.elements, 'textbox', 'Password')
    expect(field.valueStatus).toBe('withheld')
    expect(field.text).toBeUndefined()
    expect(observation.fullTree).toBeDefined()
    expect(JSON.stringify(observation).includes(PASSWORD)).toBe(false)
    await expectRecaptureAgrees(page)
  })

  it('an unnamed password field in a table cell that owns an image names neither the row nor the cell after its password', async () => {
    const { observation, page } = await observePage(UNNAMED_IN_CELL, { '#pw': PASSWORD })

    expect(wrappers(observation.state.elements)).toEqual([
      { role: 'row', name: 'eye' },
      { role: 'cell', name: 'eye' },
    ])
    expect(JSON.stringify(observation).includes(PASSWORD)).toBe(false)
    await expectRecaptureAgrees(page)
  })

  it('a declared secret typed into a combobox that owns its list reads as its marker, and is in no string of the observation', async () => {
    const { observation, page } = await observePage(OWNED_LIST, { '#card': CARD })

    const field = one(observation.state.elements, 'combobox', 'Card')
    expect(field.value).toBe('[secret:CARD_NUMBER]')
    expect(field.text).toBeUndefined()
    expect(one(observation.state.elements, 'option', 'Visa').role).toBe('option')
    expect(JSON.stringify(observation).includes(CARD)).toBe(false)
    await expectRecaptureAgrees(page)
  })

  it('a contenteditable textbox written as lines has its text as its value and no text, and names neither the row nor the cell', async () => {
    const { observation, page } = await observePage(EDITOR_LINES)

    const unnamed = observation.state.elements.filter(
      (element) => element.role === 'textbox' && element.name === '',
    )
    expect(unnamed).toHaveLength(1)
    expect(unnamed[0]!.value).toBe('made-up line one\nmade-up line two')
    expect(unnamed[0]!.text).toBeUndefined()
    const notes = one(observation.state.elements, 'textbox', 'Notes')
    expect(notes.value).toMatch(/^made-up para one\s+made-up para two$/)
    expect(notes.text).toBeUndefined()
    expect(wrappers(observation.state.elements)).toEqual([
      { role: 'row', name: '' },
      { role: 'cell', name: '' },
    ])
    await expectRecaptureAgrees(page)
  })

  it('a declared secret in a contenteditable textbox written as lines is masked in its value and in every line of the whole tree', async () => {
    const { observation, page } = await observePage(EDITOR_WITH_SECRET)

    const notes = one(observation.state.elements, 'textbox', 'Notes')
    expect(notes.value).toBe('card [secret:CARD_NUMBER]\nmade-up line two')
    expect(textsOf(observation.fullTree ?? [])).toEqual(
      expect.arrayContaining(['card [secret:CARD_NUMBER]', 'made-up line two']),
    )
    expect(JSON.stringify(observation).includes(CARD)).toBe(false)
    await expectRecaptureAgrees(page)
  })

  it('a declared secret in an editor with no field role is in no string of the whole tree, and its node reads the marker in its value', async () => {
    const { observation, page } = await observePage(EDITOR_IN_DIALOG)

    const withValue = (nodes: readonly (ObservedNode | string)[]): ObservedNode[] =>
      nodes.flatMap((node) =>
        typeof node === 'string'
          ? []
          : [...(node.read?.value !== undefined ? [node] : []), ...withValue(node.children ?? [])],
      )
    const [editor, ...others] = withValue(observation.fullTree ?? [])
    expect(others).toEqual([])
    expect(editor?.role).toBe('generic')
    expect(editor?.read?.value).toBe('hello\n\n[secret:CARD_NUMBER]')
    expect(textsOf(observation.fullTree ?? [])).toEqual(
      expect.arrayContaining(['hello', '[secret:CARD_NUMBER]']),
    )
    expect(JSON.stringify(observation.fullTree).includes(CARD)).toBe(false)
    await expectRecaptureAgrees(page)
  })
})

describe('a native field that carries another role, before dispatch', () => {
  it('an unnamed password input with the button role: the re-capture agrees, and the shown reading has the compared nodes in order', async () => {
    const { observation, page } = await observePage(UNNAMED_BUTTON_PASSWORD, { '#pw': PASSWORD })

    expect(JSON.stringify(observation).includes(PASSWORD)).toBe(false)
    await expectRecaptureAgrees(page)
    await expectReadingsAlign(page)
  })

  it('a password input with the generic role in a list item beside a button: the re-capture agrees, and the shown reading has the compared nodes in order', async () => {
    const { observation, page } = await observePage(GENERIC_PASSWORD_IN_ROW, { '#pw': PASSWORD })

    expect(JSON.stringify(observation).includes(PASSWORD)).toBe(false)
    await expectRecaptureAgrees(page)
    await expectReadingsAlign(page)
  })

  it('a textarea with the heading role: the re-capture agrees, and the shown reading has the compared nodes in order', async () => {
    const { observation, page } = await observePage(HEADING_TEXTAREA, { '#note': NOTE })

    const heading = observation.state.elements.filter((element) => element.role === 'heading')
    expect(heading.map(({ name, value }) => ({ name, value }))).toEqual([{ name: '', value: NOTE }])
    await expectRecaptureAgrees(page)
    await expectReadingsAlign(page)
  })
})
