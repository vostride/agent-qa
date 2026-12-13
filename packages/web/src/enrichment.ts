// The page read: one evaluate per frame, which finds each snapshot node's element by order, box and
// role and reads what the tree leaves out. It is handed the frame's names and text strings and
// answers each from which it cuts the value of one of the frame's inputs of type password with what
// is left. A child frame is read through one of its own native refs or, where none of its nodes has
// one, through its iframe's; a frame no ref reaches is not read. A kept node with a native ref and
// no box that the frame's read left without an element, one that has nothing located inside it or
// one the walk could not place through a located descendant, costs one more call: a lookup by its
// own ref, which carries no strings. What comes back is narrowed field by field.

import type { Page } from 'playwright-core'
import type { ElementLabels, SelectedOption } from '@vostride/agent-qa-schema'
import {
  coerceAttribute,
  coerceBoolean,
  coerceSelectedOptions,
  coerceString,
  coerceStrings,
  coerceText,
  finiteNumber,
} from './coerce.js'
import { generationCandidate } from './generation-candidate.js'
import { readFrame } from './page/read-frame.js'
import type { ReadFramePayload } from './page/read-frame.js'
import { becomesElement } from './tree-reader.js'
import type { SnapshotFrame } from './tree-reader.js'

const LIMIT_KEYS = ['valuenow', 'valuemin', 'valuemax'] as const
const FLAG_ATTRIBUTES = ['ariaChecked', 'ariaPressed', 'ariaExpanded', 'ariaSelected'] as const
const FLAGS = ['checked', 'indeterminate', 'selected', 'open'] as const
// The snapshot has just listed a lookup's element, so it is found at once or it left the page,
// and Playwright waits the whole bound for one that left.
const LOOKUP_TIMEOUT_MS = 2_000

// A read through a ref the snapshot just listed: its own bound, or the caller's where that is
// shorter. A timeout of 0 is none to Playwright, so it is no shorter bound.
export function lookupTimeoutMs(callerBound: number | undefined): number {
  return callerBound !== undefined && callerBound > 0
    ? Math.min(callerBound, LOOKUP_TIMEOUT_MS)
    : LOOKUP_TIMEOUT_MS
}

// What the page read gave for one node. A field that is absent was not read or not given.
export interface NodeFacts {
  tag?: string
  inputType?: string
  autocomplete?: string[]
  enabled?: boolean
  focused?: boolean
  visible?: boolean
  labels?: ElementLabels
  limits?: Partial<Record<(typeof LIMIT_KEYS)[number], string>>
  password?: boolean
  holdsValue?: boolean
  value?: string
  selectedOptions?: SelectedOption[]
  multiple?: boolean
  valuetext?: string
  // The attribute as written, null when the element does not carry it.
  ariaChecked?: string | null
  ariaPressed?: string | null
  ariaExpanded?: string | null
  ariaSelected?: string | null
  checked?: boolean
  indeterminate?: boolean
  selected?: boolean
  open?: boolean
  // An input or a textarea whose display computes inline. Only the check of a record against its
  // node reads it.
  inline?: boolean
  // A native modal dialog, or a shown dialog or alertdialog with aria-modal="true". Set only when
  // true.
  modal?: boolean
}

// One frame's names and text strings from which its page read cut the value of one of its inputs of
// type password: each raw string, as the read was handed it, to what is left.
export interface CleanedStrings {
  names: ReadonlyMap<string, string>
  texts: ReadonlyMap<string, string>
}

interface FrameReadCount {
  nodes: number
  matched: number
  // False when the frame has no node, or has no native ref of its own and a key that names a place,
  // so no ref carries the read into it.
  reached: boolean
  failed: boolean
  // The lookups by a node's own ref, present when the frame made any.
  lookups?: number
  // The frame's document as its read gave it; absent when the frame was not reached, its read
  // failed or the value was no finite number.
  generation?: number
}

export interface FramesRead {
  // Keyed on the nodes' keys from `listFrameNodes`.
  facts: Map<string, NodeFacts>
  // One per frame, in the order of the frames given.
  frames: FrameReadCount[]
  // Keyed on the frames' keys: the strings from which each frame's read cut the value of one of its
  // inputs of type password, with what is left. A frame with no answer has no entry.
  cleaned: Map<string, CleanedStrings>
}

export interface ReadFramesOptions {
  // The bound of each child frame's read.
  timeoutMs?: number
}

function factsOf(record: object): NodeFacts {
  const field = (key: string): unknown => Reflect.get(record, key)
  const facts: NodeFacts = {}

  const tag = coerceString(field('tag'))
  if (tag !== undefined) facts.tag = tag
  const inputType = coerceString(field('inputType'))
  if (inputType !== undefined) facts.inputType = inputType
  const autocomplete = coerceStrings(field('autocomplete'))
  if (autocomplete !== undefined) facts.autocomplete = autocomplete

  const enabled = coerceBoolean(field('enabled'))
  if (enabled !== undefined) facts.enabled = enabled
  const focused = coerceBoolean(field('focused'))
  if (focused !== undefined) facts.focused = focused
  const visible = coerceBoolean(field('visible'))
  if (visible !== undefined) facts.visible = visible

  const labels: ElementLabels = {}
  const testId = coerceString(field('testId'))
  if (testId !== undefined) labels.testId = testId
  const ariaLabel = coerceString(field('ariaLabel'))
  if (ariaLabel !== undefined) labels.ariaLabel = ariaLabel
  const placeholder = coerceString(field('placeholder'))
  if (placeholder !== undefined) labels.placeholder = placeholder
  const title = coerceString(field('title'))
  if (title !== undefined) labels.title = title
  if (Object.keys(labels).length > 0) facts.labels = labels

  const limits: NonNullable<NodeFacts['limits']> = {}
  for (const key of LIMIT_KEYS) {
    const limit = coerceString(field(key))
    if (limit !== undefined) limits[key] = limit
  }
  if (Object.keys(limits).length > 0) facts.limits = limits

  const password = coerceBoolean(field('password'))
  if (password !== undefined) facts.password = password
  if (password === true) {
    const holdsValue = coerceBoolean(field('holdsValue'))
    if (holdsValue !== undefined) facts.holdsValue = holdsValue
  } else if (password === false) {
    // A record that does not say the field is no password field gives no value.
    const value = coerceText(field('value'))
    if (value !== undefined) facts.value = value
    const selectedOptions = coerceSelectedOptions(field('selectedOptions'))
    if (selectedOptions !== undefined) facts.selectedOptions = selectedOptions
    const valuetext = coerceText(field('valuetext'))
    if (valuetext !== undefined) facts.valuetext = valuetext
  }
  const multiple = coerceBoolean(field('multiple'))
  if (multiple !== undefined) facts.multiple = multiple

  for (const key of FLAG_ATTRIBUTES) {
    const attribute = coerceAttribute(field(key))
    if (attribute !== undefined) facts[key] = attribute
  }
  for (const key of FLAGS) {
    const flag = coerceBoolean(field(key))
    if (flag !== undefined) facts[key] = flag
  }
  const inline = coerceBoolean(field('inline'))
  if (inline !== undefined) facts.inline = inline
  if (coerceBoolean(field('modal')) === true) facts.modal = true
  return facts
}

const WHITESPACE = /\s/

// Whether `shown` is `handed` with characters removed, in order, each run of whitespace in
// `handed` read as one space. One pass over the two strings.
function isCutOf(handed: string, shown: string): boolean {
  let at = 0
  for (let i = 0; i < handed.length && at < shown.length; i++) {
    if (WHITESPACE.test(handed[i])) {
      while (i + 1 < handed.length && WHITESPACE.test(handed[i + 1])) i++
      if (shown[at] === ' ') at++
    } else if (handed[i] === shown[at]) {
      at++
    }
  }
  return at === shown.length
}

// The read's answer for the strings it was handed, narrowed pair by pair: the index of a handed
// string and that string with characters removed, in order, where a run of whitespace in the
// handed string may stand as one space, which is every form the search answers with. The read
// runs in the page's own world, so any other answer is dropped and its string stays as handed: a
// page cannot add a character to a name or a text through the answer, and can remove any. One
// answer is read for each handed string, the first pair that names its index, and one longer than
// the string is dropped before it is walked, so the check costs one pass over the handed strings
// whatever the answer holds. A kept answer is stored as it came.
function cleanedOf(answer: unknown, frame: SnapshotFrame): CleanedStrings | undefined {
  if (typeof answer !== 'object' || answer === null) return undefined
  const pairsOf = (list: unknown, handed: readonly string[] = []): Map<string, string> => {
    const strings = new Map<string, string>()
    if (!Array.isArray(list)) return strings
    const seen = new Set<number>()
    for (const pair of list) {
      if (!Array.isArray(pair)) continue
      const index: unknown = pair[0]
      const shown: unknown = pair[1]
      if (typeof index !== 'number' || typeof shown !== 'string') continue
      if (Number.isInteger(index) && index >= 0 && index < handed.length && !seen.has(index)) {
        seen.add(index)
        if (shown.length <= handed[index].length && isCutOf(handed[index], shown)) {
          strings.set(handed[index], shown)
        }
      }
    }
    return strings
  }
  const names = pairsOf(Reflect.get(answer, 'names'), frame.names)
  const texts = pairsOf(Reflect.get(answer, 'texts'), frame.texts)
  return names.size > 0 || texts.size > 0 ? { names, texts } : undefined
}

function childFrameTarget(page: Page, frame: SnapshotFrame) {
  if (frame.ref !== undefined) return page.getByRef(frame.ref)
  if (frame.key.startsWith('~')) return undefined
  const iframeRef = frame.key.slice(frame.key.lastIndexOf('/') + 1)
  return page.getByRef(iframeRef).contentFrame().locator('body')
}

// Reads every frame at once, one evaluate each: the main frame at the page, a child frame through
// `page.getByRef` on one of its own native refs, which Playwright sends to that frame, or, where
// none of its nodes has one, at its body inside the iframe whose native ref ends the frame's key.
// A frame with no native ref of its own whose key starts with `~` names a place, which no ref
// reaches, and is not read. Each evaluate is handed the frame's names and text strings, and the
// strings from which it cuts the value of one of the frame's inputs of type password are kept, with
// what is left, under the frame's key. Then each kept node with a native ref and no box that the
// frame's read left without a record, one that has nothing located inside it or one the walk could
// not place through a located descendant, is read through `page.getByRef` on its own ref, with no
// strings, a frame's lookups together, each with the lookup's own bound or the caller's where that
// is shorter.
export async function readFrames(
  page: Page,
  frames: readonly SnapshotFrame[],
  options: ReadFramesOptions = {},
): Promise<FramesRead> {
  const facts = new Map<string, NodeFacts>()
  const cleaned = new Map<string, CleanedStrings>()
  const lookupBound = { timeout: lookupTimeoutMs(options.timeoutMs) }

  const readOne = async (frame: SnapshotFrame, isMain: boolean): Promise<FrameReadCount> => {
    const count: FrameReadCount = {
      nodes: frame.nodes.length,
      matched: 0,
      reached: false,
      failed: false,
    }
    if (frame.nodes.length === 0) return count
    const target = isMain ? undefined : childFrameTarget(page, frame)
    if (!isMain && target === undefined) return count
    const payload: ReadFramePayload = {
      nodes: frame.nodes.map((node) => ({
        role: node.role,
        box: node.box ?? null,
        ...(node.descendant !== undefined ? { descendant: node.descendant } : {}),
      })),
      ...(isMain ? { documentRoot: true } : {}),
      candidate: generationCandidate(),
      ...(frame.names !== undefined && frame.names.length > 0 ? { names: frame.names } : {}),
      ...(frame.texts !== undefined && frame.texts.length > 0 ? { texts: frame.texts } : {}),
    }
    const bound = options.timeoutMs === undefined ? undefined : { timeout: options.timeoutMs }
    count.reached = true
    let raw: unknown
    try {
      raw = target === undefined
        ? await page.evaluate(readFrame, payload)
        : await target.evaluate(readFrame, payload, bound)
    } catch {
      // The read is best-effort: a frame that fails leaves its nodes unread, and no other frame.
      count.failed = true
      return count
    }
    if (typeof raw !== 'object' || raw === null) return count
    const generation = finiteNumber(Reflect.get(raw, 'generation'))
    if (generation !== undefined) count.generation = generation
    const strings = cleanedOf(Reflect.get(raw, 'cleaned'), frame)
    if (strings !== undefined) cleaned.set(frame.key, strings)
    const records: unknown = Reflect.get(raw, 'records')
    if (!Array.isArray(records)) return count
    const length = Math.min(records.length, frame.nodes.length)
    for (let i = 0; i < length; i++) {
      const record: unknown = records[i]
      if (typeof record !== 'object' || record === null) continue
      facts.set(frame.nodes[i].key, factsOf(record))
      count.matched++
    }

    const unplaced = frame.nodes.filter((node) =>
      node.ref !== undefined && becomesElement(node.role) && !facts.has(node.key))
    if (unplaced.length > 0) count.lookups = unplaced.length
    await Promise.all(unplaced.map(async (node) => {
      try {
        const own: unknown = await page.getByRef(String(node.ref))
          .evaluate(readFrame, { nodes: [], handed: true }, lookupBound)
        const records: unknown = typeof own === 'object' && own !== null
          ? Reflect.get(own, 'records')
          : undefined
        const record: unknown = Array.isArray(records) ? records[0] : undefined
        if (typeof record === 'object' && record !== null) facts.set(node.key, factsOf(record))
      } catch {
        // A lookup that fails leaves its node unread, as any failed read does.
      }
    }))
    return count
  }

  const counts = await Promise.all(frames.map((frame, i) => readOne(frame, i === 0)))
  return { facts, frames: counts, cleaned }
}
