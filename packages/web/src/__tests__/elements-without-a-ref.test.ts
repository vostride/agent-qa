import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { rowTextOf } from '@vostride/agent-qa-ctrl'
import { asRef } from '@vostride/agent-qa-schema'
import type { ElementInfo, ScreenState } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import {
  HIDDEN_FILE_INPUTS_PAGE,
  NODES_WITHOUT_A_NATIVE_REF_PAGE,
} from './fixtures/ref-pages.js'
import type { ClicksPage, FileInputsPage } from './fixtures/ref-pages.js'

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

async function observePage(html: string): Promise<ScreenState> {
  return (await open(html)).observe()
}

function elementOf(state: ScreenState, role: string, name: string): ElementInfo {
  const found = state.elements.filter((element) => element.role === role && element.name === name)
  if (found.length !== 1) {
    throw new Error(`expected one ${role} "${name}", found ${String(found.length)}:\n${state.tree}`)
  }
  return found[0]!
}

function lineOf(tree: string, role: string, name: string): string {
  const head = `- ${role} ${JSON.stringify(name)}`
  const found = tree
    .split('\n')
    .filter((line) => line.trimStart() === head || line.trimStart().startsWith(`${head} `))
  if (found.length !== 1) {
    throw new Error(`expected one ${role} "${name}" line, found ${String(found.length)}:\n${tree}`)
  }
  return found[0]!
}

function lineWithRef(tree: string, ref: string): string {
  const found = tree.split('\n').filter((line) => line.includes(`[ref=${ref}]`))
  if (found.length !== 1) throw new Error(`expected one line with ref ${ref}:\n${tree}`)
  return found[0]!
}

const indentOf = (line: string): number => line.length - line.trimStart().length

describe('an element Playwright gives no native ref', () => {
  it('a control that takes no pointer input has no ref and keeps its line, with its role, its name and the reason it has no ref', async () => {
    const state = await observePage(NODES_WITHOUT_A_NATIVE_REF_PAGE)

    const button = elementOf(state, 'button', 'No pointer events')
    expect(button).not.toHaveProperty('ref')
    expect(button.noRef).toBe('no-pointer-input')
    expect(lineOf(state.tree, 'button', 'No pointer events').trimStart()).toBe(
      '- button "No pointer events" [no ref: no pointer input]',
    )
  })

  it('a control disabled the way component libraries do it shows its disabled mark and then the reason it has no ref', async () => {
    const state = await observePage(NODES_WITHOUT_A_NATIVE_REF_PAGE)

    const button = elementOf(state, 'button', 'Disabled the library way')
    expect(button).not.toHaveProperty('ref')
    expect(button.noRef).toBe('no-pointer-input')
    expect(button.state.enabled).toBe(false)
    expect(lineOf(state.tree, 'button', 'Disabled the library way').trimStart()).toBe(
      '- button "Disabled the library way" [disabled] [no ref: no pointer input]',
    )
  })

  it('a control of zero size has no ref and its line gives the reason zero size', async () => {
    const state = await observePage(NODES_WITHOUT_A_NATIVE_REF_PAGE)

    const button = elementOf(state, 'button', 'Zero size')
    expect(button).not.toHaveProperty('ref')
    expect(button.noRef).toBe('zero-size')
    expect(lineOf(state.tree, 'button', 'Zero size').trimStart()).toBe(
      '- button "Zero size" [no ref: zero size]',
    )
  })

  it('a container that takes no pointer input has no ref, and its child that sets pointer-events to auto keeps its ref, prints one level under it and has it as its parent by index', async () => {
    const state = await observePage(NODES_WITHOUT_A_NATIVE_REF_PAGE)

    const region = elementOf(state, 'region', 'Toasts')
    expect(region).not.toHaveProperty('ref')
    expect(region.noRef).toBe('no-pointer-input')

    const saved = state.elements.find(
      (element) => element.role === 'listitem' && element.text === 'Saved',
    )
    expect(saved?.ref).toBeDefined()
    expect(saved?.hierarchy?.parentIndex).toBe(state.elements.indexOf(region))

    const regionLine = lineOf(state.tree, 'region', 'Toasts')
    expect(regionLine.trimStart()).toBe('- region "Toasts" [no ref: no pointer input]')
    const savedLine = lineWithRef(state.tree, saved!.ref!)
    expect(indentOf(savedLine)).toBe(indentOf(regionLine) + 2)
    expect(savedLine).toContain('text: "Saved"')
  })

  it("a button inside that child keeps its ref and has the child's text as its row text", async () => {
    const state = await observePage(NODES_WITHOUT_A_NATIVE_REF_PAGE)

    const saved = state.elements.find(
      (element) => element.role === 'listitem' && element.text === 'Saved',
    )!
    const undo = elementOf(state, 'button', 'Undo')
    expect(undo.ref).toBeDefined()
    expect(undo.hierarchy?.parentIndex).toBe(state.elements.indexOf(saved))
    expect(rowTextOf(undo, state.elements)).toBe('Saved Undo')
    expect(rowTextOf(undo, state.elements)).toBe(rowTextOf(saved, state.elements))
  })

  it('a natively disabled button has a ref and its disabled mark', async () => {
    const state = await observePage(NODES_WITHOUT_A_NATIVE_REF_PAGE)

    const button = elementOf(state, 'button', 'Disabled natively')
    expect(button.ref).toBeDefined()
    expect(button).not.toHaveProperty('noRef')
    expect(lineOf(state.tree, 'button', 'Disabled natively').trimStart()).toMatch(
      /^- button "Disabled natively" \[ref=e\d+\]( @\(-?\d+,-?\d+ \d+x\d+\))? \[disabled\]$/,
    )
  })

  it('no element without a ref has a ref map entry, and no number of the session is used for one', async () => {
    const state = await observePage(NODES_WITHOUT_A_NATIVE_REF_PAGE)

    const withRef = state.elements.filter((element) => element.ref !== undefined)
    const withoutRef = state.elements.filter((element) => element.ref === undefined)
    expect(withoutRef.map((element) => element.noRef).sort()).toEqual([
      'no-pointer-input',
      'no-pointer-input',
      'no-pointer-input',
      'no-pointer-input',
      'no-pointer-input',
      'zero-size',
    ])
    expect(withRef.map((element) => element.ref)).toEqual(
      withRef.map((_, index) => `e${String(index + 1)}`),
    )
    for (const key of Object.keys(state.refMap)) {
      expect(withRef.map((element) => element.ref)).toContain(key)
    }
    expect(state.tree.match(/\[ref=e\d+\]/g)?.length).toBe(withRef.length)
  })

  it('a plain button on the same page is clicked through its ref', async () => {
    const web = await open(NODES_WITHOUT_A_NATIVE_REF_PAGE)
    const state = await web.observe()

    const plain = elementOf(state, 'button', 'Plain')
    const result = await web.execute({ type: 'click', ref: asRef(plain.ref!) })

    expect(result.success).toBe(true)
    const clicks = await web
      .getPage()!
      .evaluate(() => (globalThis as unknown as ClicksPage).__clicks)
    expect(clicks).toEqual(['Plain'])
  })
})

describe('a hidden file input', () => {
  it('a file input shown as one transparent pixel has a ref and takes a file sent through it', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'agent-qa-upload-'))
    try {
      const file = join(folder, 'note.txt')
      await writeFile(file, 'hello')
      const web = await open(HIDDEN_FILE_INPUTS_PAGE)
      const state = await web.observe()

      const input = elementOf(state, 'button', 'Attachment')
      expect(input.ref).toBeDefined()
      const result = await web.execute({
        type: 'fileUpload',
        ref: asRef(input.ref!),
        files: [file],
      })

      expect(result.success).toBe(true)
      const names = await web
        .getPage()!
        .evaluate(() => (globalThis as unknown as FileInputsPage).filesOf('one-pixel'))
      expect(names).toEqual(['note.txt'])
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('a file input of zero size inside its label is in the tree with the reason it has no ref', async () => {
    const state = await observePage(HIDDEN_FILE_INPUTS_PAGE)

    const input = elementOf(state, 'button', 'Wrapped')
    expect(input).not.toHaveProperty('ref')
    expect(input.noRef).toBe('zero-size')
    expect(lineOf(state.tree, 'button', 'Wrapped').trimStart()).toBe(
      '- button "Wrapped" [no ref: zero size]',
    )
  })

  it('a file input hidden with display none is not in the tree at all', async () => {
    const state = await observePage(HIDDEN_FILE_INPUTS_PAGE)

    expect(state.elements.map((element) => element.name)).not.toContain('Hidden file')
    expect(state.tree).not.toContain('Hidden file')
    expect(elementOf(state, 'button', 'Upload').ref).toBeDefined()
  })
})
