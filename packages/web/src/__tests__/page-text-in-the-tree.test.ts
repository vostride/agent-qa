import { afterEach, describe, expect, it } from 'vitest'
import type { PlannerConfig } from '@vostride/agent-qa-runner'
import type { ScreenState } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import { LONG_ROW_TEXT, OWN_TEXT_PAGE } from './fixtures/tree-pages.js'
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

async function openPage(html: string): Promise<WebPlatformAdapter> {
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

function open(body: string): Promise<WebPlatformAdapter> {
  return openPage(
    `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`,
  )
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

// The one line whose head is the role and, when given, the name.
function lineOf(tree: string, role: string, name?: string): string {
  const head = name === undefined ? `- ${role}` : `- ${role} ${JSON.stringify(name)}`
  const found = tree
    .split('\n')
    .map((line) => line.trimStart())
    .filter((line) => line.startsWith(`${head} [`))
  if (found.length !== 1) {
    throw new Error(`expected one ${head} line, found ${String(found.length)}:\n${tree}`)
  }
  return found[0]!
}

// What follows the head, its ref and its box.
function afterHead(line: string): string {
  return line.replace(/^- \S+( "(?:[^"\\]|\\.)*")? \[ref=[^\]]+\]( @\(-?\d+,-?\d+ \d+x\d+\))?/, '')
}

describe("an element's own text", () => {
  async function ownTextTree(): Promise<string> {
    return (await (await openPage(OWN_TEXT_PAGE)).observe()).tree
  }

  it('prints the words of a heading named by aria-label as text on its line', async () => {
    const tree = await ownTextTree()
    expect(afterHead(lineOf(tree, 'heading', 'Account'))).toBe(' text: "Your account details"')
  })

  it('prints the content of a cell named by aria-label, and no text on a cell named from its content', async () => {
    const tree = await ownTextTree()
    expect(afterHead(lineOf(tree, 'cell', 'Total'))).toBe(' text: "$89.00"')
    expect(afterHead(lineOf(tree, 'cell', 'Free shipping'))).toBe('')
  })

  it('prints the paragraph a dialog holds as text on the dialog line', async () => {
    const tree = await ownTextTree()
    expect(afterHead(lineOf(tree, 'dialog', 'Notice'))).toBe(' text: "Your order ships tomorrow."')
  })

  it('prints all 300 characters of a list item text, with no ellipsis in the tree', async () => {
    const tree = await ownTextTree()
    expect(LONG_ROW_TEXT).toHaveLength(300)
    expect(afterHead(lineOf(tree, 'listitem'))).toBe(` text: ${JSON.stringify(LONG_ROW_TEXT)}`)
    expect(tree).not.toContain('…')
  })

  it('prints no text on a button named from its content', async () => {
    const tree = await ownTextTree()
    expect(afterHead(lineOf(tree, 'button', 'Continue'))).toBe('')
  })
})
