import { afterEach, describe, expect, it } from 'vitest'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import type { Action, ObservedNode } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'

const TICKED_BOX_PAGE = `<!doctype html><html><body><main>
  <label><input type="checkbox" id="terms" checked> Accept the terms</label>
  <script>
    window.__clicks = 0
    document.getElementById('terms').addEventListener('click', () => { window.__clicks += 1 })
  </script>
</main></body></html>`

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function withContent(html: string): Promise<WebPlatformAdapter> {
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

function nodesOf(tree: readonly (ObservedNode | string)[]): ObservedNode[] {
  return tree.flatMap((node) =>
    typeof node === 'string' ? [] : [node, ...nodesOf(node.children ?? [])],
  )
}

describe('a click that asks for a state the page already shows', () => {
  it('a click on a box that is already ticked is skipped', async () => {
    const web = await withContent(TICKED_BOX_PAGE)
    const page = web.getPage()!
    const session = createCtrlSession(web)

    const { state: screen } = await session.observe()
    const box = screen.elements.find(e => e.role === 'checkbox' && e.name === 'Accept the terms')
    expect(box?.state.checked).toBe(true)

    const action = { type: 'click', ref: box!.ref, desiredState: 'checked' } as Action
    const result = await session.dispatch(action, { decidedBy: 'caller', screen })

    expect(result.status).toBe('no-op')
    expect(result.result.metadata?.idempotentNoop).toMatchObject({
      currentState: 'checked',
      inputSent: false,
    })
    const clicks = await page.evaluate(
      () => (globalThis as unknown as { __clicks: number }).__clicks,
    )
    expect(clicks).toBe(0)
  })

  it('the observation carries the whole tree, with a node for the box', async () => {
    const web = await withContent(TICKED_BOX_PAGE)

    const { fullTree } = await createCtrlSession(web).observe()

    expect(fullTree).toBeDefined()
    const box = nodesOf(fullTree ?? []).find(
      (node) => node.role === 'checkbox' && node.name === 'Accept the terms',
    )
    expect(box?.checked).toBe(true)
  })
})
