import { isDeepStrictEqual } from 'node:util'
import type { Page } from 'playwright-core'
import { pageDetails, privateFields, readFields } from './page/fields.ts'

type Role = Parameters<Page['getByRole']>[0]
type Attributes = {
  role: string
  level?: number
  checked?: boolean | 'mixed'
  disabled?: boolean
  expanded?: boolean
  pressed?: boolean | 'mixed'
  selected?: boolean
  required?: boolean
  placeholder?: string
  url?: string
}
type Box = { x: number; y: number; width: number; height: number }
type Snapshot = string | (Attributes & { name?: string; text?: string; box?: Box; children?: Snapshot[] })
type Control = { node: PageNode; box: string }

export type PageNode = Attributes & {
  name: string
  text: string
  lines?: string[]
  value?: string | string[]
  selectedOptions?: { label: string; value: string }[]
  children: PageNode[]
  headings: string[]
  record?: string
}

// Geometry is only for matching this snapshot to a live element. It doesn't travel with the tree.
export const boxes = new WeakMap<PageNode, string>()

const fields = ['textbox', 'searchbox', 'combobox', 'listbox', 'spinbutton', 'slider', 'progressbar']
const entries = new Set(['row', 'listitem', 'article', 'treeitem'])
// The heading in one of these also names what follows it, such as a card whose title is a link.
const wrappers = new Set(['banner', 'button', 'link'])

// Adapted from agent-qa 0.3.16, packages/web/src/tree-reader.ts. Keep all roles, even unnamed ones.
// Read controls in batches so a table of a thousand rows needs no more browser calls than one row.
async function readTree(page: Page, snapshot: Snapshot[], { base, privateRoles, sections }: ReturnType<typeof pageDetails>,
  masked: Set<string>, signal: AbortSignal) {
  const roles = new Set(Iterator.concat(fields, privateRoles))
  const rendered = new Map(sections)
  const controls = new Map<Role, Control[]>()
  function read(item: Snapshot): PageNode {
    const { name = '', text, children = [], url, box, ...attributes } = typeof item === 'string' ? { role: 'text', text: item } : item
    const node: PageNode = { ...attributes, name, text: text ?? '', children: [], headings: [] }
    if (box) {
      const { x, y, width, height } = box
      const key = [x, y, width, height].join()
      boxes.set(node, key)
      const section = rendered.get(key)
      if (section && !wrappers.has(node.role)) node.lines = section
      if (roles.has(node.role)) controls.getOrInsertComputed(node.role as Role, () => []).push({ node, box: key })
    }
    if (node.role === 'checkbox' || node.role === 'radio' || node.role === 'switch') node.checked ??= false
    if (url !== undefined) {
      const link = URL.parse(url, base)
      if (link && !link.username && !link.password) node.url = link.href
    }
    node.children = children.map(read)
    return node
  }
  const tree = snapshot.map(read)
  const privateNodes = new Set<PageNode>()
  const recheck = new Set<string>()
  async function fill(role: Role, nodes: Control[]) {
    const values = await page.getByRole(role).evaluateAll(readFields, privateFields)
    if (values.length !== nodes.length) return false
    // A spinner can turn continuously. Position doesn't matter when every value is the same.
    const alike = new Set(values.map(({ field }) => JSON.stringify(field))).size === 1
    const byBox = Map.groupBy(values, value => value.box)
    const unused = new Set(values)
    for (const { node, box } of nodes) {
      const matches = byBox.get(box)
      let match = alike ? values[0] : matches?.[0]
      // Stacked sliders can share a box, and a password can move into another field's box.
      // Neither aria-owns nor web components guarantee DOM order.
      if (!alike && matches && (matches.length > 1 || match?.field.private)) {
        const sameText = matches.filter(value => value.text === node.text)
        if (sameText.length === 1 && matches.every(value => value.text !== undefined)) {
          match = sameText[0]
        } else {
          const named = await page.getByRole(role, { name: node.name, exact: true }).evaluateAll(readFields, privateFields)
          const here = named.filter(value => value.box === box)
          if (here.length !== 1) return false
          const wanted = JSON.stringify(here[0]!.field)
          match = matches.find(value => unused.has(value) && JSON.stringify(value.field) === wanted)
        }
      }
      if (!match || (!alike && !unused.delete(match))) return false
      const { field } = match
      if (field.private || typeof field.value === 'string' && masked.has(field.value)) privateNodes.add(node)
      else {
        // An editor can replace a password. It has no input text to compare with the snapshot.
        if (node.text && match.text === undefined) recheck.add(role)
        else if (node.text && node.text !== match.text) return false
        Object.assign(node, field)
      }
    }
    return true
  }
  const complete = await Promise.all(controls.entries().map(([role, nodes]) => fill(role, nodes)))
  if (complete.includes(false)) return
  if (recheck.size) {
    function* affected(items: Snapshot[]): Generator<Snapshot> {
      for (const item of items) {
        if (typeof item === 'string') continue
        if (recheck.has(item.role)) yield item
        if (item.children) yield* affected(item.children)
      }
    }
    const current = await page.ariaSnapshotJSON({ signal, boxes: true })
    if (!isDeepStrictEqual([...affected(snapshot)], [...affected(current)])) return
  }
  function content(node: PageNode, parents: PageNode[]) {
    if (privateNodes.has(node)) {
      // A row or cell may take its name from a password in the control.
      if (node.text) for (const parent of parents) parent.name = parent.name.replaceAll(node.text, '[private]')
      node.text = '[private]'
      node.children = []
      return
    }
    parents.push(node)
    node.children.forEach(child => content(child, parents))
    parents.pop()
    if (!node.text) node.text = node.children.map(child => child.text).filter(Boolean).join(' ') || node.name
  }
  tree.forEach(node => content(node, []))
  return tree
}

function describe(nodes: PageNode[], headings: PageNode[], record?: string, indent = '') {
  const lines: string[] = []
  for (const node of nodes) {
    if (node.role === 'heading') {
      headings = headings.filter(other => (other.level ?? 2) < (node.level ?? 2))
    }
    node.headings = headings.map(heading => heading.name)
    if (node.role === 'heading') headings = [...headings, node]
    const entry = entries.has(node.role) ? node.text : record
    if (entry !== undefined) node.record = entry

    const parts = [indent + node.role]
    if (node.name) parts.push(JSON.stringify(node.name))
    for (const key of ['level', 'checked', 'disabled', 'expanded', 'pressed', 'selected', 'required', 'placeholder', 'url', 'value'] as const) {
      if (node[key] !== undefined) parts.push('[' + key + '=' + JSON.stringify(node[key]) + ']')
    }
    if (!node.children.length && node.value === undefined && node.text && node.text !== node.name) parts.push(JSON.stringify(node.text))
    lines.push(parts.join(' '))
    const inside: { lines: string[]; headings: PageNode[] } = describe(node.children, headings, entry, indent + '  ')
    for (const line of inside.lines) lines.push(line)
    if (wrappers.has(node.role)) headings = inside.headings
  }
  return { lines, headings }
}

// Returns nothing if the page has changed between the snapshot and the reading of its fields.
export async function readPage(page: Page, masked: Set<string>, signal: AbortSignal, until = signal) {
  try {
    await page.waitForLoadState('domcontentloaded', { signal: until })
  } catch (error) {
    // At the wait deadline read what's visible, even if the HTML never finished.
    if (!until.aborted) throw error
    signal.throwIfAborted()
  }
  const [snapshot, details] = await Promise.all([
    page.ariaSnapshotJSON({ signal, boxes: true }),
    page.locator(privateFields).evaluateAll(pageDetails),
  ])
  const tree = await readTree(page, snapshot, details, masked, signal)
  if (!tree) return
  return { tree, lines: details.lines, text: describe(tree, []).lines.join('\n'), empty: details.empty }
}
