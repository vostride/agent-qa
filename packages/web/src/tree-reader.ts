// Reads Playwright's JSON aria snapshot into the interim nodes the screen builder takes. Pure:
// state, the native ref and the bounds come from fields, never from text the page wrote.

import type { InterimNode } from '@vostride/agent-qa-ctrl'
import {
  FIELD_ROLES,
  type ElementState,
  type NoRefReason,
  type ObservedNode,
  type ScreenTextRun,
} from '@vostride/agent-qa-schema'
import type { CleanedStrings, NodeFacts } from './enrichment.js'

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

// Whether a node of this role becomes one of the observation's elements.
export function becomesElement(role: string): boolean {
  return INTERACTIVE_ROLES.has(role) || CONTENT_ROLES.has(role)
}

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

// The bag holds Playwright's flags and fields as strings.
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

// Roles a value can be read for: without the page's read such a node's value is not read.
const VALUE_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'spinbutton',
  'slider',
  'listbox',
  'progressbar',
])

const LIMIT_KEYS = ['valuenow', 'valuemin', 'valuemax'] as const

type Flag = boolean | 'mixed'

function attributeFlag(value: string | null | undefined): Flag | undefined {
  if (value === 'true') return true
  if (value === 'false') return false
  if (value === 'mixed') return 'mixed'
  return undefined
}

function attributeBoolean(value: string | null | undefined): boolean | undefined {
  const flag = attributeFlag(value)
  return typeof flag === 'boolean' ? flag : undefined
}

function treeFlag(value: unknown): true | 'mixed' | undefined {
  return value === true || value === 'mixed' ? value : undefined
}

function nativeChecked(facts: NodeFacts): Flag | undefined {
  if (facts.indeterminate === true) return 'mixed'
  return facts.checked
}

// True or mixed from Playwright's tree, else the native property where the element has one, else
// its explicit ARIA attribute, so a stale attribute never overrides a native control's own state.
// A `<details>`'s open decides expanded before the tree too: Playwright reads a summary's from its
// attribute. False is only ever read in the page; a flag nothing read stays absent.
function flagsOf(
  node: SnapshotNode | undefined,
  facts: NodeFacts | undefined,
): Partial<ElementState> {
  const flags: Partial<ElementState> = {}
  const checked = treeFlag(node?.checked)
    ?? (facts && (nativeChecked(facts) ?? attributeFlag(facts.ariaChecked)))
  if (checked === 'mixed') flags.checkedMixed = true
  else if (checked !== undefined) flags.checked = checked
  const selected = (node?.selected === true ? true : undefined)
    ?? (facts && (facts.selected ?? attributeBoolean(facts.ariaSelected)))
  if (selected !== undefined) flags.selected = selected
  const expanded = facts?.open
    ?? (node?.expanded === true ? true : undefined)
    ?? (facts && attributeBoolean(facts.ariaExpanded))
  if (expanded !== undefined) flags.expanded = expanded
  const pressed = treeFlag(node?.pressed) ?? (facts && attributeFlag(facts.ariaPressed))
  if (pressed === 'mixed') flags.pressedMixed = true
  else if (pressed !== undefined) flags.pressed = pressed
  return flags
}

// The roles Playwright's tree states each flag for, true or mixed whenever it is.
const CHECKED_ROLES = new Set([
  'checkbox', 'menuitemcheckbox', 'option', 'radio', 'switch', 'menuitemradio', 'treeitem',
])
const SELECTED_ROLES = new Set([
  'gridcell', 'option', 'row', 'tab', 'rowheader', 'columnheader', 'treeitem',
])
const EXPANDED_ROLES = new Set([
  'application', 'button', 'checkbox', 'combobox', 'gridcell', 'link', 'listbox', 'menuitem',
  'row', 'rowheader', 'tab', 'treeitem', 'columnheader', 'menuitemcheckbox', 'menuitemradio',
  'switch',
])
const DISABLED_ROLES = new Set([
  'application', 'button', 'composite', 'gridcell', 'group', 'input', 'link', 'menuitem',
  'scrollbar', 'separator', 'tab', 'checkbox', 'columnheader', 'combobox', 'grid', 'listbox',
  'menu', 'menubar', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'radiogroup', 'row',
  'rowheader', 'searchbox', 'select', 'slider', 'spinbutton', 'switch', 'tablist', 'textbox',
  'toolbar', 'tree', 'treegrid', 'treeitem',
])
// The tags whose disabled attribute, or a disabled group around them, Playwright's tree states.
const NATIVE_CONTROL_TAGS = new Set(['button', 'input', 'select', 'textarea', 'option', 'optgroup'])

// What the tree would state for the flag from this record: undefined where the record does not
// carry what Playwright reads.
function recordChecked(facts: NodeFacts): Flag | undefined {
  if (facts.indeterminate === true) return 'mixed'
  if (facts.checked !== undefined) return facts.checked
  if (facts.ariaChecked === undefined) return undefined
  if (facts.ariaChecked === 'mixed') return 'mixed'
  return facts.ariaChecked === 'true'
}

function recordSelected(facts: NodeFacts): boolean | undefined {
  if (facts.selected !== undefined) return facts.selected
  if (facts.ariaSelected === undefined) return undefined
  return facts.ariaSelected?.toLowerCase() === 'true'
}

function recordPressed(facts: NodeFacts): Flag | undefined {
  if (facts.ariaPressed === undefined) return undefined
  if (facts.ariaPressed === 'mixed') return 'mixed'
  return facts.ariaPressed === 'true'
}

function recordExpanded(facts: NodeFacts): boolean | undefined {
  if (facts.tag === 'details' && facts.open !== undefined) return facts.open
  if (facts.ariaExpanded === undefined) return undefined
  return facts.ariaExpanded === 'true'
}

function flagDiffers(tree: unknown, record: Flag | undefined): boolean {
  if (record === undefined) return false
  return treeFlag(tree) !== (record === false ? undefined : record)
}

function normalizedText(text: string): string {
  return text.replace(/[\u200b\u00ad]/g, '').trim().replace(/\s+/g, ' ')
}

// A field's text as the tree prints it: its own text or the first string under it. Playwright
// prints a field's value first, and drops it where the whole text equalled the name.
function printedText(node: SnapshotNode): string | undefined {
  const text = stringField(node.text)
  if (text !== undefined) return text
  const first: unknown = Array.isArray(node.children) ? node.children[0] : undefined
  return stringField(first)
}

// Whether a value that is not empty is what the node prints. Playwright puts a space after a
// field's value only when the element's display does not compute inline. So for an element that
// is not inline: its printed text, or the start of it followed by a space, or its name where it
// prints no text. For an inline one: the start of its printed text, or of its name where it prints
// none.
function printsValue(node: SnapshotNode, value: string, inline: boolean): boolean {
  const printed = printedText(node)
  if (printed === undefined) {
    const name = normalizedText(stringField(node.name) ?? '')
    return inline ? name.startsWith(value) : name === value
  }
  const text = normalizedText(printed)
  return text === value || text.startsWith(inline ? value : `${value} `)
}

// A record that contradicts what the tree states for its node is another element's, matched in
// the node's place: the node is left unread.
function contradicts(node: SnapshotNode, role: string, facts: NodeFacts): boolean {
  if (CHECKED_ROLES.has(role) && flagDiffers(node.checked, recordChecked(facts))) return true
  if (SELECTED_ROLES.has(role) && flagDiffers(node.selected, recordSelected(facts))) return true
  if (role === 'button' && flagDiffers(node.pressed, recordPressed(facts))) return true
  if (EXPANDED_ROLES.has(role) && flagDiffers(node.expanded, recordExpanded(facts))) return true
  if (
    facts.enabled === false
    && facts.tag !== undefined
    && NATIVE_CONTROL_TAGS.has(facts.tag)
    && DISABLED_ROLES.has(role)
    && node.disabled !== true
  ) {
    return true
  }
  if (
    (facts.tag === 'input' || facts.tag === 'textarea')
    && facts.password !== true
    && facts.value !== undefined
  ) {
    const value = normalizedText(facts.value)
    if (value !== '' && !printsValue(node, value, facts.inline === true)) return true
  }
  return false
}

function stateOf(
  node: SnapshotNode,
  facts: NodeFacts | undefined,
  ref: string | undefined,
): Partial<ElementState> | undefined {
  const state: Partial<ElementState> = {}
  if (node.active === true) state.focused = true
  if (ref !== undefined && facts) {
    if (facts.enabled !== undefined) state.enabled = facts.enabled
    if (facts.focused !== undefined) state.focused = facts.focused
    if (facts.visible !== undefined) state.visible = facts.visible
  }
  // Playwright follows a disabled fieldset, optgroup and an inherited aria-disabled; the page
  // reads only the element's own.
  if (node.disabled === true) state.enabled = false
  Object.assign(state, flagsOf(node, facts))
  return Object.keys(state).length > 0 ? state : undefined
}

type ValueFacts = Pick<InterimNode, 'value' | 'valueStatus' | 'holdsValue' | 'selectedOptions'> & {
  valuetext?: string
}

// Input types whose value is the button's label, not something typed.
const BUTTON_INPUT_TYPES = new Set(['submit', 'button', 'reset', 'image'])

function isButtonInput(facts: NodeFacts): boolean {
  return facts.tag === 'input' && BUTTON_INPUT_TYPES.has(facts.inputType ?? '')
}

// Input types that hold nothing typed: the page read gives them no value.
const UNTYPED_INPUT_TYPES = new Set(['checkbox', 'radio', 'file'])

// A control a person types into, whatever role the page gave it: a password field on any tag, a
// textarea, or an input that is no button. A checkbox, a radio and a file input are no text-entry
// controls, even with a password token: they hold nothing typed, and the text under one, such as
// a label it owns through aria-owns, is page text that names it.
function isNativeTextEntry(facts: NodeFacts | undefined): boolean {
  if (facts === undefined) return false
  if (facts.tag === 'input' && UNTYPED_INPUT_TYPES.has(facts.inputType ?? '')) return false
  if (facts.password === true || facts.tag === 'textarea') return true
  return facts.tag === 'input' && !isButtonInput(facts)
}

// A record that does not say whether the field is a password field gave no value. A button input
// holds none: its value is its label.
function valueOf(role: string, facts: NodeFacts | undefined): ValueFacts {
  if (facts?.password === undefined) {
    return VALUE_ROLES.has(role) ? { valueStatus: 'not-read' } : {}
  }
  if (facts.password) {
    return {
      valueStatus: 'withheld',
      ...(facts.holdsValue !== undefined ? { holdsValue: facts.holdsValue } : {}),
    }
  }
  if (isButtonInput(facts)) return {}
  const read: ValueFacts = {}
  if (facts.selectedOptions !== undefined) {
    read.selectedOptions = facts.selectedOptions.map((option) => ({ ...option }))
    if (facts.selectedOptions.length === 1) read.value = facts.selectedOptions[0].label
  } else if (facts.value !== undefined) {
    read.value = facts.value
  }
  if (facts.valuetext !== undefined) read.valuetext = facts.valuetext
  return read
}

function limitsOf(facts: NodeFacts | undefined): Record<string, string> {
  const limits: Record<string, string> = {}
  for (const key of LIMIT_KEYS) {
    const limit = facts?.limits?.[key]
    if (limit !== undefined) limits[key] = limit
  }
  return limits
}

// What the page read gave for a node of the whole tree, as it gave it, but enabled is false where
// the tree says the node is disabled.
function readOf(
  role: string,
  facts: NodeFacts,
  disabled: boolean,
): NonNullable<ObservedNode['read']> {
  const read: NonNullable<ObservedNode['read']> = {}
  const state: Partial<ElementState> = {}
  if (facts.enabled !== undefined) state.enabled = disabled ? false : facts.enabled
  if (facts.focused !== undefined) state.focused = facts.focused
  if (facts.visible !== undefined) state.visible = facts.visible
  Object.assign(state, flagsOf(undefined, facts))
  if (Object.keys(state).length > 0) read.state = state
  const { valuetext, ...value } = valueOf(role, facts)
  Object.assign(read, value)
  if (facts.labels !== undefined) read.labels = { ...facts.labels }
  const attributes: Record<string, string> = {}
  if (facts.tag !== undefined) attributes.tag = facts.tag
  if (facts.inputType !== undefined) attributes.inputType = facts.inputType
  if (facts.autocomplete !== undefined && facts.autocomplete.length > 0) {
    attributes.autocomplete = facts.autocomplete.join(' ')
  }
  if (facts.multiple !== undefined) attributes.multiple = String(facts.multiple)
  if (valuetext !== undefined) attributes.valuetext = valuetext
  Object.assign(attributes, limitsOf(facts))
  if (facts.modal === true) attributes.modal = 'true'
  if (Object.keys(attributes).length > 0) read.attributes = attributes
  return read
}

// Playwright's fields of a node as given, but its native ref, and its own text only where it is no
// field's text: a field's value is in its read when the page read it, never in its text, since a
// match by position cannot prove the field is no password field.
function observedOf(
  node: SnapshotNode,
  facts: NodeFacts | undefined,
  withholdText: boolean,
): ObservedNode {
  const observed: ObservedNode = { role: node.role }
  const name = stringField(node.name)
  if (name !== undefined) observed.name = name
  const text = stringField(node.text)
  if (text !== undefined && !withholdText) observed.text = text
  const box = boundsOf(node.box)
  if (box !== undefined) observed.box = box
  const checked = treeFlag(node.checked)
  if (checked !== undefined) observed.checked = checked
  if (node.disabled === true) observed.disabled = true
  if (node.expanded === true) observed.expanded = true
  if (node.selected === true) observed.selected = true
  const pressed = treeFlag(node.pressed)
  if (pressed !== undefined) observed.pressed = pressed
  if (node.active === true) observed.active = true
  if (node.invalid === true || node.invalid === 'grammar' || node.invalid === 'spelling') {
    observed.invalid = node.invalid
  }
  if (typeof node.level === 'number' && Number.isFinite(node.level)) observed.level = node.level
  if (typeof node.url === 'string') observed.url = node.url
  if (typeof node.placeholder === 'string') observed.placeholder = node.placeholder
  if (node.ariaHidden === true) observed.ariaHidden = true
  if (typeof node.cursor === 'string') observed.cursor = node.cursor
  if (facts !== undefined) {
    observed.read = readOf(node.role.toLowerCase(), facts, node.disabled === true)
  }
  return observed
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

// Playwright gives no native ref to a node whose box is not visible or that takes no pointer
// input, and its box is the only place the two can be told apart.
function noRefReasonOf(box: unknown): NoRefReason {
  const bounds = boundsOf(box)
  if (bounds === undefined) return 'unknown'
  return bounds.width === 0 || bounds.height === 0 ? 'zero-size' : 'no-pointer-input'
}

// A frame's key is the chain of iframe-node native refs down to it, the main frame's being empty.
// An iframe node with no native ref is keyed on its place in this snapshot, marked with `~`, and
// every frame under it keeps the mark: such a key means something inside one snapshot only.
function childFrameKey(parent: string, iframeRef: string | undefined, place: string): string {
  if (iframeRef === undefined) return `~${place}`
  return parent === '' ? iframeRef : `${parent}/${iframeRef}`
}

export interface FrameNode {
  // The node's place in the whole snapshot: its index in each list of children on the way down.
  key: string
  role: string
  box?: { x: number; y: number; width: number; height: number }
  // Only for a node with a native ref and an all-zero box: that ref, and the index in its frame's
  // nodes of the first node under it whose box is not all zero.
  ref?: string
  descendant?: number
}

function allZero(box: FrameNode['box']): boolean {
  return box !== undefined && box.x === 0 && box.y === 0 && box.width === 0 && box.height === 0
}

export interface SnapshotFrame {
  key: string
  nodes: FrameNode[]
  // One native ref of the frame's own nodes, which carries a page read into it. A frame with none
  // is read through the iframe's native ref its key ends with, unless its key names a place.
  ref?: string
  // The strings the frame's snapshot carries, each once: every node's name, and every node's text,
  // string child and text node's text, which the frame's page read searches for the values of its
  // inputs of type password.
  names?: string[]
  texts?: string[]
}

type ListedFrame = SnapshotFrame & { names: string[]; texts: string[] }

// Each frame's element nodes in snapshot order, kept role or not, main frame first, and the names
// and text strings each frame carries. A node or a string under an iframe node belongs to that
// iframe's frame, and the iframe node's own name and text to the frame it is in.
export function listFrameNodes(snapshot: unknown): SnapshotFrame[] {
  const main: ListedFrame = { key: '', nodes: [], names: [], texts: [] }
  const frames = [main]

  const visit = (value: unknown, key: string, frame: ListedFrame): void => {
    if (typeof value === 'string') {
      if (value !== '') frame.texts.push(value)
      return
    }
    if (!isSnapshotNode(value)) return
    const name = stringField(value.name)
    if (name !== undefined) frame.names.push(name)
    const text = stringField(value.text)
    if (text !== undefined) frame.texts.push(text)
    const role = value.role.toLowerCase()
    if (role === 'text') return
    const node: FrameNode = { key, role }
    const box = boundsOf(value.box)
    if (box !== undefined) node.box = box
    const at = frame.nodes.length
    frame.nodes.push(node)
    const ref = stringField(value.ref)
    if (frame.ref === undefined && ref !== undefined) frame.ref = ref

    let childFrame = frame
    if (role === 'iframe') {
      childFrame = { key: childFrameKey(frame.key, ref, key), nodes: [], names: [], texts: [] }
      frames.push(childFrame)
    }
    if (Array.isArray(value.children)) {
      value.children.forEach((child: unknown, i) => {
        visit(child, `${key}.${String(i)}`, childFrame)
      })
    }
    if (ref !== undefined && allZero(box)) {
      node.ref = ref
      // The nodes after this one in its frame's list, up to the end, are the ones under it.
      for (let d = at + 1; d < frame.nodes.length; d++) {
        const under = frame.nodes[d].box
        if (under !== undefined && !allZero(under)) {
          node.descendant = d
          break
        }
      }
    }
  }

  const roots: unknown[] = Array.isArray(snapshot) ? snapshot : [snapshot]
  roots.forEach((root, i) => {
    visit(root, String(i), main)
  })
  for (const frame of frames) {
    frame.names = [...new Set(frame.names)]
    frame.texts = [...new Set(frame.texts)]
  }
  return frames
}

// The kept nodes in document order, with each one's native ref and its frame's key, index-aligned,
// and the whole snapshot tree beside them. A dropped node's name and text fold into its nearest
// kept ancestor, but text under a field folds nowhere and names nothing.
// Each piece of folded text is also a text run, with the kept node it folds into as its owner and
// the kept node it comes before; text with no kept ancestor is a run with no owner. A dropped
// subtree in which nothing is kept is one run, and so are text children that follow one another,
// so the runs a node owns, joined by one space, are its text.
// The page's facts, keyed as `listFrameNodes` keys a node, give values and flags, and decide
// whether a node's own text is a field's value: a native text-entry control is read as a field
// whatever its role. The cleaned strings, keyed by frame, put in place of a name or a text of that
// frame the string its page read answered without the value of one of the frame's inputs of type
// password, wherever the reading takes it: an element, the naming parts of its parent, folded
// text, runs and the whole tree. A string cleaned to nothing is no name and no text. A record is
// still checked against the raw node. Which nodes are kept, their parents and their order depend
// on neither.
export function readSnapshotTree(
  snapshot: unknown,
  facts?: ReadonlyMap<string, NodeFacts>,
  cleaned?: ReadonlyMap<string, CleanedStrings>,
): {
  nodes: InterimNode[]
  nativeRefs: (string | undefined)[]
  frameKeys: string[]
  fullTree: ObservedNode[]
  textRuns: ScreenTextRun[]
} {
  const nodes: InterimNode[] = []
  const nativeRefs: (string | undefined)[] = []
  const frameKeys: string[] = []
  const textRuns: ScreenTextRun[] = []

  const emitRun = (raw: string | undefined, owner: number | undefined, before: number): void => {
    const tidied = tidy(raw)
    if (!tidied) return
    textRuns.push(owner === undefined ? { text: tidied, before } : { text: tidied, owner, before })
  }

  // The runs from `start` on share one owner and one `before`, so they become one.
  const joinRunsFrom = (start: number): void => {
    if (textRuns.length - start < 2) return
    const joined = textRuns.splice(start)
    textRuns.push({ ...joined[0], text: joined.map((run) => run.text).join(' ') })
  }

  const visitText = (
    raw: string | undefined,
    parent: Line | undefined,
    kept: number | undefined,
  ): void => {
    const tidied = tidy(raw)
    if (tidied) parent?.parts.push(tidied)
    if (kept !== undefined) appendText(nodes[kept], raw)
    emitRun(raw, kept, nodes.length)
  }

  // A node as the reading takes it: the name and the text its frame's page read cleaned in place
  // of the raw ones.
  const shownNode = (value: SnapshotNode, frame: string): SnapshotNode => {
    const strings = cleaned?.get(frame)
    if (strings === undefined) return value
    const name = typeof value.name === 'string' ? strings.names.get(value.name) : undefined
    const text = typeof value.text === 'string' ? strings.texts.get(value.text) : undefined
    if (name === undefined && text === undefined) return value
    return {
      ...value,
      ...(name !== undefined ? { name } : {}),
      ...(text !== undefined ? { text } : {}),
    }
  }

  // Returns the node as the whole tree holds it; `withheld` says the parent's text is withheld,
  // and `underField` that the nearest kept node above is a field, or that a native text-entry
  // control is above it.
  const visit = (
    value: unknown,
    key: string,
    parent: Line | undefined,
    kept: number | undefined,
    frame: string,
    withheld: boolean,
    underField: boolean,
  ): ObservedNode | string | undefined => {
    if (typeof value === 'string') {
      const shown = cleaned?.get(frame)?.texts.get(value) ?? value
      if (!underField) visitText(shown, parent, kept)
      // A string cleaned to nothing is no string of the whole tree.
      return withheld || (shown === '' && value !== '') ? undefined : shown
    }
    if (!isSnapshotNode(value)) return undefined
    const role = value.role.toLowerCase()
    const shown = shownNode(value, frame)
    const name = stringField(shown.name)
    const text = stringField(shown.text)
    if (role === 'text') {
      if (!underField) visitText(text, parent, kept)
      const cleanedAway = text === undefined && stringField(value.text) !== undefined
      return withheld || cleanedAway ? undefined : observedOf(shown, undefined, false)
    }

    const record = facts?.get(key)
    // The raw node: a text field that holds what an input of type password holds prints a text the
    // cleaned node no longer carries.
    const nodeFacts = record !== undefined && contradicts(value, role, record) ? undefined : record
    const nativeField = isNativeTextEntry(nodeFacts)
    const withholdText = nativeField || FIELD_ROLES.has(role)
    const observed = observedOf(shown, nodeFacts, withholdText)

    const interactive = INTERACTIVE_ROLES.has(role)
    const content = CONTENT_ROLES.has(role)
    // A control's own text can be a field's value, a password's included: it is never text and
    // folds into nothing. It still names an unnamed control whose role is named from content,
    // such as an aria-hidden button. A field has another role only when the page gives it one;
    // where the page read says the node is a native text-entry control, it is read as a field
    // under any role: its own text names nothing and is no text, and so is everything under it.
    // The text of a dropped node under a field is the field's, as a string under it is.
    const fieldText = underField && !interactive && !content
    const ownText = interactive || fieldText || nativeField ? undefined : text
    const namingText =
      (interactive && !NAME_FROM_CONTENT_ROLES.has(role)) || fieldText || nativeField
        ? undefined
        : text
    const line: Line = { role, parts: [] }
    const tidiedName = tidy(name)
    if (tidiedName) line.name = tidiedName
    const tidiedText = tidy(namingText)
    if (tidiedText) line.parts.push(tidiedText)

    const dropped = !interactive && !content
    const runsAt = textRuns.length
    const nodesAt = nodes.length
    let index: number | undefined
    if (dropped) {
      if (kept !== undefined) {
        appendText(nodes[kept], name)
        appendText(nodes[kept], ownText)
      }
      if (!underField) {
        emitRun(name, kept, nodes.length)
        emitRun(ownText, kept, nodes.length)
      }
    } else {
      const ref = stringField(value.ref)
      const node: InterimNode = { role }
      if (name !== undefined) node.name = name
      if (kept !== undefined) node.parentIndex = kept
      const { valuetext, ...read } = valueOf(role, nodeFacts)
      Object.assign(node, read)
      const attributes = {
        ...attributesOf(value, ref),
        ...(valuetext !== undefined ? { valuetext } : {}),
        ...(ref !== undefined ? limitsOf(nodeFacts) : {}),
        ...(nodeFacts?.modal === true ? { modal: 'true' } : {}),
      }
      if (Object.keys(attributes).length > 0) node.attributes = attributes
      const state = stateOf(value, nodeFacts, ref)
      if (state !== undefined) node.state = state
      if (ref !== undefined && nodeFacts?.labels !== undefined) {
        node.labels = { ...nodeFacts.labels }
      }
      const bounds = ref === undefined ? undefined : boundsOf(value.box)
      if (bounds !== undefined) node.bounds = bounds
      if (ref === undefined) node.noRef = noRefReasonOf(value.box)
      if (content) {
        appendText(node, ownText)
        emitRun(ownText, nodes.length, nodes.length + 1)
      }
      index = nodes.length
      nodes.push(node)
      nativeRefs.push(ref)
      frameKeys.push(frame)
      observed.elementIndex = index
    }

    const childKept = index ?? kept
    const childFrame =
      role === 'iframe' ? childFrameKey(frame, stringField(value.ref), key) : frame
    const childUnderField =
      nativeField || (index === undefined ? underField : FIELD_ROLES.has(role))
    if (Array.isArray(value.children)) {
      const children: (ObservedNode | string)[] = []
      // The run the text children just before this child began, while no other node came between.
      let textChildrenRun: number | undefined
      value.children.forEach((child: unknown, i) => {
        const at = `${key}.${String(i)}`
        const childRunsAt = textRuns.length
        const kid = visit(child, at, line, childKept, childFrame, withholdText, childUnderField)
        if (kid !== undefined) children.push(kid)
        const isNode = isSnapshotNode(child)
        const textChild = typeof child === 'string' || (isNode && child.role.toLowerCase() === 'text')
        if (!textChild) {
          if (isNode) textChildrenRun = undefined
        } else if (textRuns.length > childRunsAt) {
          if (textChildrenRun === undefined) textChildrenRun = childRunsAt
          else joinRunsFrom(textChildrenRun)
        }
      })
      if (children.length > 0) observed.children = children
    }
    if (dropped && nodes.length === nodesAt) joinRunsFrom(runsAt)

    const own = index === undefined ? undefined : nodes[index]
    if (own && !line.name && NAME_FROM_CONTENT_ROLES.has(role) && line.parts.length > 0) {
      line.name = line.parts.join(' ')
      own.name = line.name
    }
    if (parent !== undefined) {
      // A child frame's content stays inside its iframe.
      if (line.name) parent.parts.push(line.name)
      else if (role !== 'iframe') parent.parts.push(...line.parts)
    }
    return observed
  }

  const roots: unknown[] = Array.isArray(snapshot) ? snapshot : [snapshot]
  const fullTree: ObservedNode[] = []
  roots.forEach((root, i) => {
    const observed = visit(root, String(i), undefined, undefined, '', false, false)
    if (typeof observed === 'object') fullTree.push(observed)
  })
  return { nodes, nativeRefs, frameKeys, fullTree, textRuns }
}
