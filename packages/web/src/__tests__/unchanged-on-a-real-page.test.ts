import { afterEach, describe, expect, it } from 'vitest'
import { createCtrlSession, type CtrlObservation, type CtrlSession } from '@vostride/agent-qa-ctrl'
import { WebPlatformAdapter } from '../adapter.js'
import { scrollShotPage } from '../page/__tests__/shot-page.js'
import { CHANGING_PAGE, FIXED_BUTTON_PAGE } from './fixtures/observation-pages.js'

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function openPage(html = CHANGING_PAGE, viewport?: { width: number; height: number }) {
  const web = new WebPlatformAdapter()
  try {
    await web.setup({ platform: 'web', browser: { name: 'chromium', headless: true, viewport } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  adapter = web
  await web.getPage()!.setContent(html)
  return { web, session: createCtrlSession(web) }
}

// Put focus on the target before the comparison, so the action changes only its intended fact.
async function focusedOn(name: string) {
  const { web, session } = await openPage()
  const { state } = await session.observe()
  const ref = state.elements.find((element) => element.name === name)?.ref
  if (!ref) throw new Error(`missing ref for ${name} in:\n${state.tree}`)
  const focus = await web.execute({ type: 'focus', ref })
  expect(focus.success).toBe(true)
  return { web, session, ref, before: await session.observe() }
}

async function expectRepeat(session: CtrlSession, previous: CtrlObservation) {
  const again = await session.observe()
  expect(again.unchanged).toBe(true)
  expect(again.sameAs).toBe(previous.id)
  expect(again.id).not.toBe(previous.id)
  expect(again.state.tree).toBe(previous.state.tree)
  expect(again.state.elements).toEqual(previous.state.elements)
}

async function expectChangeThenRepeat(session: CtrlSession, changed: CtrlObservation) {
  expect(changed.unchanged).toBe(false)
  expect(changed).not.toHaveProperty('sameAs')
  await expectRepeat(session, changed)
}

describe('the unchanged mark on a real page', () => {
  it('returns the whole tree with a new id and names the previous observation', async () => {
    const { session } = await openPage()
    const first = await session.observe()

    expect(first.unchanged).toBe(false)
    expect(first.state.tree).toContain('- textbox "City"')
    expect(first.state.tree).toContain('Awaiting review')
    await expectRepeat(session, first)
  })

  it('detects a field value alone changing', async () => {
    const { web, session, ref, before } = await focusedOn('City')
    const fill = await web.execute({
      type: 'fill',
      ref,
      text: 'Lyon',
      clearMode: 'replace',
      submit: false,
    })
    expect(fill.success).toBe(true)
    const after = await session.observe()

    expect(before.state.tree).toContain('value: ""')
    expect(after.state.tree).toBe(before.state.tree.replace('value: ""', 'value: "Lyon"'))
    expect(after.hash).toBe(before.hash)
    await expectChangeThenRepeat(session, after)
  })

  it('detects the page replacing only a paragraph of text', async () => {
    const { web, session, ref, before } = await focusedOn('Update status')
    const click = await web.execute({ type: 'click', ref })
    expect(click.success).toBe(true)
    const after = await session.observe()

    expect(before.state.tree).toContain('Awaiting review')
    expect(after.state.tree).toBe(before.state.tree.replace('Awaiting review', 'Ready to ship'))
    expect(after.hash).toBe(before.hash)
    await expectChangeThenRepeat(session, after)
  })

  it('detects a checkbox alone changing', async () => {
    const { web, session, ref, before } = await focusedOn('Gift wrap')
    const click = await web.execute({ type: 'click', ref })
    expect(click.success).toBe(true)
    const after = await session.observe()

    expect(before.state.tree).toContain('[unchecked]')
    expect(after.state.tree).toBe(before.state.tree.replace('[unchecked]', '[checked]'))
    expect(after.hash).toBe(before.hash)
    await expectChangeThenRepeat(session, after)
  })

  it('detects a second tab opening while the acting page stays the same', async () => {
    const { web, session, ref, before } = await focusedOn('Open receipt')
    const [receipt, click] = await Promise.all([
      web.getPage()!.context().waitForEvent('page'),
      web.execute({ type: 'click', ref }),
    ])
    expect(click.success).toBe(true)
    await receipt.waitForLoadState('load')
    const after = await session.observe()

    expect(before.state.tabs).toMatchObject([{ acting: true }])
    expect(after.state.tabs).toMatchObject([
      { acting: true },
      { acting: false, url: receipt.url() },
    ])
    expect(after.state.tree.split('\nTabs:')[0]).toBe(before.state.tree.split('\nTabs:')[0])
    expect(after.hash).toBe(before.hash)
    await expectChangeThenRepeat(session, after)
  })

  it('detects a scroll without a change to the page content', async () => {
    const { web, session } = await openPage()
    const before = await session.observe()
    const scroll = await web.execute({
      type: 'scroll',
      mode: 'direction',
      direction: 'down',
      amount: 'page',
      retryOpposite: false,
    })
    expect(scroll.success).toBe(true)
    const after = await session.observe()

    expect(after.state.metadata.scroll.offsetY).toBeGreaterThan(
      before.state.metadata.scroll.offsetY,
    )
    expect(after.state.tree).not.toBe(before.state.tree)
    expect(after.state.textRuns).toEqual(before.state.textRuns)
    await expectChangeThenRepeat(session, after)
  })

  it('detects a one-pixel scroll on a page whose only control is fixed', async () => {
    const { web, session } = await openPage(FIXED_BUTTON_PAGE, { width: 500, height: 500 })
    const before = await session.observe()
    await web.getPage()!.evaluate(scrollShotPage, 1)
    const after = await session.observe()

    expect(before.state.tree).toContain('- button "Save"')
    expect(before.state.metadata.scroll.offsetY).toBe(0)
    expect(after.state.metadata.scroll.offsetY).toBe(1)
    expect(after.hash).toBe(before.hash)
    expect(after.state.tree).toBe(before.state.tree)
    await expectChangeThenRepeat(session, after)
    expect(after.measured?.scrollY).toBe(1)
  })

  it('marks a page with a fixed control unchanged when it has not moved', async () => {
    const { session } = await openPage(FIXED_BUTTON_PAGE, { width: 500, height: 500 })
    await expectRepeat(session, await session.observe())
  })
})
