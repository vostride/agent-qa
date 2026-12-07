import { afterEach, describe, expect, it } from 'vitest'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import type { CtrlDispatchResult, CtrlSession } from '@vostride/agent-qa-ctrl'
import type { Action } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'

// Every click and change on the page is logged as `<event>:<id>`.
const LOG_EVENTS = `<script>
  window.__events = []
  for (const type of ['click', 'change']) {
    document.addEventListener(type, (event) => {
      window.__events.push(type + ':' + event.target.id)
    }, true)
  }
</script>`

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

interface OpenPage {
  session: CtrlSession
  events: () => Promise<string[]>
  dispatch: (
    role: string,
    name: string,
    action: Record<string, unknown>,
  ) => Promise<CtrlDispatchResult>
}

async function open(body: string): Promise<OpenPage> {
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
  const head = '<!doctype html><html><head><meta charset="utf-8"></head>'
  await page.setContent(`${head}<body>${body}${LOG_EVENTS}</body></html>`)
  const session = createCtrlSession(created)
  return {
    session,
    events: () =>
      page.evaluate(() => (globalThis as unknown as { __events: string[] }).__events),
    async dispatch(role, name, action) {
      const { state: screen } = await session.observe()
      const element = screen.elements.find((e) => e.role === role && e.name === name)
      if (element === undefined) throw new Error(`no ${role} "${name}" in the observation`)
      return session.dispatch({ ...action, ref: element.ref } as Action, {
        decidedBy: 'caller',
        screen,
      })
    },
  }
}

function noopOf(result: CtrlDispatchResult): unknown {
  return result.result.metadata?.idempotentNoop
}

describe('a web click that asks for a state, on a real page', () => {
  it('a native box that is not ticked is skipped under unchecked and names checked', async () => {
    const page = await open('<label><input type="checkbox" id="news"> News</label>')

    const result = await page.dispatch('checkbox', 'News', {
      type: 'click',
      desiredState: 'unchecked',
    })

    expect(result.status).toBe('no-op')
    expect(noopOf(result)).toEqual({
      currentState: 'unchecked',
      property: 'checked',
      inputSent: false,
    })
    expect(await page.events()).toEqual([])
  })

  it('an expanded section is skipped under expanded and a collapsed one under collapsed, each naming expanded', async () => {
    const page = await open(`
      <button id="open" aria-expanded="true">Shipping</button>
      <button id="shut" aria-expanded="false">Returns</button>`)

    const expanded = await page.dispatch('button', 'Shipping', {
      type: 'click',
      desiredState: 'expanded',
    })
    const collapsed = await page.dispatch('button', 'Returns', {
      type: 'click',
      desiredState: 'collapsed',
    })

    expect([expanded.status, collapsed.status]).toEqual(['no-op', 'no-op'])
    expect(noopOf(expanded)).toEqual({
      currentState: 'expanded',
      property: 'expanded',
      inputSent: false,
    })
    expect(noopOf(collapsed)).toEqual({
      currentState: 'collapsed',
      property: 'expanded',
      inputSent: false,
    })
    expect(await page.events()).toEqual([])
  })

  it('a disclosure with no aria-expanded is clicked, not skipped, under expanded', async () => {
    const page = await open('<button id="faq">Questions</button>')

    const result = await page.dispatch('button', 'Questions', {
      type: 'click',
      desiredState: 'expanded',
    })

    expect(result.status).not.toBe('no-op')
    expect(noopOf(result)).toBeUndefined()
    expect(await page.events()).toContain('click:faq')
  })

  it('a custom checkbox with no aria-checked and an indeterminate box are each clicked under checked', async () => {
    const page = await open(`
      <div role="checkbox" tabindex="0" id="custom">Custom terms</div>
      <label><input type="checkbox" id="half"> Some items</label>
      <script>document.getElementById('half').indeterminate = true</script>`)

    const custom = await page.dispatch('checkbox', 'Custom terms', {
      type: 'click',
      desiredState: 'checked',
    })
    const half = await page.dispatch('checkbox', 'Some items', {
      type: 'click',
      desiredState: 'checked',
    })

    expect([custom.status, half.status]).not.toContain('no-op')
    const events = await page.events()
    expect(events).toContain('click:custom')
    expect(events).toContain('click:half')
  })

  it('a native box not ticked that carries a stale aria-checked true prints no checked mark, and a click under checked is sent and ticks it', async () => {
    const page = await open(
      '<label><input type="checkbox" id="stale" aria-checked="true"> Stale</label>',
    )
    const { state } = await page.session.observe()
    const box = state.elements.find((e) => e.role === 'checkbox' && e.name === 'Stale')

    expect(box?.state.checked).toBe(false)
    const line = state.tree.split('\n').find((text) => text.includes('"Stale"'))
    expect(line).toBeDefined()
    expect(line).not.toContain('[checked]')

    const result = await page.dispatch('checkbox', 'Stale', {
      type: 'click',
      desiredState: 'checked',
    })

    expect(result.status).not.toBe('no-op')
    expect(noopOf(result)).toBeUndefined()
    expect(await page.events()).toContain('click:stale')
    const ticked = await adapter!.getPage()!.locator('#stale').isChecked()
    expect(ticked).toBe(true)
  })

  it('the summary of a closed details that says expanded reads collapsed, and a click under expanded is sent and opens it', async () => {
    const page = await open(`
      <details id="more"><summary role="button" id="toggle" aria-expanded="true">More</summary>
        <p>Body</p></details>`)
    const { state } = await page.session.observe()
    const summary = state.elements.find((e) => e.role === 'button' && e.name === 'More')

    expect(summary?.state.expanded).toBe(false)

    const result = await page.dispatch('button', 'More', {
      type: 'click',
      desiredState: 'expanded',
    })

    expect(result.status).not.toBe('no-op')
    expect(noopOf(result)).toBeUndefined()
    expect(await page.events()).toContain('click:toggle')
    expect(await adapter!.getPage()!.locator('#more').getAttribute('open')).not.toBeNull()
  })

  it('a pressed button is skipped under pressed and names pressed', async () => {
    const page = await open('<button id="bold" aria-pressed="true">Bold</button>')

    const result = await page.dispatch('button', 'Bold', { type: 'click', desiredState: 'pressed' })

    expect(result.status).toBe('no-op')
    expect(noopOf(result)).toEqual({
      currentState: 'pressed',
      property: 'pressed',
      inputSent: false,
    })
    expect(await page.events()).toEqual([])
  })

  it('a selected tab is skipped under selected and names selected', async () => {
    const page = await open(`
      <div role="tablist">
        <button role="tab" id="overview" aria-selected="true">Overview</button>
        <button role="tab" id="details" aria-selected="false">Details</button>
      </div>`)

    const result = await page.dispatch('tab', 'Overview', {
      type: 'click',
      desiredState: 'selected',
    })

    expect(result.status).toBe('no-op')
    expect(noopOf(result)).toEqual({
      currentState: 'selected',
      property: 'selected',
      inputSent: false,
    })
    expect(await page.events()).toEqual([])
  })

  it("a select is skipped on its chosen option's label and on its value attribute, naming value, and another value is sent", async () => {
    const page = await open(`
      <label>Country <select id="country">
        <option value="us">United States</option><option value="in" selected>India</option>
      </select></label>`)
    const chosen = { currentState: 'India', property: 'value', inputSent: false }

    const byLabel = await page.dispatch('combobox', 'Country', { type: 'select', value: 'India' })
    const byValue = await page.dispatch('combobox', 'Country', { type: 'select', value: 'in' })

    expect([byLabel.status, byValue.status]).toEqual(['no-op', 'no-op'])
    expect(noopOf(byLabel)).toEqual(chosen)
    expect(noopOf(byValue)).toEqual(chosen)
    expect(await page.events()).toEqual([])

    const other = await page.dispatch('combobox', 'Country', {
      type: 'select',
      value: 'United States',
    })

    expect(other.status).not.toBe('no-op')
    expect(await page.events()).toContain('change:country')
    const { state } = await page.session.observe()
    expect(state.elements.find((e) => e.name === 'Country')?.value).toBe('United States')
  })
})
