import { afterEach, describe, expect, it } from 'vitest'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import type { Action, ElementInfo, ScreenState } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'

const ARCHIVE_PAGE = `<!doctype html><html><head><script>
  window.__clicks = []
  window.addNewAbove = () => {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = 'New'
    button.onclick = () => window.__clicks.push('New')
    const archive = document.getElementById('archive')
    archive.parentElement.insertBefore(button, archive)
  }
</script></head><body><main>
  <h1>Messages</h1>
  <button type="button" id="archive" onclick="window.__clicks.push('Archive')">Archive</button>
</main></body></html>`

interface ArchivePage {
  __clicks: string[]
  addNewAbove: () => void
}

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

function button(state: ScreenState, name: string): ElementInfo {
  const found = state.elements.find(e => e.role === 'button' && e.name === name)
  if (found === undefined) throw new Error(`the observation holds no ${name} button`)
  return found
}

function numberOf(ref: string): number {
  return Number(ref.slice(1))
}

describe('refs a caller holds across observations', () => {
  it('a ref held from an earlier observation reaches the element it was issued for', async () => {
    const web = await open(ARCHIVE_PAGE)
    const page = web.getPage()!
    const session = createCtrlSession(web)

    const first = await session.observe()
    const firstRefs = first.state.elements.map(e => e.ref!)
    expect(firstRefs).toEqual(firstRefs.map((_, i) => `e${i + 1}`))
    const archive = button(first.state, 'Archive').ref

    await page.evaluate(() => (globalThis as unknown as ArchivePage).addNewAbove())
    const second = await session.observe()

    expect(button(second.state, 'Archive').ref).toBe(archive)
    const added = button(second.state, 'New').ref!
    expect(firstRefs).not.toContain(added)
    expect(numberOf(added)).toBeGreaterThan(Math.max(...firstRefs.map(numberOf)))

    const result = await session.dispatch({ type: 'click', ref: archive } as Action, {
      decidedBy: 'caller',
      screen: second.state,
    })

    expect(result.status).toBe('dispatched')
    const clicks = await page.evaluate(() => (globalThis as unknown as ArchivePage).__clicks)
    expect(clicks).toEqual(['Archive'])
  })
})
