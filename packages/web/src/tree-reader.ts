// Reads Playwright's JSON aria snapshot into the interim nodes the screen builder takes. Pure:
// state, the native ref and the bounds come from fields, never from text the page wrote.

import type { InterimNode } from '@vostride/agent-qa-ctrl'
import type { ElementState } from '@vostride/agent-qa-schema'

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'listbox',
  'menuitem', 'menuitemradio', 'menuitemcheckbox', 'option',
  'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'treeitem',
  // WAI-ARIA 1.2 standalone widget roles
  'gridcell', 'scrollbar', 'separator',
  // WAI-ARIA 1.2 composite widget roles (interactive containers)
  'grid', 'menu', 'menubar', 'tree', 'treegrid',
])

// `dialog` and `alertdialog` are kept so an open dialog is on the screen the judge reads.
const CONTENT_ROLES = new Set([
  'heading', 'cell', 'listitem', 'article', 'region', 'navigation',
  'progressbar', 'tabpanel', 'row', 'dialog', 'alertdialog',
])

// Playwright leaves these unnamed when every child that names them is a node of its own.
const NAME_FROM_CONTENT_ROLES = new Set([
  'heading', 'button', 'link', 'cell', 'gridcell', 'row', 'columnheader', 'rowheader', 'tab',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem', 'checkbox', 'radio',
  'switch', 'tooltip',
])

type SnapshotNode = Record<string, unknown> & { role: string }

interface Line {
  role: string
  name?: string
  // The names and text of the node's content, in document order.
  parts: string[]
}

function isSnapshotNode(value: unknown): value is SnapshotNode {
  if (typeof value !== 'object' || value === null) return false
  return typeof Reflect.get(value, 'role') === 'string'
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function tidy(text: string | undefined): string | undefined {
  return text?.replace(/\s+/g, ' ').trim() || undefined
}

function appendText(node: InterimNode, text: string | undefined): void {
  const tidied = tidy(text)
  if (!tidied) return
  node.text = node.text === undefined ? tidied : `${node.text} ${tidied}`
}

function flagOrMixed(value: unknown): string | undefined {
  if (value === true) return 'true'
  if (value === 'mixed') return 'mixed'
  return undefined
}

// The bag keeps the keys and string values the bracket annotations gave, plus the fields the
// text never reached the bag with.
function attributesOf(node: SnapshotNode, ref: string | undefined): Record<string, string> {
  const bag: Record<string, string> = {}
  const checked = flagOrMixed(node.checked)
  if (checked !== undefined) bag.checked = checked
  if (node.disabled === true) bag.disabled = 'true'
  if (node.expanded === true) bag.expanded = 'true'
  if (node.active === true) bag.active = 'true'
  if (node.invalid === true) bag.invalid = 'true'
  if (node.invalid === 'grammar' || node.invalid === 'spelling') bag.invalid = node.invalid
  if (typeof node.level === 'number' && Number.isFinite(node.level) && node.level !== 0) {
    bag.level = String(node.level)
  }
  const pressed = flagOrMixed(node.pressed)
  if (pressed !== undefined) bag.pressed = pressed
  if (node.selected === true) bag.selected = 'true'
  if (typeof node.url === 'string') bag.url = node.url
  if (typeof node.placeholder === 'string') bag.placeholder = node.placeholder
  if (node.ariaHidden === true) bag.ariaHidden = 'true'
  if (ref !== undefined && typeof node.cursor === 'string') bag.cursor = node.cursor
  return bag
}

function stateOf(node: SnapshotNode): Partial<ElementState> | undefined {
  const state: Partial<ElementState> = {}
  if (node.disabled === true) state.enabled = false
  if (node.checked === true) state.checked = true
  if (node.selected === true) state.selected = true
  if (node.active === true) state.focused = true
  return Object.keys(state).length > 0 ? state : undefined
}

function boundsOf(box: unknown): InterimNode['bounds'] {
  if (typeof box !== 'object' || box === null) return undefined
  const x: unknown = Reflect.get(box, 'x')
  const y: unknown = Reflect.get(box, 'y')
  const width: unknown = Reflect.get(box, 'width')
  const height: unknown = Reflect.get(box, 'height')
  if (
    typeof x !== 'number' || !Number.isFinite(x)
    || typeof y !== 'number' || !Number.isFinite(y)
    || typeof width !== 'number' || !Number.isFinite(width)
    || typeof height !== 'number' || !Number.isFinite(height)
  ) {
    return undefined
  }
  return { x, y, width, height }
}

export interface FrameNode {
  // The node's place in the whole snapshot: its index in each list of children on the way down.
  key: string
  role: string
  name?: string
  box?: { x: number; y: number; width: number; height: number }
}

export interface SnapshotFrame {
  nodes: FrameNode[]
  // One native ref of the frame, which carries a page read into it.
  ref?: string
}

// Each frame's element nodes in snapshot order, kept role or not, main frame first. A node
// under an iframe node belongs to that iframe's frame.
export function listFrameNodes(snapshot: unknown): SnapshotFrame[] {
  const main: SnapshotFrame = { nodes: [] }
  const frames = [main]

  const visit = (value: unknown, key: string, frame: SnapshotFrame): void => {
    if (!isSnapshotNode(value)) return
    const role = value.role.toLowerCase()
    if (role === 'text') return
    const node: FrameNode = { key, role }
    const name = stringField(value.name)
    if (name !== undefined) node.name = name
    const box = boundsOf(value.box)
    if (box !== undefined) node.box = box
    frame.nodes.push(node)
    const ref = stringField(value.ref)
    if (frame.ref === undefined && ref !== undefined) frame.ref = ref

    let childFrame = frame
    if (role === 'iframe') {
      childFrame = { nodes: [] }
      frames.push(childFrame)
    }
    if (Array.isArray(value.children)) {
      value.children.forEach((child: unknown, i) => {
        visit(child, `${key}.${String(i)}`, childFrame)
      })
    }
  }

  const roots: unknown[] = Array.isArray(snapshot) ? snapshot : [snapshot]
  roots.forEach((root, i) => {
    visit(root, String(i), main)
  })
  return frames
}

/**
 * The kept nodes in document order, with each one's native ref and whether it sits in a child
 * frame, index-aligned. A dropped node's name and text fold into its nearest kept ancestor.
 */
export function readSnapshotTree(snapshot: unknown): {
  nodes: InterimNode[]
  nativeRefs: (string | undefined)[]
  inChildFrame: boolean[]
} {
  const nodes: InterimNode[] = []
  const nativeRefs: (string | undefined)[] = []
  const inChildFrame: boolean[] = []

  const visitText = (
    raw: string | undefined,
    parent: Line | undefined,
    kept: number | undefined,
  ): void => {
    const tidied = tidy(raw)
    if (tidied) parent?.parts.push(tidied)
    if (kept !== undefined) appendText(nodes[kept], raw)
  }

  const visit = (
    value: unknown,
    parent: Line | undefined,
    kept: number | undefined,
    inFrame: boolean,
  ): void => {
    if (typeof value === 'string') return visitText(value, parent, kept)
    if (!isSnapshotNode(value)) return
    const role = value.role.toLowerCase()
    const name = stringField(value.name)
    const text = stringField(value.text)
    if (role === 'text') return visitText(text, parent, kept)

    const interactive = INTERACTIVE_ROLES.has(role)
    const content = CONTENT_ROLES.has(role)
    // A control's own text can be a field's value, a password's included: it is never text and
    // folds into nothing. It still names an unnamed control whose role is named from content,
    // such as an aria-hidden button; a field has such a role only when the page gives it one.
    const ownText = interactive ? undefined : text
    const namingText = interactive && !NAME_FROM_CONTENT_ROLES.has(role) ? undefined : text
    const line: Line = { role, parts: [] }
    const tidiedName = tidy(name)
    if (tidiedName) line.name = tidiedName
    const tidiedText = tidy(namingText)
    if (tidiedText) line.parts.push(tidiedText)

    let index: number | undefined
    if (!interactive && !content) {
      if (kept !== undefined) {
        appendText(nodes[kept], name)
        appendText(nodes[kept], ownText)
      }
    } else {
      const ref = stringField(value.ref)
      const node: InterimNode = { role }
      if (name !== undefined) node.name = name
      if (kept !== undefined) node.parentIndex = kept
      const attributes = attributesOf(value, ref)
      if (Object.keys(attributes).length > 0) node.attributes = attributes
      const state = stateOf(value)
      if (state !== undefined) node.state = state
      const bounds = ref === undefined ? undefined : boundsOf(value.box)
      if (bounds !== undefined) node.bounds = bounds
      if (content) appendText(node, ownText)
      index = nodes.length
      nodes.push(node)
      nativeRefs.push(ref)
      inChildFrame.push(inFrame)
    }

    const childKept = index ?? kept
    const childFrame = inFrame || role === 'iframe'
    if (Array.isArray(value.children)) {
      for (const child of value.children) visit(child, line, childKept, childFrame)
    }

    const own = index === undefined ? undefined : nodes[index]
    if (own && !line.name && NAME_FROM_CONTENT_ROLES.has(role) && line.parts.length > 0) {
      line.name = line.parts.join(' ')
      own.name = line.name
    }
    if (parent === undefined) return
    // A child frame's content stays inside its iframe.
    if (line.name) parent.parts.push(line.name)
    else if (role !== 'iframe') parent.parts.push(...line.parts)
  }

  const roots: unknown[] = Array.isArray(snapshot) ? snapshot : [snapshot]
  for (const root of roots) visit(root, undefined, undefined, false)
  return { nodes, nativeRefs, inChildFrame }
}
