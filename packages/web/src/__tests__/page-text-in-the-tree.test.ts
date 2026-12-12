import { afterEach, describe, expect, it } from 'vitest'
import { ROW_CONTAINER_ROLES } from '@vostride/agent-qa-ctrl'
import type { PlannerConfig } from '@vostride/agent-qa-runner'
import type { ScreenState } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import {
  BUTTON_HOLDING_A_FIELD_PAGE,
  LONG_ROW_TEXT,
  OWN_TEXT_PAGE,
  OWNED_LABELS_PAGE,
  SIGN_IN_DIALOG_PAGE,
} from './fixtures/tree-pages.js'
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

function elementLine(role: string, name: string, marks = ''): RegExp {
  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const escaped = escape(`- ${role} ${JSON.stringify(name)}`)
  return new RegExp(
    `^${escaped} \\[ref=[^\\]]+\\]( @\\(-?\\d+,-?\\d+ \\d+x\\d+\\))?${escape(marks)}$`,
  )
}

describe('page text under no kept element', () => {
  it('reaches the planner as its own line between the elements around it', async () => {
    const screen = await plannerScreen(`<main>
      <h1>Account</h1>
      <p>Plain paragraph text.</p>
      <button>Save</button>
    </main>`)

    const lines = screen.tree.split('\n')
    expect(lines).toHaveLength(6)
    expect(lines[0]).toMatch(/^\[Viewport: \d+x\d+\] \[2 elements\]$/)
    expect(lines[1]).toMatch(elementLine('heading', 'Account', ' [level=1]'))
    expect(lines[2]).toBe('- text "Plain paragraph text."')
    expect(lines[3]).toMatch(elementLine('button', 'Save'))
    expect(lines.slice(4)).toEqual(['Tabs:', '  0. [acting] "" "about:blank"'])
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
    expect(afterHead(lineOf(tree, 'heading', 'Account'))).toBe(
      ' [level=1] text: "Your account details"',
    )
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

  it('prints the words of a button that holds a field once, in its name, and the text of a heading that differs from its name', async () => {
    const lines = (await (await openPage(BUTTON_HOLDING_A_FIELD_PAGE)).observe()).tree.split('\n')
    const button = lineIndex(lines, 'button', 'Unlock')
    const field = lineIndex(lines, 'textbox', 'Pin')
    const heading = lineIndex(lines, 'heading', 'Plan details compare')
    const headingText = textLineIndex(lines, 'Plan details')

    expect(afterHead(lines[button]!.trimStart())).toBe('')
    expect(field).toBe(button + 1)
    expect(indentOf(lines[field]!)).toBe(indentOf(lines[button]!) + 2)
    expect(lines.some((line) => line.trimStart() === '- text "Unlock"')).toBe(false)
    expect(headingText).toBe(heading + 1)
    expect(indentOf(lines[headingText]!)).toBe(indentOf(lines[heading]!) + 2)
  })

  it('names a checkbox and a radio by the label each owns through aria-owns', async () => {
    const tree = (await (await openPage(OWNED_LABELS_PAGE)).observe()).tree
    expect(afterHead(lineOf(tree, 'checkbox', 'Accept the terms'))).toBe(' [unchecked]')
    expect(afterHead(lineOf(tree, 'radio', 'Monthly billing'))).toBe(' [unchecked]')
  })
})

const indentOf = (line: string): number => line.length - line.trimStart().length

// The index of the one line whose head is the role and, when given, the name.
function lineIndex(lines: string[], role: string, name?: string): number {
  const head = name === undefined ? `- ${role}` : `- ${role} ${JSON.stringify(name)}`
  const found = lines.flatMap((line, i) => (line.trimStart().startsWith(`${head} [`) ? [i] : []))
  if (found.length !== 1) {
    const listed = lines.join('\n')
    throw new Error(`expected one ${head} line, found ${String(found.length)}:\n${listed}`)
  }
  return found[0]!
}

// The index of the one text line that prints the sentence.
function textLineIndex(lines: string[], sentence: string): number {
  const printed = `- text ${JSON.stringify(sentence)}`
  const found = lines.flatMap((line, i) => (line.trimStart() === printed ? [i] : []))
  if (found.length !== 1) {
    const listed = lines.join('\n')
    throw new Error(`expected one ${printed} line, found ${String(found.length)}:\n${listed}`)
  }
  return found[0]!
}

const DIALOG_SENTENCES = [
  'Use your work email.',
  'New here? Create an account below.',
  'Enter a valid email address.',
  'We never share your email.',
]

describe('text inside a container', () => {
  async function signInState(): Promise<ScreenState> {
    return (await openPage(SIGN_IN_DIALOG_PAGE)).observe()
  }

  it('prints the error under its field inside the dialog, after the email field and before the password field', async () => {
    const lines = (await signInState()).tree.split('\n')
    const dialog = lineIndex(lines, 'dialog', 'Sign in')
    const email = lineIndex(lines, 'textbox', 'Email')
    const error = textLineIndex(lines, 'Enter a valid email address.')
    const password = lineIndex(lines, 'textbox', 'Password')

    expect(email).toBeLessThan(error)
    expect(error).toBeLessThan(password)
    expect(indentOf(lines[error]!)).toBe(indentOf(lines[dialog]!) + 2)
  })

  it("prints the dialog's first sentence first under it and its last after the Continue button, one level deeper than the dialog", async () => {
    const lines = (await signInState()).tree.split('\n')
    const dialog = lineIndex(lines, 'dialog', 'Sign in')
    const first = textLineIndex(lines, 'Use your work email.')
    const last = textLineIndex(lines, 'We never share your email.')

    expect(first).toBe(dialog + 1)
    expect(last).toBeGreaterThan(lineIndex(lines, 'button', 'Continue'))
    expect(indentOf(lines[first]!)).toBe(indentOf(lines[dialog]!) + 2)
    expect(indentOf(lines[last]!)).toBe(indentOf(lines[dialog]!) + 2)
  })

  it("prints the paragraph with an inline strong as one line, and the label's word as its own line after it", async () => {
    const lines = (await signInState()).tree.split('\n')
    const paragraph = textLineIndex(lines, 'New here? Create an account below.')
    const label = textLineIndex(lines, 'Email')

    expect(label).toBeGreaterThan(paragraph)
    expect(label).toBeLessThan(lineIndex(lines, 'textbox', 'Email'))
  })

  it("prints no text on the dialog's own line", async () => {
    const tree = (await signInState()).tree
    expect(afterHead(lineOf(tree, 'dialog', 'Sign in'))).toBe('')
  })

  it('prints each sentence of the dialog exactly once', async () => {
    const tree = (await signInState()).tree
    for (const sentence of DIALOG_SENTENCES) {
      expect(tree.split(sentence).length - 1, sentence).toBe(1)
    }
  })

  it('prints the paragraph with an inline em under main as one text line with no indent', async () => {
    const lines = (await signInState()).tree.split('\n')
    expect(lines[textLineIndex(lines, 'Read the full terms first.')]).toBe(
      '- text "Read the full terms first."',
    )
  })

  it('prints both sentences of the article in one text on its own line, and no text line holds either', async () => {
    const tree = (await signInState()).tree
    expect(afterHead(lineOf(tree, 'article'))).toBe(
      ' text: "Orders ship in two days. Returns are free within a month."',
    )
    const textLines = tree.split('\n').filter((line) => line.trimStart().startsWith('- text '))
    for (const sentence of ['Orders ship in two days.', 'Returns are free within a month.']) {
      expect(textLines.some((line) => line.includes(sentence)), sentence).toBe(false)
    }
  })

  it('gives every element runs that join to its text, and prints one text line for each run that prints as a line', async () => {
    const state = await signInState()
    const runs = state.textRuns ?? []
    state.elements.forEach((element, i) => {
      const owned = runs.filter((run) => run.owner === i).map((run) => run.text)
      if (element.text === undefined) expect(owned, element.role).toEqual([])
      else expect(owned.join(' '), element.role).toBe(element.text)
    })
    const printsAsLine = runs.filter((run) => {
      if (run.owner === undefined) return true
      const owner = state.elements[run.owner]!
      return (
        !ROW_CONTAINER_ROLES.includes(owner.role) &&
        (owner.hierarchy?.childIndices?.length ?? 0) > 0
      )
    })
    const textLines = state.tree
      .split('\n')
      .filter((line) => line.trimStart().startsWith('- text '))
    expect(textLines).toHaveLength(printsAsLine.length)
  })
})
