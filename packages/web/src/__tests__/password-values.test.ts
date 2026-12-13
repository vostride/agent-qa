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
const GRID_TEXT = 'made-up-grid-text-40'
const CELL_NOTE = 'made-up-cell-note-56'
const TWO_ROLE_NOTE = 'made-up-two-role-note-64'
const TWO_ROLE_PW = 'made-up-two-role-pw-65'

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
    it(`an unnamed password input with the ${role} role is unnamed, its line says only that it holds a value, and its password is in no string of the observation`, async () => {
      const observation = await observeTypedInto(
        page(`<input id="pw" type="password" role="${role}">`),
        { '#pw': ROLE_PW },
      )
      const { state } = observation

      expect(onlyOf(state.elements, role).name).toBe('')
      expect(afterUnnamedHead(state.tree, role)).toMatch(/ value: withheld, holds a value$/)
      expect(JSON.stringify(observation)).not.toContain(ROLE_PW)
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
    expect(JSON.stringify(observation)).not.toContain(CONTENT_PW)
  })

  it('a password input with the generic or the status role is no element, no text line and no run, and its whole-tree node holds no text and reads withheld', async () => {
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
    expect(fields.map(({ role, text, read }) => ({
      role,
      text,
      valueStatus: read?.valueStatus,
      holdsValue: read?.holdsValue,
    }))).toEqual([
      { role: 'generic', text: undefined, valueStatus: 'withheld', holdsValue: true },
      { role: 'status', text: undefined, valueStatus: 'withheld', holdsValue: true },
    ])
    expect(JSON.stringify(observation)).not.toContain(DROPPED_PW)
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

  it('an unnamed text input with the gridcell role that fills a cell with the none role prints what is typed as its value, and neither it nor its row is named after that text', async () => {
    const { state } = await observeTypedInto(
      page(`
        <table><tr>
          <td role="none" style="padding:0"><input id="tight" type="text" role="gridcell" style="display:block"></td>
          <td>Ada</td>
        </tr></table>`),
      { '#tight': GRID_TEXT },
    )

    expect(onlyOf(state.elements, 'row').name).toBe('Ada')
    expect(afterUnnamedHead(state.tree, 'gridcell')).toMatch(new RegExp(` value: "${GRID_TEXT}"$`))
    const names = state.elements.map((element) => element.name)
    expect(names.filter((name) => name.includes(GRID_TEXT))).toEqual([])
    expect(state.tree.split(GRID_TEXT)).toHaveLength(2)
  })

  it("a status-role text input placed over a table cell that a cell-role element fills is in no name, and its row is named by the cell's words alone", async () => {
    const { state } = await observeTypedInto(
      page(`
        <table style="border-collapse:collapse"><tr>
          <td style="position:relative;padding:0"><input id="note" type="text" role="status" style="position:absolute;right:0;top:0;width:80px;height:12px;margin:0;padding:0;border:0"><div role="cell" style="width:240px;height:40px">Ada</div></td>
        </tr></table>`),
      { '#note': CELL_NOTE },
    )

    expect(onlyOf(state.elements, 'row').name).toBe('Ada')
    expect(namesTextsAndRuns(state)).not.toContain(CELL_NOTE)
  })

  it("an unnamed text input with the gridcell role first and the cell role second that fills a table cell prints what is typed as its value, and its row is named by the other cell's words alone", async () => {
    const { state } = await observeTypedInto(
      page(`
        <table style="border-collapse:collapse"><tr>
          <td style="padding:0"><input id="two-roles" type="text" role="gridcell cell" style="display:block"></td>
          <td>Ada</td>
        </tr></table>`),
      { '#two-roles': TWO_ROLE_NOTE },
    )

    expect(onlyOf(state.elements, 'row').name).toBe('Ada')
    expect(afterUnnamedHead(state.tree, 'gridcell')).toMatch(
      new RegExp(` value: "${TWO_ROLE_NOTE}"$`),
    )
    const names = state.elements.map((element) => element.name)
    expect(names.filter((name) => name.includes(TWO_ROLE_NOTE))).toEqual([])
    expect(state.tree.split(TWO_ROLE_NOTE)).toHaveLength(2)
  })

  it('a password input with the gridcell role first and the cell role second that fills a table cell and holds a text node puts its password in no string of the observation', async () => {
    const observation = await observeTypedInto(
      page(`
        <table style="border-collapse:collapse"><tr>
          <td style="padding:0"><input id="two-roles-pw" type="password" role="gridcell cell" style="display:block"></td>
          <td>Ada</td>
        </tr></table>
        <script>document.getElementById('two-roles-pw').append('Hint words')</script>`),
      { '#two-roles-pw': TWO_ROLE_PW },
    )

    expect(JSON.stringify(observation)).not.toContain(TWO_ROLE_PW)
  })

  it('a password input with the heading role that owns a status line is not named after its password', async () => {
    const observation = await observeTypedInto(
      page(`
        <input id="owner" type="password" role="heading" aria-owns="strength">
        <div id="strength" role="status">Strength: weak</div>`),
      { '#owner': OWNER_PW },
    )

    expect(onlyOf(observation.state.elements, 'heading').name).not.toContain(OWNER_PW)
    expect(JSON.stringify(observation)).not.toContain(OWNER_PW)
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
    expect(JSON.stringify(observation)).not.toContain(HEADER_PW)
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
    expect(JSON.stringify(observation)).not.toContain(ROW_PW)
  })
})

const HOST_PW = 'made-up-host-pw-41'
const WRAPPER_PW = 'made-up-wrapper-pw-42'
const EDITABLE_PW = 'made-up-editable-pw-43'

// A sign-up field's label, its password input, its help line and its error line.
const FIELD_PARTS =
  '<label for="pw">Password</label><div><input id="pw" type="password"></div>' +
  '<div>At least 8 characters</div><div role="alert">Password is too short</div>'

// The field rendered into the open shadow root of a custom element whose host carries the token.
const HOSTED_FIELD_PAGE = page(`
  <p>Create your account</p>
  <x-field autocomplete="new-password"></x-field>
  <button type="button">Continue</button>
  <script>
    customElements.define('x-field', class extends HTMLElement {
      connectedCallback() {
        const root = this.attachShadow({ mode: 'open' })
        root.innerHTML = '<style>:host{display:block}</style>${FIELD_PARTS}'
      }
    })
  </script>`)

const WRAPPED_FIELD_PAGE = page(`
  <p>Create your account</p>
  <div autocomplete="new-password">${FIELD_PARTS}</div>
  <button type="button">Continue</button>`)

const EDITABLE_PAGE = page(`
  <p>Before</p>
  <div id="editable" contenteditable autocomplete="current-password" style="min-height:20px"></div>
  <button type="button">Go</button>`)

function textLines(tree: string): string[] {
  return tree
    .split('\n')
    .map((line) => line.trimStart())
    .filter((line) => line.startsWith('- text '))
}

describe('an element that carries a password token', () => {
  for (const [shape, html, typed] of [
    ['a custom element whose host', HOSTED_FIELD_PAGE, HOST_PW],
    ['a plain wrapper that', WRAPPED_FIELD_PAGE, WRAPPER_PW],
  ] as const) {
    it(`${shape} carries the token keeps the label, the help line and the error line under it in the tree, and the field's line says only that it holds a value`, async () => {
      const observation = await observeTypedInto(html, { '#pw': typed })
      const { state } = observation

      expect(textLines(state.tree)).toEqual(
        expect.arrayContaining([
          '- text "Password"',
          '- text "At least 8 characters"',
          '- text "Password is too short"',
        ]),
      )
      expect(afterHead(state.tree, 'textbox', 'Password')).toMatch(
        /^( \[focused\])? value: withheld, holds a value$/,
      )
      expect(JSON.stringify(observation)).not.toContain(typed)
    })
  }

  it('what is typed into an editable element that carries the token and no role is in no string of the observation', async () => {
    const observation = await observeTypedInto(EDITABLE_PAGE, { '#editable': EDITABLE_PW })

    expect(textLines(observation.state.tree)).toEqual(['- text "Before"'])
    expect(JSON.stringify(observation)).not.toContain(EDITABLE_PW)
  })

  it('a checkbox that carries the token prints no withheld value, and the button and the text line that hold its default value print whole', async () => {
    const { state } = await observeTypedInto(
      page(`
        <label><input type="checkbox" autocomplete="new-password"> Remember me</label>
        <button type="button">Turn on</button><p>on</p>`),
      {},
    )

    expect(afterHead(state.tree, 'checkbox', 'Remember me')).toBe(' [unchecked]')
    expect(afterHead(state.tree, 'button', 'Turn on')).toBe('')
    expect(textLines(state.tree)).toContain('- text "on"')
  })
})

const LABELLED_PW = 'made-up-labelled-pw-44'

// A button labelled by a password field with aria-labelledby, and one labelled by itself and the
// field: Playwright names each with what the field holds.
const LABELLED_THROUGH_FIELD_PAGE = page(`
  <input id="pw" type="password" aria-label="Password">
  <button type="button" id="go" aria-labelledby="pw">Go</button>
  <button type="button" id="show" aria-labelledby="show pw">Show</button>`)

describe('a control labelled through a password field', () => {
  it('a button labelled by the field is named by its own text, one labelled by itself and the field by its name without the value, and the password is in no string of the observation', async () => {
    const observation = await observeTypedInto(LABELLED_THROUGH_FIELD_PAGE, {
      '#pw': LABELLED_PW,
    })
    const { state } = observation

    const buttons = state.elements.filter((element) => element.role === 'button')
    expect(buttons.map((element) => element.name)).toEqual(['Go', 'Show'])
    expect(afterHead(state.tree, 'textbox', 'Password')).toMatch(/ value: withheld, holds a value$/)
    expect(JSON.stringify(observation)).not.toContain(LABELLED_PW)
  })
})

const SEARCH_WORD = 'made-up-search-word-57'
const SWITCHED_PW = 'made-up-switched-pw-58'

// A search box that carries a password token, as a page does to turn a browser's autofill off,
// on a page whose heading, link, buttons and paragraph hold the word it holds.
const TOKEN_SEARCH_PAGE = page(`
  <input id="search" type="text" aria-label="Search" autocomplete="new-password">
  <h1>Results for ${SEARCH_WORD}</h1>
  <a href="#running">Running ${SEARCH_WORD}</a>
  <button type="button">Add ${SEARCH_WORD}</button>
  <button type="button">Save ${SEARCH_WORD}</button>
  <p>${SEARCH_WORD}</p>`)

// A password field with a token, and a button labelled by itself and the field whose click
// switches the field to a text input.
const SHOW_PASSWORD_PAGE = page(`
  <input id="pw" type="password" aria-label="Password" autocomplete="current-password">
  <button type="button" id="show" aria-labelledby="show pw" onclick="document.getElementById('pw').type = 'text'">Show</button>`)

describe('a field that is a password field by its token alone', () => {
  it('a search box that carries the token keeps its own value withheld, and the heading, the link, the buttons and the text line that hold its word print whole', async () => {
    const { state } = await observeTypedInto(TOKEN_SEARCH_PAGE, { '#search': SEARCH_WORD })

    expect(state.elements.map(({ role, name }) => ({ role, name }))).toEqual(
      expect.arrayContaining([
        { role: 'heading', name: `Results for ${SEARCH_WORD}` },
        { role: 'link', name: `Running ${SEARCH_WORD}` },
        { role: 'button', name: `Add ${SEARCH_WORD}` },
        { role: 'button', name: `Save ${SEARCH_WORD}` },
      ]),
    )
    expect(textLines(state.tree)).toContain(`- text "${SEARCH_WORD}"`)
    expect(afterHead(state.tree, 'textbox', 'Search')).toMatch(/ value: withheld, holds a value$/)
  })

  it('a password field switched to a text input that keeps its token still reads withheld on its own line, and the button labelled through it is named with what it holds while it is shown', async () => {
    const created = await openPage(SHOW_PASSWORD_PAGE)
    const session = createCtrlSession(created)
    const opened = created.getPage()!
    await opened.fill('#pw', SWITCHED_PW)
    const hidden = await session.observe()
    await opened.click('#show')
    const shown = await session.observe()

    expect(onlyOf(hidden.state.elements, 'button').name).toBe('Show')
    expect(onlyOf(shown.state.elements, 'button').name).toBe(`Show ${SWITCHED_PW}`)
    expect(afterHead(shown.state.tree, 'textbox', 'Password')).toMatch(
      / value: withheld, holds a value$/,
    )
  })
})

const WRAPPED_PW = 'made-up-wrapped-pw-45'
const NAMED_PW = 'made-up-named-through-pw-46'
const NO_REF_PW = 'made-up-no-ref-pw-47'
const FORM_PW = 'made-up-form-pw-48'
const DEFAULT_ATTRIBUTE = 'made-up-default-pw-49'
const SHADOW_PW = 'made-up-shadow-pw-50'
const FRAME_PW = 'made-up-frame-pw-51'
const FRAME_PIN = 'made-up-frame-pin-52'
const LOGIN_PW = 'made-up-login-pw-53'
const PRINTED_PW = 'made-up-printed-pw-54'
const SAME_PW = 'made-up-same-pw-55'
const ONE_CHARACTER_PW = 'a'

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

// A box of no size at the top left corner of the page, which the page read matches to no node.
const ZERO_BOX_AT_THE_ORIGIN =
  'position:absolute;left:0;top:0;width:0;height:0;border:0;padding:0;margin:0'

// A field with no box is never visible to Playwright, so it is typed into with the checks skipped.
const typeIntoZeroBox = (value: string) => (opened: Page) =>
  opened.locator('#pw').fill(value, { force: true })

// A password input that carries a role, drawn tightly inside a wrapper whose tag gives that role
// and which has no node of its own in the snapshot: the role, the name the input's own label gives
// it, the wrapper, and the page's body.
const WRAPPED_FIELDS = [
  [
    'gridcell',
    '',
    'a table cell with no padding',
    '<table role="presentation" style="border-collapse:collapse"><tr><td style="padding:0">' +
      '<input id="pw" type="password" role="gridcell" style="display:block"></td></tr></table>',
  ],
  [
    'region',
    'Reg',
    'a flex section',
    '<section style="display:flex">' +
      '<input id="pw" type="password" role="region" aria-label="Reg" style="flex:1"></section>',
  ],
  [
    'link',
    '',
    'an inline-flex link with no address',
    '<a style="display:inline-flex"><input id="pw" type="password" role="link"></a>',
  ],
  [
    'button',
    '',
    'a summary outside details',
    '<summary style="display:flex">' +
      '<input id="pw" type="password" role="button" style="flex:1"></summary>',
  ],
] as const

describe("a password field under a wrapper's box", () => {
  for (const [role, name, wrapper, body] of WRAPPED_FIELDS) {
    it(`a password input with the ${role} role drawn tightly inside ${wrapper} is not named after its password, its line says only that it holds a value, and the password is in no string of the observation`, async () => {
      const observation = await observeTypedInto(page(body), { '#pw': WRAPPED_PW })
      const { state } = observation

      expect(onlyOf(state.elements, role).name).toBe(name)
      const line =
        name === '' ? afterUnnamedHead(state.tree, role) : afterHead(state.tree, role, name)
      expect(line).toMatch(/ value: withheld, holds a value$/)
      expect(JSON.stringify(observation)).not.toContain(WRAPPED_PW)
    })
  }
})

describe('another element named through a password field', () => {
  it('a checkbox whose label holds a password field between two words is named by the two words, and the password is in no string of the observation', async () => {
    const observation = await observeTypedInto(
      page(`
        <label for="cb">I agree <input id="pw" type="password"> here</label>
        <input type="checkbox" id="cb">`),
      { '#pw': NAMED_PW },
    )

    expect(onlyOf(observation.state.elements, 'checkbox').name).toBe('I agree here')
    expect(JSON.stringify(observation)).not.toContain(NAMED_PW)
  })

  it('a second password field labelled by the first is unnamed and reads withheld, empty, and the password is in no string of the observation', async () => {
    const observation = await observeTypedInto(
      page(`
        <input id="pw" type="password" aria-label="PW">
        <input id="second" type="password" aria-labelledby="pw">`),
      { '#pw': NAMED_PW },
    )
    const { state } = observation

    expect(state.elements.map(({ role, name }) => ({ role, name }))).toEqual([
      { role: 'textbox', name: 'PW' },
      { role: 'textbox', name: '' },
    ])
    expect(afterUnnamedHead(state.tree, 'textbox')).toBe(' value: withheld, empty')
    expect(JSON.stringify(observation)).not.toContain(NAMED_PW)
  })

  it('a group the reader drops, labelled by a word and a password field, still prints its word as a text line, and no text line holds the password', async () => {
    const observation = await observeTypedInto(
      page(`
        <span id="lbl">Secret</span><input id="pw" type="password" aria-label="PW">
        <div role="group" aria-labelledby="lbl pw"><button type="button">Go</button></div>`),
      { '#pw': NAMED_PW },
    )
    const { state } = observation

    expect(textLines(state.tree)).toEqual(['- text "Secret"', '- text "Secret"'])
    expect(state.textRuns?.map((run) => run.text)).toEqual(['Secret', 'Secret'])
    expect(JSON.stringify(observation)).not.toContain(NAMED_PW)
  })

  it('in a table row, a button labelled by itself and a password field is named by its own text, and neither it, its cell nor its row holds the password', async () => {
    const observation = await observeTypedInto(
      page(`
        <table><tr>
          <td><input id="pw" type="password" aria-label="Password"></td>
          <td><button type="button" id="show" aria-labelledby="show pw">Show</button></td>
        </tr></table>`),
      { '#pw': NAMED_PW },
    )
    const { state } = observation

    expect(state.elements.map(({ role, name }) => ({ role, name }))).toEqual([
      { role: 'row', name: 'Password Show' },
      { role: 'cell', name: 'Password' },
      { role: 'textbox', name: 'Password' },
      { role: 'cell', name: 'Show' },
      { role: 'button', name: 'Show' },
    ])
    expect(JSON.stringify(observation)).not.toContain(NAMED_PW)
  })

  it('a button labelled by a block that holds a word, a password field and another word is named by the two words, and the password is in no string of the observation', async () => {
    const observation = await observeTypedInto(
      page(`
        <div id="lbl">PIN <input id="pw" type="password"> code</div>
        <button type="button" aria-labelledby="lbl">x</button>`),
      { '#pw': NAMED_PW },
    )

    expect(onlyOf(observation.state.elements, 'button').name).toBe('PIN code')
    expect(JSON.stringify(observation)).not.toContain(NAMED_PW)
  })
})

describe('a name from content where a ref is missing', () => {
  it('in a table that takes no pointer input, neither the row nor the cell that holds a password field is named after it, and the password is in no string of the observation', async () => {
    const observation = await observeTypedInto(
      page(`
        <table style="pointer-events: none"><tr>
          <td>Password</td><td><input id="pw" type="password"></td>
        </tr></table>`),
      { '#pw': NO_REF_PW },
    )
    const { state } = observation

    expect(state.elements.map(({ role, name, noRef }) => ({ role, name, noRef }))).toEqual([
      { role: 'row', name: 'Password', noRef: 'no-pointer-input' },
      { role: 'cell', name: 'Password', noRef: 'no-pointer-input' },
      { role: 'cell', name: '', noRef: 'no-pointer-input' },
      { role: 'textbox', name: '', noRef: 'no-pointer-input' },
    ])
    expect(JSON.stringify(observation)).not.toContain(NO_REF_PW)
  })

  it('a button that takes no pointer input and holds a password field is named by its own text, printed once, and the password is in no string of the observation', async () => {
    const observation = await observeTypedInto(
      page(`
        <button type="button" style="pointer-events: none">
          Unlock <input id="pw" type="password"></button>`),
      { '#pw': NO_REF_PW },
    )
    const { state } = observation

    expect(onlyOf(state.elements, 'button')).toMatchObject({
      name: 'Unlock',
      noRef: 'no-pointer-input',
    })
    expect(state.tree.split('Unlock')).toHaveLength(2)
    expect(JSON.stringify(observation)).not.toContain(NO_REF_PW)
  })

  it('a heading-role password input with a zero box at the top left corner of the page is unnamed, and the password is in no string of the observation', async () => {
    const observation = await observeAfter(
      page(`
        <p>Before</p>
        <input id="pw" type="password" role="heading" style="${ZERO_BOX_AT_THE_ORIGIN}">`),
      typeIntoZeroBox(NO_REF_PW),
    )

    expect(onlyOf(observation.state.elements, 'heading')).toMatchObject({
      name: '',
      noRef: 'zero-size',
    })
    expect(JSON.stringify(observation)).not.toContain(NO_REF_PW)
  })
})

const TIGHT_LABEL_PAGE = page(`
  <label for="cb">I agree<input id="pw" type="password" style="all: unset; display: inline">here</label>
  <input type="checkbox" id="cb">`)

describe("the forms of a password field's value", () => {
  it('a heading-role password input with content after it and a zero box at the top left corner of the page is named by that content alone, and the password is in no string of the observation', async () => {
    const observation = await observeAfter(
      page(`
        <style>#pw::after { content: "*" }</style>
        <p>Before</p>
        <input id="pw" type="password" role="heading" style="${ZERO_BOX_AT_THE_ORIGIN}">`),
      typeIntoZeroBox(FORM_PW),
    )

    expect(onlyOf(observation.state.elements, 'heading').name).toBe('*')
    expect(JSON.stringify(observation)).not.toContain(FORM_PW)
  })

  it('a password field that joins its neighbours with no space, inside the label of a checkbox, is in no string of the observation, and the checkbox is named as it is with the field empty', async () => {
    const created = await openPage(TIGHT_LABEL_PAGE)
    const session = createCtrlSession(created)
    const empty = await session.observe()
    await created.getPage()!.fill('#pw', FORM_PW)
    const observation = await session.observe()

    expect(onlyOf(empty.state.elements, 'checkbox').name).toBe('I agreehere')
    expect(onlyOf(observation.state.elements, 'checkbox').name).toBe('I agreehere')
    expect(JSON.stringify(observation)).not.toContain(FORM_PW)
  })

  it('a spinbutton-role password input whose value attribute differs from what is typed puts neither string into the button it labels or anywhere in the observation', async () => {
    const observation = await observeTypedInto(
      page(`
        <input id="pw" type="password" role="spinbutton" aria-label="PIN" value="${DEFAULT_ATTRIBUTE}">
        <button type="button" aria-labelledby="pw">Go</button>`),
      { '#pw': FORM_PW },
    )
    const serialized = JSON.stringify(observation)

    expect(onlyOf(observation.state.elements, 'button').name).toBe('Go')
    expect(serialized).not.toContain(FORM_PW)
    expect(serialized).not.toContain(DEFAULT_ATTRIBUTE)
  })
})

// A document whose body takes no pointer input, so none of its nodes has a native ref.
const NO_POINTER_INPUT_FRAME = `<!doctype html><html><head><meta charset="utf-8"></head><body style="pointer-events: none">
  <input id="pw" type="password" role="heading">
  <input id="pin" type="password" aria-label="PIN">
  <button type="button" aria-labelledby="pin">Go</button>
</body></html>`

describe('a password field in a shadow root and in a frame', () => {
  it('a password field in an open shadow root that labels a button there is in no string of the observation', async () => {
    const observation = await observeTypedInto(
      page(`
        <x-login></x-login>
        <script>
          customElements.define('x-login', class extends HTMLElement {
            connectedCallback() {
              this.attachShadow({ mode: 'open' }).innerHTML =
                '<input id="pw" type="password" aria-label="PW">' +
                '<button type="button" aria-labelledby="pw">Go</button>'
            }
          })
        </script>`),
      { '#pw': SHADOW_PW },
    )

    expect(onlyOf(observation.state.elements, 'button').name).toBe('Go')
    expect(JSON.stringify(observation)).not.toContain(SHADOW_PW)
  })

  it('a password field in an iframe that labels a button there is in no string of the observation', async () => {
    const frame = page(`
      <input id="pw" type="password" aria-label="PW">
      <button type="button" aria-labelledby="pw">Go</button>`)
    const observation = await observeAfter(
      page(`<iframe srcdoc="${srcdoc(frame)}"></iframe>`),
      (opened) => opened.frameLocator('iframe').locator('#pw').fill(FRAME_PW),
    )

    expect(onlyOf(observation.state.elements, 'button').name).toBe('Go')
    expect(JSON.stringify(observation)).not.toContain(FRAME_PW)
  })

  it('in an iframe whose body takes no pointer input, a heading-role password input and a password field a button is labelled through each read withheld, holds a value, the button is named by its own text, and neither password is in a string of the observation', async () => {
    const observation = await observeAfter(
      page(`<iframe srcdoc="${srcdoc(NO_POINTER_INPUT_FRAME)}"></iframe>`),
      async (opened) => {
        const inside = opened.frameLocator('iframe')
        await inside.locator('#pw').fill(FRAME_PW)
        await inside.locator('#pin').fill(FRAME_PIN)
      },
    )
    const { state } = observation

    expect(afterUnnamedHead(state.tree, 'heading')).toMatch(/ value: withheld, holds a value$/)
    expect(afterHead(state.tree, 'textbox', 'PIN')).toMatch(/ value: withheld, holds a value$/)
    expect(onlyOf(state.elements, 'button')).toMatchObject({
      name: 'Go',
      noRef: 'no-pointer-input',
    })
    const serialized = JSON.stringify(observation)
    expect(serialized).not.toContain(FRAME_PW)
    expect(serialized).not.toContain(FRAME_PIN)
  })
})

const OUTSIDE_BODY_PW = 'made-up-outside-body-pw-59'
const MOVED_PW = 'made-up-moved-pw-60'
const MOVED_PIN = 'made-up-moved-pin-61'
const OWNING_PW = 'made-up-owning-pw-62'
const OWNED_HINT = 'made-up owned hint 63'
const SLOTTED_PW = 'made-up-slotted-pw-68'

// A frame whose own script appends a password input to its document element, outside its body,
// and whose button is labelled by itself and that field.
const OUTSIDE_BODY_FRAME = page(`
  <p>Unlock the vault</p>
  <button type="button" id="show" aria-labelledby="show pw">Show</button>
  <script>
    const field = document.createElement('input')
    field.type = 'password'
    field.id = 'pw'
    document.documentElement.appendChild(field)
  </script>`)

// A frame with a place for a field, a button labelled by itself and that field, and a checkbox
// whose label holds a place for another field between two words.
const FRAME_WITH_PLACES = page(`
  <div id="field-place"></div>
  <button type="button" id="show" aria-labelledby="show pw">Show</button>
  <label for="cb">Remember <span id="pin-place"></span> PIN</label><input type="checkbox" id="cb">`)

// Once the frame's document has loaded, the host page moves two password inputs it made with its
// own document into the frame's places. The host keeps the fields it made, as a page's own code
// does: a script object nothing holds can be collected and made again in the frame, as an instance
// of the frame's own classes.
const HOST_THAT_MOVES_FIELDS = page(`
  <iframe title="Moved" srcdoc="${srcdoc(FRAME_WITH_PLACES)}"></iframe>
  <script>
    const made = []
    document.querySelector('iframe').addEventListener('load', (event) => {
      const inner = event.target.contentDocument
      if (inner.getElementById('field-place') === null || inner.getElementById('pw')) return
      const field = document.createElement('input')
      field.type = 'password'
      field.id = 'pw'
      field.setAttribute('aria-label', 'Password')
      const pin = document.createElement('input')
      pin.type = 'password'
      pin.id = 'pin'
      made.push(field, pin)
      inner.getElementById('field-place').appendChild(field)
      inner.getElementById('pin-place').appendChild(pin)
    })
  </script>`)

// A password input with a role that is no field's, at the zero box at the page's origin, which owns
// a hint through aria-owns.
const owningField = (role: string) => page(`
  <input id="pw" type="password" role="${role}" aria-owns="hint" style="${ZERO_BOX_AT_THE_ORIGIN}">
  <span id="hint">${OWNED_HINT}</span>`)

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

describe('a password field outside the body, made in another document, or one that owns text', () => {
  it('a button in an iframe labelled through a password input a script appended to the document element is named by its own text, and the password is in no string of the observation', async () => {
    const observation = await observeAfter(
      page(`<iframe title="Vault" srcdoc="${srcdoc(OUTSIDE_BODY_FRAME)}"></iframe>`),
      (opened) => opened.frameLocator('iframe').locator('#pw').fill(OUTSIDE_BODY_PW),
    )

    expect(onlyOf(observation.state.elements, 'button').name).toBe('Show')
    expect(JSON.stringify(observation)).not.toContain(OUTSIDE_BODY_PW)
  })

  it('password inputs the host page made with its own document and moved into its iframe read withheld, holds a value, the button and the checkbox named through them hold neither password, and neither is in a string of the observation', async () => {
    const observation = await observeAfter(HOST_THAT_MOVES_FIELDS, async (opened) => {
      const inside = opened.frameLocator('iframe')
      await inside.locator('#pw').fill(MOVED_PW)
      await inside.locator('#pin').fill(MOVED_PIN)
    })
    const { state } = observation

    expect(afterHead(state.tree, 'textbox', 'Password')).toMatch(/ value: withheld, holds a value$/)
    expect(afterUnnamedHead(state.tree, 'textbox')).toMatch(/ value: withheld, holds a value$/)
    expect(onlyOf(state.elements, 'button').name).toBe('Show')
    expect(onlyOf(state.elements, 'checkbox').name).toBe('Remember PIN')
    const serialized = JSON.stringify(observation)
    expect(serialized).not.toContain(MOVED_PW)
    expect(serialized).not.toContain(MOVED_PIN)
  })

  for (const role of ['heading', 'generic', 'region']) {
    it(`a ${role}-role password input with a zero box at the top left corner of the page that owns a hint through aria-owns puts its password in no string of the observation, and the hint still prints`, async () => {
      const observation = await observeAfter(owningField(role), typeIntoZeroBox(OWNING_PW))

      expect(JSON.stringify(observation)).not.toContain(OWNING_PW)
      expect(observation.state.tree).toContain(OWNED_HINT)
    })
  }

  it('a heading-role password input with a zero box at the top left corner of the page that owns a hint through aria-owns is named by the hint alone', async () => {
    const observation = await observeAfter(owningField('heading'), typeIntoZeroBox(OWNING_PW))

    expect(onlyOf(observation.state.elements, 'heading').name).toBe(OWNED_HINT)
    expect(JSON.stringify(observation)).not.toContain(OWNING_PW)
  })

  it('a password input the host page made with its own document, moved into its iframe and assigned to a slot there reads withheld, holds a value, and its password is in no string of the observation', async () => {
    const observation = await observeAfter(HOST_THAT_SLOTS_A_FIELD, (opened) =>
      opened.frameLocator('iframe').locator('#pw').fill(SLOTTED_PW),
    )

    expect(afterHead(observation.state.tree, 'textbox', 'Password')).toMatch(
      / value: withheld, holds a value$/,
    )
    expect(JSON.stringify(observation)).not.toContain(SLOTTED_PW)
  })
})

const CHILD_NODE_PW = 'made-up-child-node-pw-66'
const XHTML_PW = 'made-up-xhtml-pw-67'

// A heading-role password input at the zero box at the page's origin, to which a script appends a
// text node.
const HEADING_WITH_TEXT_NODE = page(`
  <p>Before</p>
  <input id="pw" type="password" role="heading" style="${ZERO_BOX_AT_THE_ORIGIN}">
  <script>document.getElementById('pw').append('Hint words')</script>`)

// The same field in a document served as XHTML, whose parser keeps the words written inside the
// input, opened from a data address so no network is needed.
const XHTML_WITH_WORDS_IN_THE_INPUT = `data:application/xhtml+xml;charset=utf-8,${encodeURIComponent(`<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Sign in</title></head><body><main>
  <p>Before</p>
  <input id="pw" type="password" role="heading" style="${ZERO_BOX_AT_THE_ORIGIN}">Hint words</input>
</main></body></html>`)}`

describe('a password input that holds a text node', () => {
  it("a heading-role password input with a zero box at the top left corner of the page that holds a text node a script appended is named by the node's words alone, and its password is in no string of the observation", async () => {
    const observation = await observeAfter(HEADING_WITH_TEXT_NODE, typeIntoZeroBox(CHILD_NODE_PW))

    expect(onlyOf(observation.state.elements, 'heading').name).toBe('Hint words')
    expect(JSON.stringify(observation)).not.toContain(CHILD_NODE_PW)
  })

  it('the same field on a page served as XHTML, with the words written inside the input and no script, is named by those words alone, and its password is in no string of the observation', async () => {
    const observation = await observeAfter(page(''), async (opened) => {
      await opened.goto(XHTML_WITH_WORDS_IN_THE_INPUT)
      await typeIntoZeroBox(XHTML_PW)(opened)
    })

    expect(onlyOf(observation.state.elements, 'heading').name).toBe('Hint words')
    expect(JSON.stringify(observation)).not.toContain(XHTML_PW)
  })
})

const LOGIN_PAGE = page(`
  <h1>Sign in</h1>
  <form>
    <label>Email <input type="email" value="ada@example.test"></label>
    <label>Password <input id="pw" type="password"></label>
    <a href="#reset">Forgot password?</a>
    <button type="button">Sign in</button>
  </form>`)

describe('a plain login form', () => {
  it("reads the same with its password field empty and filled, but for what the field's line says it holds", async () => {
    const created = await openPage(LOGIN_PAGE)
    const session = createCtrlSession(created)
    const empty = (await session.observe()).state.tree.split('\n')
    const opened = created.getPage()!
    await opened.fill('#pw', LOGIN_PW)
    await opened.locator('#pw').blur()
    const observation = await session.observe()
    const { tree } = observation.state
    const filled = tree.split('\n')

    expect(textLines(tree)).toEqual(['- text "Email"', '- text "Password"'])
    expect(filled.find((line) => line.startsWith('- link "Forgot password?" '))).toMatch(
      / url: "#reset"$/,
    )
    expect(afterHead(tree, 'button', 'Sign in')).toBe('')
    const field = empty.findIndex((line) => line.trimStart().startsWith('- textbox "Password"'))
    expect(empty[field]).toMatch(/ value: withheld, empty$/)
    expect(filled[field]).toBe(empty[field]!.replace(/ empty$/, ' holds a value'))
    expect(filled.filter((_, i) => i !== field)).toEqual(empty.filter((_, i) => i !== field))
    expect(JSON.stringify(observation)).not.toContain(LOGIN_PW)
  })
})

describe('a page that prints what a password field holds', () => {
  it('while a field holds the string the page prints, a longer text line that holds it stays, a text line that is exactly it is not printed, and a button named exactly it is unnamed', async () => {
    const observation = await observeTypedInto(
      page(`
        <p>Demo password: ${PRINTED_PW}</p>
        <p>${PRINTED_PW}</p>
        <label>Password <input id="pw" type="password"></label>
        <button type="button">${PRINTED_PW}</button>`),
      { '#pw': PRINTED_PW },
    )
    const { state } = observation

    expect(textLines(state.tree)).toEqual([
      `- text "Demo password: ${PRINTED_PW}"`,
      '- text "Password"',
    ])
    expect(onlyOf(state.elements, 'button').name).toBe('')
  })

  it('with the one-character password a, a hint line and an error line that hold the letter print whole, and the heading loses only its word a', async () => {
    const observation = await observeTypedInto(
      page(`
        <h1>Create a new account</h1>
        <label for="pw">Password</label> <input id="pw" type="password">
        <p>At least 8 characters, and a number.</p>
        <p role="alert">Password is too short</p>
        <button type="button">Create account</button>`),
      { '#pw': ONE_CHARACTER_PW },
    )
    const { state } = observation

    expect(textLines(state.tree)).toEqual([
      '- text "Password"',
      '- text "At least 8 characters, and a number."',
      '- text "Password is too short"',
    ])
    expect(state.elements.map(({ role, name }) => ({ role, name }))).toEqual([
      { role: 'heading', name: 'Create new account' },
      { role: 'textbox', name: 'Password' },
      { role: 'button', name: 'Create account' },
    ])
  })

  it('a text input that holds the same string as a password field prints it as its own value', async () => {
    const { state } = await observeTypedInto(
      page(`
        <input id="pw" type="password" aria-label="Password">
        <input id="copy" type="text" aria-label="Copy">`),
      { '#pw': SAME_PW, '#copy': SAME_PW },
    )

    expect(afterHead(state.tree, 'textbox', 'Password')).toMatch(/ value: withheld, holds a value$/)
    expect(afterHead(state.tree, 'textbox', 'Copy')).toMatch(new RegExp(` value: "${SAME_PW}"$`))
    expect(one(state.elements, 'textbox', 'Copy').value).toBe(SAME_PW)
  })
})
