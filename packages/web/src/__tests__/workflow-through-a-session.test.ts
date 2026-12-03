import { afterEach, describe, expect, it } from 'vitest'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import { runSessionWorkflow, type SessionWorkflowCase } from '@vostride/agent-qa-ctrl/testing'
import type { Action } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'

// The link only moves the fragment, so the page never leaves about:blank or reaches a network.
const ONE_LINK_PAGE = `<!doctype html><html><body><main>
  <h1>Account</h1>
  <a href="#signed-in">Sign in</a>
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

function signInExpecting(expected: string): SessionWorkflowCase {
  return {
    act: observation => {
      const link = observation.state.elements.find(e => e.name === 'Sign in')
      if (link === undefined) throw new Error('the observation holds no Sign in link')
      return { type: 'click', ref: link.ref } as Action
    },
    check: () => ({ type: 'assertValue', source: 'url', op: 'equals', expected }) as Action,
  }
}

describe('the observe, act and check workflow on a real browser', () => {
  it('follows the link found in the observation and the url check holds', async () => {
    const session = createCtrlSession(await withContent(ONE_LINK_PAGE))

    await expect(
      runSessionWorkflow(session, signInExpecting('about:blank#signed-in')),
    ).resolves.toBeUndefined()
  })

  it('throws when the check expects a url the page does not reach', async () => {
    const session = createCtrlSession(await withContent(ONE_LINK_PAGE))

    await expect(
      runSessionWorkflow(session, signInExpecting('about:blank#elsewhere')),
    ).rejects.toThrow('the check did not hold: url equals "about:blank#elsewhere"')
  })
})
