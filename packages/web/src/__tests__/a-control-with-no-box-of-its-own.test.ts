import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import { WebPlatformAdapter } from '../adapter.js'
import { BOXLESS_BUTTON_PAGE } from './fixtures/observation-pages.js'

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function observeButton(html: string) {
  const web = new WebPlatformAdapter()
  adapter = web
  try {
    await web.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  await web.getPage()!.setContent(html)
  const session = createCtrlSession(web)
  const { id: observationId, state } = await session.observe()
  const button = state.elements.find((element) => element.role === 'button')
  if (!button?.ref) throw new Error(`Expected a button with a ref in:\n${state.tree}`)
  expect(button.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 })
  return { web, session, observationId, ref: button.ref }
}

describe('a control with no box of its own on a real page', () => {
  it('stays in view, is found there and is not shot when nothing above it has a box', async () => {
    const { web, session, observationId, ref } = await observeButton(BOXLESS_BUTTON_PAGE)
    const capture = vi.spyOn(web, 'captureShot')
    const view = session.boundedTree({ observationId })
    const find = session.find({ observationId, name: 'Pay' })
    const shot = await session.screenshot({ observationId, target: { ref } })

    expect.soft(view).toMatchObject({
      kind: 'tree',
      tree: expect.stringContaining(`- button "Pay" [ref=${ref}]`),
      collapsed: [],
    })
    expect.soft(find).toMatchObject({ kind: 'found', matches: [{ ref, inViewport: true }] })
    expect.soft(shot).toMatchObject({ kind: 'refused', reason: 'box-unknown' })
    expect(capture).not.toHaveBeenCalled()
  })
})
