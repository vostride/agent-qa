import { afterEach, describe, expect, it } from 'vitest'
import type { PlannerConfig } from '@vostride/agent-qa-runner'
import type { ScreenState } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import {
  giveUp,
  runScriptedStep,
  scriptedPlanner,
  scriptedVerifier,
} from './fixtures/scripted-loop.js'

const LIMITS: PlannerConfig = { maxActions: 30, maxPlanningTurns: 30, previousStepCount: 0 }

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function open(body: string): Promise<WebPlatformAdapter> {
  const created = new WebPlatformAdapter()
  try {
    await created.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  adapter = created
  const html = `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`
  await created.getPage()!.setContent(html)
  return created
}

// The screen the planner was handed on its first turn, after one step through the loop.
async function plannerScreen(body: string): Promise<ScreenState> {
  const web = await open(body)
  const seen: ScreenState[] = []
  const planner = scriptedPlanner([
    (screen) => {
      seen.push(screen)
      return giveUp('the page is only read')
    },
  ])
  await runScriptedStep({
    adapter: web,
    instruction: 'Read the page',
    planner,
    verifier: scriptedVerifier(() => ({ pass: true, reason: 'read' })),
    plannerConfig: LIMITS,
  })
  const screen = seen[0]
  if (screen === undefined) throw new Error('the planner was never called')
  return screen
}

function elementLine(role: string, name: string): RegExp {
  const escaped = `- ${role} ${JSON.stringify(name)}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^${escaped} \\[ref=[^\\]]+\\]( @\\(-?\\d+,-?\\d+ \\d+x\\d+\\))?$`)
}

describe('page text under no kept element', () => {
  it('reaches the planner as its own line between the elements around it', async () => {
    const screen = await plannerScreen(`<main>
      <h1>Account</h1>
      <p>Plain paragraph text.</p>
      <button>Save</button>
    </main>`)

    const lines = screen.tree.split('\n')
    expect(lines).toHaveLength(4)
    expect(lines[0]).toMatch(/^\[Viewport: \d+x\d+\] \[2 elements\]$/)
    expect(lines[1]).toMatch(elementLine('heading', 'Account'))
    expect(lines[2]).toBe('- text "Plain paragraph text."')
    expect(lines[3]).toMatch(elementLine('button', 'Save'))
    expect(screen.elements).toHaveLength(2)
    expect(screen.textRuns).toEqual([{ text: 'Plain paragraph text.', before: 1 }])
  })
})
