import { afterEach, describe, expect, it } from 'vitest'
import type { Page } from 'playwright-core'
import { createCtrlSession, rowTextOf, SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import type { CtrlObservation } from '@vostride/agent-qa-ctrl'
import type { ElementInfo, ObservedNode } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'

// Every value typed or written into a page here, each password, note and declared secret among them,
// is made up.
const TYPED = {
  '#in-cell': 'made-up-cell-pw',
  '#with-hint': 'made-up-hint-pw',
  '#odd-role': 'made-up-role-pw',
  '#shown': 'made-up-shown-pw',
  '#signup': 'made-up-signup-pw',
  '#token': 'made-up-token-4417',
  '#quoted-token': 'made-up"to\\ken-9052',
}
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

async function openPage(html = PAGE): Promise<WebPlatformAdapter> {
  const created = new WebPlatformAdapter()
  try {
    await created.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  adapter = created
  await created.getPage()!.setContent(html)
  return created
}

async function observeTyped(): Promise<CtrlObservation> {
  const created = await openPage()
  const page = created.getPage()!
  for (const [selector, typed] of Object.entries(TYPED)) await page.fill(selector, typed)
  const redactor = new SecretRedactor(
    new SecretStore({
      API_TOKEN: TYPED['#token'],
      QUOTED_TOKEN: TYPED['#quoted-token'],
      HINT_PASSWORD: TYPED['#with-hint'],
    }),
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
  it('a password field holds what was typed as its value, an empty one the empty string, and a text input that carries a password token reads as any text input', async () => {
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
    expect(fields.map(({ value, valueStatus }) => ({ value, valueStatus }))).toEqual([
      { value: TYPED['#in-cell'] },
      { value: '[secret:HINT_PASSWORD]' },
      { value: TYPED['#odd-role'] },
      { value: TYPED['#shown'] },
      { value: TYPED['#signup'] },
      { value: '' },
    ])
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

  it('a fill of a password field reads back what it typed and records it as exact, with the value in its record', async () => {
    const web = await openPage()
    const field = one((await web.observe()).elements, 'textbox', 'Empty')

    const filled = await web.execute({
      type: 'fill',
      ref: field.ref!,
      text: FILLED_LATER,
      clearMode: 'replace',
      submit: false,
    })

    expect(filled.success).toBe(true)
    expect(filled.metadata?.fillVerdict).toEqual({ verb: 'fill', verdict: 'exact' })
    expect(filled.metadata?.fillReread).toEqual({ expected: FILLED_LATER, actual: FILLED_LATER })
  })
})

describe("a password field's line in the tree", () => {
  it('reads value: "" before a password is typed and the typed password after', async () => {
    const web = await openPage()
    const before = await web.observe()
    const field = one(before.elements, 'textbox', 'Empty')

    expect(afterHead(before.tree, 'textbox', 'Empty')).toBe(' value: ""')

    const filled = await web.execute({
      type: 'fill',
      ref: field.ref!,
      text: FILLED_LATER,
      clearMode: 'replace',
      submit: false,
    })
    expect(filled.success).toBe(true)
    const after = await web.observe()

    expect(afterHead(after.tree, 'textbox', 'Empty')).toMatch(/ value: "made-up-later-pw"$/)
  })

  it("a password field that holds a declared secret prints the secret's marker as its value, and one that holds no declared secret prints what was typed", async () => {
    const observation = await observeTyped()
    const { state } = observation

    expect(afterHead(state.tree, 'textbox', 'With hint')).toBe(
      ' placeholder: "your password" value: "[secret:HINT_PASSWORD]"',
    )
    expect(afterHead(state.tree, 'combobox', 'Odd role')).toBe(' value: "made-up-role-pw"')
    expect(JSON.stringify(observation)).not.toContain(TYPED['#with-hint'])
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

// What an unnamed element's line says after its head: the role, the ref and the box.
function afterUnnamedHead(tree: string, role: string): string {
  const head = new RegExp(
    `^- ${role}( \\[ref=[^\\]]+\\])?( @\\(-?\\d+,-?\\d+ \\d+x\\d+\\))?(?= (?!")|$)`,
  )
  const found = tree.split('\n').filter((line) => head.test(line.trimStart()))
  if (found.length !== 1) {
    throw new Error(`expected one unnamed ${role} line, found ${String(found.length)}:\n${tree}`)
  }
  return found[0]!.trimStart().replace(head, '')
}

// Each page holds one shape of a native field the page gave a role that is no field's.
const page = (body: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"></head><body><main>${body}</main></body></html>`

const ROLE_PW = 'made-up-named-pw-31'
const CONTENT_PW = 'made-up-content-pw-32'
const DROPPED_PW = 'made-up-dropped-pw-33'
const HEADING_NOTE = 'made-up heading note 34'
const GENERIC_NOTE = 'made-up generic note 35'
const GRID_SECRET = 'made-up-grid-token-36'
const OWNER_PW = 'made-up-owner-pw-37'
const HEADER_PW = 'made-up-header-pw-38'
const ROW_PW = 'made-up-row-pw-39'

// Types each value into its field through the page, then observes through a session that masks
// the declared secrets it is given.
async function observeTypedInto(
  html: string,
  typed: Record<string, string>,
  secrets: Record<string, string> = {},
): Promise<CtrlObservation> {
  const created = await openPage(html)
  const opened = created.getPage()!
  for (const [selector, value] of Object.entries(typed)) await opened.fill(selector, value)
  const redactor = new SecretRedactor(new SecretStore(secrets))
  return createCtrlSession(created).observe({ secretRedactor: redactor })
}

function onlyOf(elements: readonly ElementInfo[], role: string): ElementInfo {
  const found = elements.filter((element) => element.role === role)
  if (found.length !== 1) throw new Error(`expected one ${role}, found ${String(found.length)}`)
  return found[0]!
}

// Every node of the whole tree, depth first.
function wholeTreeNodes(nodes: readonly (ObservedNode | string)[]): ObservedNode[] {
  return nodes.flatMap((node) =>
    typeof node === 'string' ? [] : [node, ...wholeTreeNodes(node.children ?? [])])
}

function namesTextsAndRuns(state: CtrlObservation['state']): string {
  return JSON.stringify({
    names: state.elements.map((element) => element.name),
    texts: state.elements.map((element) => element.text),
    runs: state.textRuns,
  })
}

const NAMED_FROM_CONTENT_ROLES = [
  'button',
  'link',
  'heading',
  'tab',
  'option',
  'cell',
  'gridcell',
  'checkbox',
  'menuitem',
  'treeitem',
  'switch',
]

describe('a native field that carries another role', () => {
  for (const role of NAMED_FROM_CONTENT_ROLES) {
    it(`an unnamed password input with the ${role} role is unnamed and prints what was typed as its value, once`, async () => {
      const { state } = await observeTypedInto(
        page(`<input id="pw" type="password" role="${role}">`),
        { '#pw': ROLE_PW },
      )

      expect(onlyOf(state.elements, role).name).toBe('')
      expect(afterUnnamedHead(state.tree, role)).toMatch(/ value: "made-up-named-pw-31"$/)
      expect(state.tree.split(ROLE_PW)).toHaveLength(2)
      expect(namesTextsAndRuns(state)).not.toContain(ROLE_PW)
    })
  }

  it('a password input with the region role and a name, or with the dialog, listitem or article role, holds no text and its line prints none', async () => {
    const observation = await observeTypedInto(
      page(`
        <input id="region" type="password" role="region" aria-label="Reg">
        <input id="dialog" type="password" role="dialog">
        <input id="listitem" type="password" role="listitem">
        <input id="article" type="password" role="article">`),
      {
        '#region': CONTENT_PW,
        '#dialog': CONTENT_PW,
        '#listitem': CONTENT_PW,
        '#article': CONTENT_PW,
      },
    )
    const { state } = observation

    for (const [role, name] of [
      ['region', 'Reg'],
      ['dialog', ''],
      ['listitem', ''],
      ['article', ''],
    ] as const) {
      expect(one(state.elements, role, name).text, role).toBeUndefined()
      const line =
        name === '' ? afterUnnamedHead(state.tree, role) : afterHead(state.tree, role, name)
      expect(line, role).not.toContain('text:')
    }
    expect(namesTextsAndRuns(state)).not.toContain(CONTENT_PW)
  })

  it('a password input with the generic or the status role is no element, no text line and no run, and its whole-tree node holds no text and its read holds what was typed', async () => {
    const observation = await observeTypedInto(
      page(`
        <p>Before the fields.</p>
        <input id="generic" type="password" role="generic">
        <input id="status" type="password" role="status">
        <button type="button">Go</button>`),
      { '#generic': DROPPED_PW, '#status': DROPPED_PW },
    )
    const { state } = observation

    expect(state.elements.map((element) => element.role)).toEqual(['button'])
    expect(state.textRuns?.map((run) => run.text)).toEqual(['Before the fields.'])
    expect(
      state.tree.split('\n').filter((line) => line.trimStart().startsWith('- text ')),
    ).toEqual(['- text "Before the fields."'])
    const fields = wholeTreeNodes(observation.fullTree ?? [])
      .filter((node) => node.read?.attributes?.inputType === 'password')
    expect(fields.map(({ role, text, read }) => ({ role, text, value: read?.value }))).toEqual([
      { role: 'generic', text: undefined, value: DROPPED_PW },
      { role: 'status', text: undefined, value: DROPPED_PW },
    ])
    expect(state.tree).not.toContain(DROPPED_PW)
  })

  it('a textarea with the heading role is not named after its note and prints it only in its value, and one with the generic role prints it nowhere and keeps it in its whole-tree read', async () => {
    const observation = await observeTypedInto(
      page(`
        <textarea id="as-heading" role="heading"></textarea>
        <textarea id="as-generic" role="generic"></textarea>`),
      { '#as-heading': HEADING_NOTE, '#as-generic': GENERIC_NOTE },
    )
    const { state } = observation

    const heading = onlyOf(state.elements, 'heading')
    expect(heading.name).toBe('')
    expect(heading.text).toBeUndefined()
    expect(heading.value).toBe(HEADING_NOTE)
    expect(afterUnnamedHead(state.tree, 'heading')).toContain(
      ` value: ${JSON.stringify(HEADING_NOTE)}`,
    )
    expect(state.tree.split(HEADING_NOTE)).toHaveLength(2)
    expect(state.elements.filter((element) => element.role === 'generic')).toEqual([])
    expect(state.tree).not.toContain(GENERIC_NOTE)
    expect(namesTextsAndRuns(state)).not.toContain(HEADING_NOTE)
    expect(namesTextsAndRuns(state)).not.toContain(GENERIC_NOTE)
    const generic = wholeTreeNodes(observation.fullTree ?? []).find(
      (node) => node.role === 'generic' && node.read?.attributes?.tag === 'textarea',
    )
    expect(generic?.text).toBeUndefined()
    expect(generic?.read?.value).toBe(GENERIC_NOTE)
  })

  it('an unnamed text input with the gridcell role holding a declared secret is not named after it, prints its marker as its value, and the secret is in no string of the observation', async () => {
    const observation = await observeTypedInto(
      page('<input id="grid-token" role="gridcell">'),
      { '#grid-token': GRID_SECRET },
      { GRID_TOKEN: GRID_SECRET },
    )
    const { state } = observation

    const cell = onlyOf(state.elements, 'gridcell')
    expect(cell.name).toBe('')
    expect(cell.value).toBe('[secret:GRID_TOKEN]')
    expect(afterUnnamedHead(state.tree, 'gridcell')).toMatch(/ value: "\[secret:GRID_TOKEN\]"$/)
    expect(JSON.stringify(observation)).not.toContain(GRID_SECRET)
  })

  it('a password input with the heading role that owns a status line is not named after its password', async () => {
    const observation = await observeTypedInto(
      page(`
        <input id="owner" type="password" role="heading" aria-owns="strength">
        <div id="strength" role="status">Strength: weak</div>`),
      { '#owner': OWNER_PW },
    )

    expect(onlyOf(observation.state.elements, 'heading').name).not.toContain(OWNER_PW)
    expect(namesTextsAndRuns(observation.state)).not.toContain(OWNER_PW)
  })

  it('a password input with the columnheader role in a table row is in neither the name nor the text of its row', async () => {
    const observation = await observeTypedInto(
      page(`
        <table><tr>
          <th><input id="header" type="password" role="columnheader"></th><td>Ada</td>
        </tr></table>`),
      { '#header': HEADER_PW },
    )

    const row = onlyOf(observation.state.elements, 'row')
    expect(row.name).toContain('Ada')
    expect(row.name).not.toContain(HEADER_PW)
    expect(row.text ?? '').not.toContain(HEADER_PW)
    expect(namesTextsAndRuns(observation.state)).not.toContain(HEADER_PW)
  })

  it('a list item holding a password input with the generic role and a button: neither its text nor the button row holds the password', async () => {
    const observation = await observeTypedInto(
      page(`
        <ul><li>
          <input id="in-row" type="password" role="generic"><span>first</span>
          <button type="button">Go</button>
        </li></ul>`),
      { '#in-row': ROW_PW },
    )
    const { state } = observation

    expect(onlyOf(state.elements, 'listitem').text ?? '').not.toContain(ROW_PW)
    const row = rowTextOf(one(state.elements, 'button', 'Go'), state.elements)
    expect(row).toContain('first')
    expect(row).not.toContain(ROW_PW)
    expect(namesTextsAndRuns(state)).not.toContain(ROW_PW)
  })
})

// Types through the page as a cell says, then observes through a session.
async function observeAfter(
  html: string,
  type: (opened: Page) => Promise<void>,
): Promise<CtrlObservation> {
  const created = await openPage(html)
  await type(created.getPage()!)
  return createCtrlSession(created).observe({
    secretRedactor: new SecretRedactor(new SecretStore({})),
  })
}

const srcdoc = (html: string): string => html.replaceAll('&', '&amp;').replaceAll('"', '&quot;')

const SLOTTED_PW = 'made-up-slotted-pw-68'

// A frame whose own script gives an element an open shadow root that holds a slot.
const FRAME_WITH_A_SLOT = page(`
  <p>Sign in</p>
  <div id="slot-host"></div>
  <script>
    const root = document.getElementById('slot-host').attachShadow({ mode: 'open' })
    root.innerHTML = '<slot></slot>'
  </script>`)

// Once the frame's document has loaded, the host page moves a password input it made with its own
// document into the frame's element with the slot, and keeps the field it made.
const HOST_THAT_SLOTS_A_FIELD = page(`
  <iframe title="Slotted" srcdoc="${srcdoc(FRAME_WITH_A_SLOT)}"></iframe>
  <script>
    const made = []
    document.querySelector('iframe').addEventListener('load', (event) => {
      const inner = event.target.contentDocument
      if (inner.getElementById('slot-host') === null || inner.getElementById('pw')) return
      const field = document.createElement('input')
      field.type = 'password'
      field.id = 'pw'
      field.setAttribute('aria-label', 'Password')
      made.push(field)
      inner.getElementById('slot-host').appendChild(field)
    })
  </script>`)

describe('a password input the host page made with its own document', () => {
  it('a password input the host page made with its own document, moved into its iframe and assigned to a slot there prints what was typed as its value', async () => {
    const observation = await observeAfter(HOST_THAT_SLOTS_A_FIELD, (opened) =>
      opened.frameLocator('iframe').locator('#pw').fill(SLOTTED_PW),
    )

    expect(afterHead(observation.state.tree, 'textbox', 'Password')).toMatch(
      / value: "made-up-slotted-pw-68"$/,
    )
  })
})
