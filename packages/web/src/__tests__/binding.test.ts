// Every password and card number here is made up.

import { afterEach, describe, expect, it } from 'vitest'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import type { Action, ExecuteOptions, PlannerConfig } from '@vostride/agent-qa-runner'
import { asRef } from '@vostride/agent-qa-runner'
import { readBindingOutcomeMeta } from '@vostride/agent-qa-schema'
import type { BindingOutcome } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import type { SessionRefs } from '../session-refs.js'
import type { RefEntry } from '../types.js'
import {
  act,
  giveUp,
  refFor,
  runScriptedStep,
  scriptedPlanner,
  scriptedVerifier,
} from './fixtures/scripted-loop.js'

const LIMITS: PlannerConfig = { maxActions: 30, maxPlanningTurns: 30, previousStepCount: 0 }

const ADDRESSES_PAGE = `<!doctype html><html><head><script>window.__clicks = []</script></head><body>
  <ul id="addresses">
    <li id="elm">
      <p><strong>Work</strong></p>
      <p>7 Elm Street, Springfield</p>
      <button type="button" onclick="window.__clicks.push('7 Elm Street, Springfield')">Edit label</button>
    </li>
    <li>
      <p><strong>Home</strong></p>
      <p>1 Home Street, Springfield</p>
      <button type="button" onclick="window.__clicks.push('1 Home Street, Springfield')">Edit label</button>
    </li>
    <li>
      <p><strong>Old</strong></p>
      <p>9 Oak Road, Springfield</p>
      <button type="button" onclick="window.__clicks.push('9 Oak Road, Springfield')">Edit label</button>
    </li>
  </ul>
</body></html>`

const INVOICES_PAGE = `<!doctype html><html><head><script>window.__clicks = []</script></head><body>
  <a href="#invoice-947" onclick="window.__clicks.push('Invoice 947')">Invoice 947</a>
  <a href="#invoice-946" onclick="window.__clicks.push('Invoice 946')">Invoice 946</a>
</body></html>`

// The Elm row's own li moves to the end of its list: the same nodes, a new position.
const MOVE_ELM_TO_BOTTOM = `(() => {
  const elm = document.getElementById('elm')
  elm.parentElement.appendChild(elm)
})()`

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function open(html: string): Promise<WebPlatformAdapter> {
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

async function pageClicks(web: WebPlatformAdapter): Promise<string[]> {
  return web.getPage()!.evaluate(() => (globalThis as unknown as { __clicks: string[] }).__clicks)
}

function entryOf(web: WebPlatformAdapter, ref: string): RefEntry | undefined {
  return (web as unknown as { sessionRefs: SessionRefs }).sessionRefs.entryOf(ref)
}

const ARTICLE_INVOICES_PAGE = `<!doctype html><html><head><script>window.__clicks = []</script></head><body>
  <article>
    <p id="status">Status: 2 invoices due this week</p>
    <table>
      <tr onclick="window.__clicks.push('Invoice 947')"><td>Invoice 947</td><td><button type="button">Pay</button></td></tr>
      <tr onclick="window.__clicks.push('Invoice 946')"><td>Invoice 946</td><td><button type="button">Pay</button></td></tr>
    </table>
  </article>
</body></html>`

const CHANGE_ARTICLE_STATUS = `document.getElementById('status').textContent = 'Status: 1 invoice due today'`

// Runs a page script once, right before the first dispatch reaches the adapter.
function changingBeforeDispatch(web: WebPlatformAdapter, script: string): WebPlatformAdapter {
  let changed = false
  return new Proxy(web, {
    get(target, property) {
      if (property === 'execute') {
        return async (action: Action, options?: ExecuteOptions) => {
          if (!changed) {
            changed = true
            await target.getPage()!.evaluate(script)
          }
          return target.execute(action as never, options)
        }
      }
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value
    },
  })
}

// A list item holding a text input the page gave the gridcell role, and a button.
const GRIDCELL_ROW_PAGE = `<!doctype html><html><head><script>window.__clicks = []</script></head><body>
  <ul>
    <li><input type="text" role="gridcell" id="card" onclick="window.__clicks.push('cell')"><button type="button" onclick="window.__clicks.push('Go')">Go</button></li>
  </ul>
</body></html>`

const TYPED_CARD = 'made-up-card-4417'

const passes = scriptedVerifier(() => ({ pass: true, reason: 'the click landed' }))

describe('dispatch binds to the observed element', () => {
  it('a moved row is followed, never the row now at its old position', async () => {
    const web = await open(ADDRESSES_PAGE)
    const planner = scriptedPlanner([
      (screen) => act(
        {
          type: 'click',
          ref: refFor(screen, 'button', 'Edit label', 0),
          target: { role: 'button', name: 'Edit label', row: '7 Elm Street' },
        },
        true,
        'Edit the Elm Street label',
      ),
      () => giveUp('the Elm Street label could not be edited'),
    ])
    const run = await runScriptedStep({
      adapter: changingBeforeDispatch(web, MOVE_ELM_TO_BOTTOM),
      instruction: "Edit the label of the address '7 Elm Street'",
      planner,
      verifier: passes,
      plannerConfig: LIMITS,
    })

    expect(await pageClicks(web)).toEqual(['7 Elm Street, Springfield'])
    expect(planner.calls).toBe(1)
    expect(run.executed).toHaveLength(1)
    expect(run.result.status).toBe('passed')
  }, 90_000)

  it('the resolver defect: Invoice 946 beside Invoice 947 is clicked', async () => {
    const web = await open(INVOICES_PAGE)
    const planner = scriptedPlanner([
      (screen) => act(
        {
          type: 'click',
          ref: refFor(screen, 'link', 'Invoice 946'),
          target: { role: 'link', name: 'Invoice 946' },
        },
        true,
        'Open invoice 946',
      ),
      () => giveUp('invoice 946 could not be opened'),
    ])
    const run = await runScriptedStep({
      adapter: web,
      instruction: 'Open Invoice 946',
      planner,
      verifier: passes,
      plannerConfig: LIMITS,
    })

    expect(await pageClicks(web)).toEqual(['Invoice 946'])
    expect(run.executed).toHaveLength(1)
    expect(run.result.status).toBe('passed')
  }, 90_000)

  it('an unchanged page dispatches to the observed element', async () => {
    const web = await open(ADDRESSES_PAGE)
    const state = await web.observe()
    const ref = refFor(state, 'button', 'Edit label', 0)
    const entry = entryOf(web, ref) as Record<string, unknown> | undefined

    expect(entry).toBeDefined()
    expect(entry!['nativeRef']).toMatch(/^e\d+$/)
    expect(entry!['role']).toBe('button')
    expect(entry!['name']).toBe('Edit label')
    expect(entry!['rowText']).toBe('Work 7 Elm Street, Springfield Edit label')

    const result = await web.execute({ type: 'click', ref: asRef(ref) } as never)

    expect(result.success).toBe(true)
    expect(await pageClicks(web)).toEqual(['7 Elm Street, Springfield'])
  }, 60_000)

  it('a row inside an article whose status line changes between observe and dispatch is dispatched onto the same row', async () => {
    const web = await open(ARTICLE_INVOICES_PAGE)
    const state = await web.observe()
    const rows = state.elements.filter(
      (element) => element.role === 'row' && element.name.includes('Invoice 947'),
    )
    expect(rows).toHaveLength(1)
    const ref = rows[0].ref!
    expect(entryOf(web, ref)?.rowText).toContain('Invoice 947')

    await web.getPage()!.evaluate(CHANGE_ARTICLE_STATUS)
    const result = await web.execute({ type: 'click', ref: asRef(ref) } as never)

    expect(result.error).toBeUndefined()
    expect(readBindingOutcomeMeta(result)).toBeUndefined()
    expect(result.success).toBe(true)
    expect(await pageClicks(web)).toEqual(['Invoice 947'])
  }, 60_000)

  it('a click on a text input the page gave the gridcell role, holding a typed value, is dispatched', async () => {
    const web = await open(GRIDCELL_ROW_PAGE)
    await web.getPage()!.locator('#card').fill(TYPED_CARD)
    const state = await web.observe()
    const cell = state.elements.find((element) => element.role === 'gridcell')
    expect(cell?.ref).toBeDefined()

    const result = await web.execute({ type: 'click', ref: asRef(cell!.ref!) } as never)

    expect(result.error).toBeUndefined()
    expect(readBindingOutcomeMeta(result)).toBeUndefined()
    expect(result.success).toBe(true)
    expect(await pageClicks(web)).toEqual(['cell'])
  }, 60_000)

  it('a click on a button in the row of such an input is dispatched and reaches the page', async () => {
    const web = await open(GRIDCELL_ROW_PAGE)
    await web.getPage()!.locator('#card').fill(TYPED_CARD)
    const go = refFor(await web.observe(), 'button', 'Go')

    const result = await web.execute({ type: 'click', ref: asRef(go) } as never)

    expect(result.error).toBeUndefined()
    expect(readBindingOutcomeMeta(result)).toBeUndefined()
    expect(result.success).toBe(true)
    expect(await pageClicks(web)).toEqual(['Go'])
  }, 60_000)
})

// The address rows above a tall tail, so a scroll moves the page.
const TALL_ADDRESSES_PAGE = ADDRESSES_PAGE.replace(
  '</ul>',
  '</ul><div style="height: 3000px">Page tail</div>',
)

const frameButton = (name: string): string =>
  `<button type='button' onclick='parent.__clicks.push(&quot;${name}&quot;)'>${name}</button>`

const FRAMED_PAGE = `<!doctype html><html><head><script>window.__clicks = []</script></head><body>
  <button type="button" onclick="window.__clicks.push('Main')">Main action</button>
  <iframe id="payments" srcdoc="${frameButton('Approve')}${frameButton('Decline')}"></iframe>
</body></html>`

// The Elm and Oak rows trade their text; every li and button node stays where it was.
const SWAP_ELM_AND_OAK_TEXT = `(() => {
  const [elm, , oak] = document.querySelectorAll('#addresses > li')
  const elmTexts = elm.querySelectorAll('p')
  const oakTexts = oak.querySelectorAll('p')
  elmTexts.forEach((p, i) => {
    const text = p.innerHTML
    p.innerHTML = oakTexts[i].innerHTML
    oakTexts[i].innerHTML = text
  })
})()`

// Identical markup, new nodes.
const REWRITE_LIST = `(() => {
  const list = document.getElementById('addresses')
  list.innerHTML = list.innerHTML
})()`

const REMOVE_FRAME = `document.getElementById('payments').remove()`

const PUSH_STATE = `history.pushState({}, '', '#moved')`

function bindingOutcomeOf(
  result: { metadata?: Record<string, unknown> },
): BindingOutcome | undefined {
  return readBindingOutcomeMeta(result)?.outcome
}

async function clickAfter(
  web: WebPlatformAdapter,
  ref: string,
  change: (page: NonNullable<ReturnType<WebPlatformAdapter['getPage']>>) => Promise<unknown>,
) {
  await change(web.getPage()!)
  return web.execute({ type: 'click', ref: asRef(ref) } as never)
}

describe('binding outcomes when the page changes between observe and dispatch', () => {
  it('recycled: the Elm row text swapped under the same nodes is binding-changed', async () => {
    const web = await open(ADDRESSES_PAGE)
    const elm = refFor(await web.observe(), 'button', 'Edit label', 0)

    const result = await clickAfter(web, elm, (page) => page.evaluate(SWAP_ELM_AND_OAK_TEXT))

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/^binding-changed:/)
    expect(bindingOutcomeOf(result)).toBe('binding-changed')
    expect(readBindingOutcomeMeta(result)).toEqual({
      outcome: 'binding-changed',
      ref: elm,
      inputSent: false,
      rowText: { observed: 'Work 7 Elm Street, Springfield Edit label' },
    })
    expect(await pageClicks(web)).toEqual([])
  }, 60_000)

  it('replaced: the list rewritten with identical markup is binding-lost', async () => {
    const web = await open(ADDRESSES_PAGE)
    const elm = refFor(await web.observe(), 'button', 'Edit label', 0)

    const result = await clickAfter(web, elm, (page) => page.evaluate(REWRITE_LIST))

    expect(result.success).toBe(false)
    expect(bindingOutcomeOf(result)).toBe('binding-lost')
    expect(await pageClicks(web)).toEqual([])
  }, 60_000)

  it('frame detached: a button in a removed iframe is frame-detached', async () => {
    const web = await open(FRAMED_PAGE)
    const state = await web.observe()
    const approve = refFor(state, 'button', 'Approve')

    const result = await clickAfter(web, approve, (page) => page.evaluate(REMOVE_FRAME))

    expect(result.success).toBe(false)
    expect(bindingOutcomeOf(result)).toBe('frame-detached')
    expect(await pageClicks(web)).toEqual([])
  }, 60_000)

  it('pushState: a same-document URL change keeps the binding and the click lands', async () => {
    const web = await open(ADDRESSES_PAGE)
    const elm = refFor(await web.observe(), 'button', 'Edit label', 0)

    const result = await clickAfter(web, elm, (page) => page.evaluate(PUSH_STATE))

    expect(result.success).toBe(true)
    expect(bindingOutcomeOf(result)).toBeUndefined()
    expect(await pageClicks(web)).toEqual(['7 Elm Street, Springfield'])
  }, 60_000)

  it('a scroll compound keeps the binding', async () => {
    const web = await open(TALL_ADDRESSES_PAGE)
    const elm = refFor(await web.observe(), 'button', 'Edit label', 0)
    const page = web.getPage()!

    const scrolled = await web.execute({
      type: 'scroll',
      mode: 'direction',
      direction: 'down',
      amount: 'page',
      retryOpposite: false,
    } as never)
    expect(scrolled.success).toBe(true)
    expect(await page.evaluate(() => (globalThis as unknown as { scrollY: number }).scrollY))
      .toBeGreaterThan(0)
    expect(await pageClicks(web)).toEqual([])

    const result = await web.execute({ type: 'click', ref: asRef(elm) } as never)

    expect(result.success).toBe(true)
    expect(await pageClicks(web)).toEqual(['7 Elm Street, Springfield'])
  }, 60_000)

  it('a default-mode snapshot taken by someone else is repaired by the re-check', async () => {
    const web = await open(ADDRESSES_PAGE)
    const elm = refFor(await web.observe(), 'button', 'Edit label', 0)
    const nativeRef = entryOf(web, elm)!.nativeRef

    const result = await clickAfter(web, elm, async (page) => {
      await page.locator(':root').ariaSnapshot()
      expect(await page.getByRef(nativeRef).count()).toBe(0)
    })

    expect(result.success).toBe(true)
    expect(await pageClicks(web)).toEqual(['7 Elm Street, Springfield'])
  }, 60_000)
})

// A list item holding a password input the page gave the generic role, a line of text and a
// button. The role drops the input from the elements, so the row shows only the line and the button.
const GENERIC_PASSWORD_ROW_PAGE = `<!doctype html><html><head><script>window.__clicks = []</script></head><body>
  <ul>
    <li><input type="password" role="generic" id="pw"><span id="line">first</span> <button type="button" onclick="window.__clicks.push('Go')">Go</button></li>
  </ul>
</body></html>`

const ROW_PASSWORD = 'made-up-row-pw-58'

const CHANGE_LINE = `document.getElementById('line').textContent = 'second'`

async function openWithTypedPassword(): Promise<WebPlatformAdapter> {
  const web = await open(GENERIC_PASSWORD_ROW_PAGE)
  await web.getPage()!.locator('#pw').fill(ROW_PASSWORD)
  return web
}

describe('a row that holds a password input the page gave the generic role', () => {
  it('changed after the observation, a click in it is refused with the row as shown and no password in the result', async () => {
    const web = await openWithTypedPassword()
    const go = refFor(await web.observe(), 'button', 'Go')

    const result = await clickAfter(web, go, (page) => page.evaluate(CHANGE_LINE))

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/^binding-changed:/)
    expect(readBindingOutcomeMeta(result)).toEqual({
      outcome: 'binding-changed',
      ref: go,
      inputSent: false,
      rowText: { observed: 'first Go' },
    })
    expect(JSON.stringify(result).includes(ROW_PASSWORD)).toBe(false)
    expect(await pageClicks(web)).toEqual([])
  }, 60_000)

  it('changed after the observation, through the session, a click in it is a stale ref with no password in the dispatch, its fresh observation or its proposal', async () => {
    const web = await openWithTypedPassword()
    const session = createCtrlSession(web)
    const observation = await session.observe()
    const go = refFor(observation.state, 'button', 'Go')
    await web.getPage()!.evaluate(CHANGE_LINE)

    const dispatched = await session.dispatch({ type: 'click', ref: go } as Action, {
      decidedBy: 'caller',
      screen: observation.state,
    })

    expect(dispatched).toMatchObject({
      status: 'refused',
      reason: 'stale-ref',
      cause: 'binding-changed',
    })
    expect(readBindingOutcomeMeta(dispatched.result)?.rowText).toEqual({ observed: 'first Go' })
    const stale = 'staleBinding' in dispatched ? dispatched.staleBinding : undefined
    expect(stale?.observation.id).not.toBe(observation.id)
    expect(stale?.proposal).toBeDefined()
    expect(JSON.stringify(dispatched).includes(ROW_PASSWORD)).toBe(false)
    expect(await pageClicks(web)).toEqual([])
  }, 60_000)

  it('unchanged, a click on its button is dispatched and reaches the page', async () => {
    const web = await openWithTypedPassword()
    const go = refFor(await web.observe(), 'button', 'Go')

    const result = await web.execute({ type: 'click', ref: asRef(go) } as never)

    expect(result.error).toBeUndefined()
    expect(readBindingOutcomeMeta(result)).toBeUndefined()
    expect(result.success).toBe(true)
    expect(await pageClicks(web)).toEqual(['Go'])
  }, 60_000)
})

// A list item holding a plain password input, a button labelled through it with aria-labelledby
// and a second button. The labelled button's name holds what the field holds.
const LABELLED_THROUGH_PASSWORD_ROW_PAGE = `<!doctype html><html><head><script>window.__clicks = []</script></head><body>
  <ul>
    <li><input type="password" id="pw" aria-label="Password"><button type="button" id="show" aria-labelledby="show pw" onclick="window.__clicks.push('Show')">Show</button> <button type="button" onclick="window.__clicks.push('Go')">Go</button></li>
  </ul>
</body></html>`

const TYPED_PASSWORD = 'made-up-typed-pw-73'

const PASSWORD_FIELD_ROWS = [
  { page: GENERIC_PASSWORD_ROW_PAGE, shown: 'first Go' },
  { page: LABELLED_THROUGH_PASSWORD_ROW_PAGE, shown: 'Password Show Go' },
]

describe('a row whose password field is empty at the observation', () => {
  it('a password typed after the observation into a field of the row is in no string of the refusal of a click in that row, whose block holds the row as shown', async () => {
    const web = await open(GENERIC_PASSWORD_ROW_PAGE)
    for (const { page, shown } of PASSWORD_FIELD_ROWS) {
      await web.getPage()!.setContent(page)
      const go = refFor(await web.observe(), 'button', 'Go')

      const result = await clickAfter(web, go, (now) => now.locator('#pw').fill(TYPED_PASSWORD))

      expect(result.success).toBe(false)
      expect(result.error).toMatch(/^binding-changed:/)
      expect(readBindingOutcomeMeta(result)).toEqual({
        outcome: 'binding-changed',
        ref: go,
        inputSent: false,
        rowText: { observed: shown },
      })
      expect(JSON.stringify(result).includes(TYPED_PASSWORD)).toBe(false)
      expect(await pageClicks(web)).toEqual([])
    }
  }, 90_000)

  it('through the session, a password typed after the observation is in no string of the refusal of a click in its row, whose block holds the row as shown, nor in the whole dispatch where no button is labelled through the field', async () => {
    const web = await open(GENERIC_PASSWORD_ROW_PAGE)
    const session = createCtrlSession(web)
    const observation = await session.observe()
    const go = refFor(observation.state, 'button', 'Go')
    await web.getPage()!.locator('#pw').fill(TYPED_PASSWORD)

    const dispatched = await session.dispatch({ type: 'click', ref: go } as Action, {
      decidedBy: 'caller',
      screen: observation.state,
    })

    expect(dispatched).toMatchObject({
      status: 'refused',
      reason: 'stale-ref',
      cause: 'binding-changed',
    })
    expect(readBindingOutcomeMeta(dispatched.result)?.rowText).toEqual({ observed: 'first Go' })
    const stale = 'staleBinding' in dispatched ? dispatched.staleBinding : undefined
    expect(stale?.observation.id).not.toBe(observation.id)
    expect(stale?.proposal).toBeDefined()
    expect(JSON.stringify(dispatched).includes(TYPED_PASSWORD)).toBe(false)
    expect(await pageClicks(web)).toEqual([])

    // The row whose button is labelled through the field: the refusal holds the row as shown.
    await web.getPage()!.setContent(LABELLED_THROUGH_PASSWORD_ROW_PAGE)
    const labelled = await session.observe()
    const next = refFor(labelled.state, 'button', 'Go')
    await web.getPage()!.locator('#pw').fill(TYPED_PASSWORD)

    const refused = await session.dispatch({ type: 'click', ref: next } as Action, {
      decidedBy: 'caller',
      screen: labelled.state,
    })

    expect(refused).toMatchObject({
      status: 'refused',
      reason: 'stale-ref',
      cause: 'binding-changed',
    })
    expect(readBindingOutcomeMeta(refused.result)?.rowText).toEqual({
      observed: 'Password Show Go',
    })
    expect(JSON.stringify(refused.result).includes(TYPED_PASSWORD)).toBe(false)
    expect(await pageClicks(web)).toEqual([])
  }, 90_000)

  it('through the session, a password typed after the observation into a field a button is labelled through is in no string of the whole dispatch, its fresh observation and its proposal included, and the click in its row is refused as a changed binding', async () => {
    const web = await open(LABELLED_THROUGH_PASSWORD_ROW_PAGE)
    const session = createCtrlSession(web)
    const observation = await session.observe()
    const go = refFor(observation.state, 'button', 'Go')
    await web.getPage()!.locator('#pw').fill(TYPED_PASSWORD)

    const dispatched = await session.dispatch({ type: 'click', ref: go } as Action, {
      decidedBy: 'caller',
      screen: observation.state,
    })

    expect(dispatched).toMatchObject({
      status: 'refused',
      reason: 'stale-ref',
      cause: 'binding-changed',
    })
    const stale = 'staleBinding' in dispatched ? dispatched.staleBinding : undefined
    expect(stale?.observation.id).not.toBe(observation.id)
    const fresh = stale!.observation.state
    expect(fresh.elements.map(({ role, name }) => ({ role, name }))).toEqual([
      { role: 'listitem', name: '' },
      { role: 'textbox', name: 'Password' },
      { role: 'button', name: 'Show' },
      { role: 'button', name: 'Go' },
    ])
    expect(stale?.proposal).toEqual({
      kind: 'proposed',
      refs: { ref: refFor(fresh, 'button', 'Go') },
      rowsCompared: true,
    })
    expect(JSON.stringify(dispatched).includes(TYPED_PASSWORD)).toBe(false)
    expect(await pageClicks(web)).toEqual([])
  }, 60_000)
})

// A password input and a button labelled by it with aria-labelledby, whose name Playwright gives
// as what the field holds.
const LABELLED_BY_PASSWORD_PAGE = `<!doctype html><html><head><script>window.__clicks = []</script></head><body>
  <input type="password" id="pw" aria-label="Password">
  <button type="button" aria-labelledby="pw" onclick="window.__clicks.push('Go')">Go</button>
</body></html>`

describe('a control labelled through a password field', () => {
  it('a click on a button labelled by a password field that holds a value is dispatched and reaches the page', async () => {
    const web = await open(LABELLED_BY_PASSWORD_PAGE)
    await web.getPage()!.locator('#pw').fill(TYPED_PASSWORD)
    const state = await web.observe()
    const button = state.elements.find((element) => element.role === 'button')
    expect(button?.ref).toBeDefined()

    const result = await web.execute({ type: 'click', ref: asRef(button!.ref!) } as never)

    expect(result.error).toBeUndefined()
    expect(readBindingOutcomeMeta(result)).toBeUndefined()
    expect(result.success).toBe(true)
    expect(await pageClicks(web)).toEqual(['Go'])
  }, 60_000)
})

const FILLED_PASSWORD = 'made-up-filled-pw-74'

const clickPage = (body: string): string =>
  `<!doctype html><html><head><script>window.__clicks = []</script></head><body>${body}</body></html>`

// A table row holding a password field and a button labelled by itself and the field.
const LABELLED_IN_A_TABLE_ROW_PAGE = clickPage(`
  <table><tr>
    <td><input type="password" id="pw" aria-label="Password"></td>
    <td><button type="button" id="show" aria-labelledby="show pw" onclick="window.__clicks.push('Show')">Show</button></td>
  </tr></table>`)

// A password input the page gave the gridcell role, drawn tightly inside a table cell with no node
// of its own.
const TIGHT_GRIDCELL_PASSWORD_PAGE = clickPage(
  '<table role="presentation" style="border-collapse:collapse"><tr><td style="padding:0">' +
    '<input type="password" id="pw" role="gridcell" style="display:block" ' +
    `onclick="window.__clicks.push('field')"></td></tr></table>`,
)

// A checkbox whose label holds a password field, between two words or joined to them with no space.
const checkboxLabelledAround = (field: string): string =>
  clickPage(`
    <label for="cb">${field}</label>
    <input type="checkbox" id="cb" onclick="window.__clicks.push('checkbox')">`)

// A list row holding a checkbox whose label holds a password field joined to its neighbours with no
// space, and a button. The checkbox's shown name runs the two words together where the field was cut
// out; the row read without the page's facts runs each into the password instead.
const TIGHT_FIELD_ROW_PAGE = clickPage(`
  <ul>
    <li><label for="cb">I agree<input type="password" id="pw" style="all: unset; display: inline">here</label><input type="checkbox" id="cb"> <button type="button" onclick="window.__clicks.push('Go')">Go</button></li>
  </ul>`)

async function openFilled(html: string): Promise<WebPlatformAdapter> {
  const web = await open(html)
  await web.getPage()!.locator('#pw').fill(FILLED_PASSWORD)
  return web
}

function expectDispatched(result: Awaited<ReturnType<WebPlatformAdapter['execute']>>) {
  expect(result.error).toBeUndefined()
  expect(readBindingOutcomeMeta(result)).toBeUndefined()
  expect(result.success).toBe(true)
}

function textOf(state: Awaited<ReturnType<WebPlatformAdapter['observe']>>, role: string) {
  return state.elements.find((element) => element.role === role)?.text
}

describe('an action where a filled password field reaches a name or a row', () => {
  it('a click on a button labelled by itself and a password field, in a table row, with row words stated, is dispatched and reaches the page', async () => {
    const web = await openFilled(LABELLED_IN_A_TABLE_ROW_PAGE)
    const show = refFor(await web.observe(), 'button', 'Show')

    const result = await web.execute(
      { type: 'click', ref: asRef(show) } as never,
      { statedRowWords: { ref: 'Password Show' } },
    )

    expectDispatched(result)
    expect(await pageClicks(web)).toEqual(['Show'])
  }, 60_000)

  it('a click on a gridcell-role password input drawn tightly inside its table cell is dispatched', async () => {
    const web = await openFilled(TIGHT_GRIDCELL_PASSWORD_PAGE)
    const cell = (await web.observe()).elements.find((element) => element.role === 'gridcell')
    expect(cell?.ref).toBeDefined()

    const result = await web.execute({ type: 'click', ref: asRef(cell!.ref!) } as never)

    expectDispatched(result)
    expect(await pageClicks(web)).toEqual(['field'])
  }, 60_000)

  for (const [shape, field, name] of [
    [
      'a password field between two words',
      'I agree <input type="password" id="pw"> here',
      'I agree here',
    ],
    [
      'a password field joined to its neighbours with no space',
      'I agree<input type="password" id="pw" style="all: unset; display: inline">here',
      'I agreehere',
    ],
  ] as const) {
    it(`a click on a checkbox whose label holds ${shape} is dispatched`, async () => {
      const web = await openFilled(checkboxLabelledAround(field))
      const checkbox = refFor(await web.observe(), 'checkbox', name)

      const result = await web.execute({ type: 'click', ref: asRef(checkbox) } as never)

      expectDispatched(result)
      expect(await pageClicks(web)).toEqual(['checkbox'])
    }, 60_000)
  }

  it('a click on another button in a list row that holds a button labelled through a password field, with row words stated, is dispatched and reaches the page', async () => {
    const web = await openFilled(LABELLED_THROUGH_PASSWORD_ROW_PAGE)
    const go = refFor(await web.observe(), 'button', 'Go')

    const result = await web.execute(
      { type: 'click', ref: asRef(go) } as never,
      { statedRowWords: { ref: 'Password Show' } },
    )

    expectDispatched(result)
    expect(await pageClicks(web)).toEqual(['Go'])
  }, 60_000)

  it("a click in a row that holds a field joined to its neighbours with no space is refused as a changed binding when the stated row words are the checkbox's shown name, which the row read without the page's facts holds only run into the password, and nothing is clicked or holds the password", async () => {
    const web = await openFilled(TIGHT_FIELD_ROW_PAGE)
    const state = await web.observe()
    expect(textOf(state, 'listitem')).toBe('I agree here')
    const go = refFor(state, 'button', 'Go')

    const result = await web.execute(
      { type: 'click', ref: asRef(go) } as never,
      { statedRowWords: { ref: 'I agreehere' } },
    )

    expect(result.success).toBe(false)
    expect(result.error).toMatch(/^binding-changed:/)
    expect(readBindingOutcomeMeta(result)).toEqual({
      outcome: 'binding-changed',
      ref: go,
      inputSent: false,
      rowText: { observed: 'I agree here I agreehere Go' },
    })
    expect(await pageClicks(web)).toEqual([])
    expect(JSON.stringify(result)).not.toContain(FILLED_PASSWORD)
    expect(JSON.stringify(state)).not.toContain(FILLED_PASSWORD)
  }, 60_000)

  it("the same click, stated by the words of the row's text, is dispatched and reaches the page", async () => {
    const web = await openFilled(TIGHT_FIELD_ROW_PAGE)
    const go = refFor(await web.observe(), 'button', 'Go')

    const result = await web.execute(
      { type: 'click', ref: asRef(go) } as never,
      { statedRowWords: { ref: 'I agree here' } },
    )

    expectDispatched(result)
    expect(await pageClicks(web)).toEqual(['Go'])
  }, 60_000)
})
