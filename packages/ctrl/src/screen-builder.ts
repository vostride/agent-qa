// The one producer of screen states, their names and tree rendering, so identity matches across
// platforms. Refs are the caller's when it gives them, and a node it gives none for has none;
// with no refs given every node is numbered here.

import {
  asRef,
  isToggleElement,
  normalizeAccessibleName,
  type BoundingBox,
  type ElementBounds,
  type ElementHierarchy,
  type ElementInfo,
  type ElementLabels,
  type ElementState,
  type NoRefReason,
  type Platform,
  type Point,
  type Ref,
  type ScreenState,
  type ScreenStateMetadata,
  type ScreenStateMetadataBase,
  type ScreenTab,
  type ScreenTextRun,
  type ScrollContext,
  type SelectedOption,
  type ValueStatus,
} from '@vostride/agent-qa-schema'
import { ROW_CONTAINER_ROLES } from './grounding/row-text.js'
import { structureOf } from './grounding/structure.js'

// Structural links are indices, because the refs are known only once the builder has them all.
export interface InterimNode {
  /** Schema role vocabulary — adapters map native roles BEFORE the builder. */
  role: string
  /** Raw accessible name; the builder normalizes it (ElementInfo.name = name ?? ''). */
  name?: string
  value?: string
  valueStatus?: ValueStatus
  holdsValue?: boolean
  selectedOptions?: SelectedOption[]
  /** Index of the nearest INCLUDED ancestor in the same nodes array. */
  parentIndex?: number
  bounds?: { x: number; y: number; width: number; height: number }
  /** Optional; the builder derives the geometric center from bounds when absent. */
  center?: { x: number; y: number }
  // Only real platform signals; absent booleans take documented defaults, never fabricated values.
  state?: Partial<ElementState>
  labels?: ElementLabels
  /** Raw platform bag, passed through to ElementInfo.attributes (default {}). */
  attributes?: Record<string, string>
  /** Static text folded in from children that are not nodes; copied to ElementInfo.text. */
  text?: string
  /** Adapter-private hint (e.g. android class / XCUI type); the builder ignores it. */
  nativeType?: string
  // The builder maps `containerIndex` to the container's Ref.
  scrollContext?: { containerIndex?: number; offsetX: number; offsetY: number }
  // The adapter's reason for a node it hands no ref; read only when the caller hands in refs.
  noRef?: NoRefReason
}

export interface BuildScreenStateInput {
  platform: Platform
  /** Document order — the default ref numbering follows it. */
  nodes: InterimNode[]
  // Index-aligned with `nodes`; the web adapter passes the refs its session issued, and a node
  // with no entry gets no ref.
  refs?: readonly (Ref | undefined)[]
  viewport: { width: number; height: number }
  // Exact on web, best-effort on mobile from scrollable-node bounds.
  scroll: { offsetX: number; offsetY: number; contentWidth: number; contentHeight: number }
  coordSpace: 'viewport' | 'content' | 'screen'
  /** Caller-supplied — keeps the builder pure and deterministic. */
  timestamp: number
  url?: string
  // The page's text runs, in document order; only the web adapter has them.
  textRuns?: ScreenTextRun[]
  // The session's tabs in order; only the web adapter has them.
  tabs?: ScreenTab[]
}

// `index` is the live node's place in the input array, private to execute-time resolution.
export interface RefBinding {
  index: number
}

export interface BuildScreenStateResult {
  /** Schema type — never redefined. */
  state: ScreenState
  /** Execute-time ref -> live-node resolution; stays adapter-private. */
  binding: Record<Ref, RefBinding>
}

// `full` carries the real image dimensions; `textOnly` attaches no image.
export type CaptureStamp =
  | { mode: 'full'; imageWidth: number; imageHeight: number }
  | { mode: 'textOnly' }

function deriveState(signals: Partial<ElementState> | undefined): ElementState {
  const s = signals ?? {}
  const state: ElementState = {
    enabled: s.enabled ?? true,
    focused: s.focused ?? false,
    visible: s.visible ?? true,
  }
  if (s.selected !== undefined) state.selected = s.selected
  if (s.checked !== undefined) state.checked = s.checked
  if (s.editable !== undefined) state.editable = s.editable
  if (s.clickable !== undefined) state.clickable = s.clickable
  if (s.expanded !== undefined) state.expanded = s.expanded
  if (s.pressed !== undefined) state.pressed = s.pressed
  if (s.checkedMixed !== undefined) state.checkedMixed = s.checkedMixed
  if (s.pressedMixed !== undefined) state.pressedMixed = s.pressedMixed
  return state
}

function centerOf(bounds: BoundingBox): Point {
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }
}

/**
 * Assemble a schema v2 ScreenState plus an adapter-private ref->node binding from a
 * platform-neutral interim node list. Pure and deterministic: identical input always
 * yields byte-identical output.
 */
export function buildScreenState(input: BuildScreenStateInput): BuildScreenStateResult {
  const { nodes } = input

  // Pass 0: the refs the caller gave, gaps included, else e1..eN in document order.
  const refs: readonly (Ref | undefined)[] =
    input.refs ?? nodes.map((_, i) => asRef(`e${i + 1}`))

  // Pass 1: invert parentIndex links into child lists.
  const childIndices: Array<number[]> = nodes.map(() => [])
  for (let i = 0; i < nodes.length; i++) {
    const parentIndex = nodes[i].parentIndex
    if (parentIndex !== undefined && parentIndex >= 0 && parentIndex < nodes.length) {
      childIndices[parentIndex].push(i)
    }
  }

  // Pass 2: assemble elements, refMap, and binding.
  const elements: ElementInfo[] = []
  const refMap: Record<Ref, ElementBounds> = {}
  const binding: Record<Ref, RefBinding> = {}

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]
    const ref = refs[i]
    const name = node.name ?? ''
    const nameNormalized = normalizeAccessibleName(name)

    if (ref !== undefined) binding[ref] = { index: i }

    const bounds: BoundingBox | undefined = node.bounds
    const center: Point | undefined =
      node.center ?? (bounds !== undefined ? centerOf(bounds) : undefined)

    const parentIndex =
      node.parentIndex !== undefined &&
      node.parentIndex >= 0 &&
      node.parentIndex < nodes.length
        ? node.parentIndex
        : undefined
    const children = childIndices[i]
    // A ref link is written only where both ends have a ref; the index links always.
    const parentRef =
      ref !== undefined && parentIndex !== undefined ? refs[parentIndex] : undefined
    const childRefs =
      ref !== undefined
        ? children.map((child) => refs[child]).filter((child) => child !== undefined)
        : []
    const hierarchy: ElementHierarchy | undefined =
      parentIndex !== undefined || children.length > 0
        ? {
            ...(parentIndex !== undefined
              ? { ...(parentRef !== undefined ? { parentRef } : {}), parentIndex }
              : {}),
            ...(children.length > 0
              ? { ...(childRefs.length > 0 ? { childRefs } : {}), childIndices: children }
              : {}),
          }
        : undefined

    const element: ElementInfo = {
      ...(ref !== undefined ? { ref } : { noRef: node.noRef ?? 'unknown' }),
      role: node.role,
      name,
      nameNormalized,
      state: deriveState(node.state),
      labels: node.labels ?? {},
      attributes: node.attributes ?? {},
      ...(node.value !== undefined ? { value: node.value } : {}),
      ...(node.valueStatus !== undefined ? { valueStatus: node.valueStatus } : {}),
      ...(node.holdsValue !== undefined ? { holdsValue: node.holdsValue } : {}),
      ...(node.selectedOptions !== undefined ? { selectedOptions: node.selectedOptions } : {}),
      ...(bounds !== undefined ? { bounds } : {}),
      ...(center !== undefined ? { center } : {}),
      ...(hierarchy !== undefined ? { hierarchy } : {}),
      ...(node.text !== undefined && node.text.length > 0 ? { text: node.text } : {}),
    }
    elements.push(element)

    // A node with a ref and bounds gets a refMap entry; any other gets none, never zero geometry.
    if (ref !== undefined && bounds !== undefined && center !== undefined) {
      const entry: ElementBounds = { bounds, center }
      if (node.scrollContext !== undefined) {
        const containerIndex = node.scrollContext.containerIndex
        const container =
          containerIndex !== undefined && containerIndex >= 0 && containerIndex < nodes.length
            ? refs[containerIndex]
            : undefined
        const scrollContext: ScrollContext = {
          offsetX: node.scrollContext.offsetX,
          offsetY: node.scrollContext.offsetY,
          ...(container !== undefined ? { container } : {}),
        }
        entry.scrollContext = scrollContext
      }
      refMap[ref] = entry
    }
  }

  // The builder always stamps the honest observe-time modality: textOnly (no image
  // attached yet). The loop upgrades to `full` after compression via stampCaptureMode.
  const metadata: ScreenStateMetadata = {
    captureMode: 'textOnly',
    coordSpace: input.coordSpace,
    viewportWidth: input.viewport.width,
    viewportHeight: input.viewport.height,
    scroll: {
      offsetX: input.scroll.offsetX,
      offsetY: input.scroll.offsetY,
      contentWidth: input.scroll.contentWidth,
      contentHeight: input.scroll.contentHeight,
    },
  }

  const state: ScreenState = {
    platform: input.platform,
    tree: '',
    elements,
    refMap,
    timestamp: input.timestamp,
    metadata,
    ...(input.url !== undefined ? { url: input.url } : {}),
    ...(input.textRuns !== undefined ? { textRuns: input.textRuns } : {}),
    ...(input.tabs !== undefined ? { tabs: input.tabs } : {}),
  }
  state.tree = renderStateTree(state)

  return { state, binding }
}

const LINE_BREAKS = /\s*[\r\n\u2028\u2029]+\s*/g
function isRowContainer(element: ElementInfo): boolean {
  return ROW_CONTAINER_ROLES.includes(element.role)
}

function oneLineText(element: ElementInfo): string | undefined {
  return element.text?.replace(LINE_BREAKS, ' ') || undefined
}

function renderedRowText(element: ElementInfo): string | undefined {
  return isRowContainer(element) ? oneLineText(element) : undefined
}

const tidy = (text: string): string => text.replace(/\s+/g, ' ').trim()

// A row container and an element with no child elements keep their text on their line; any other
// element prints the runs it owns as lines of their own, unless its text only repeats its name.
function keepsTextOnItsLine(element: ElementInfo): boolean {
  return isRowContainer(element) || (element.hierarchy?.childIndices?.length ?? 0) === 0
}

// The element's whole text is compared, never one run, so runs that together differ all print.
function repeatsName(element: ElementInfo): boolean {
  const text = oneLineText(element)
  return text !== undefined && tidy(text) === tidy(element.name)
}

// A text that only repeats the name prints neither on the line nor as lines of its runs. With no
// run of its own on the state an element prints its text on its line, so a state built without
// runs loses none.
function webLineText(element: ElementInfo, ownsRuns: boolean): string | undefined {
  const text = oneLineText(element)
  if (text === undefined || repeatsName(element)) return undefined
  return keepsTextOnItsLine(element) || !ownsRuns ? text : undefined
}

function treeHeader(elements: readonly ElementInfo[], metadata: ScreenStateMetadata): string {
  return `[Viewport: ${metadata.viewportWidth}x${metadata.viewportHeight}] [${elements.length} elements]`
}

export function oneLineName(name: string): string {
  return name.replace(LINE_BREAKS, ' ')
}

export function quotedName(name: string): string {
  return webJson(oneLineName(name))
}

// Both grammars use the same head, with the box when requested.
function lineHead(element: ElementInfo, depth: number, boxes: boolean, quote: Quote): string {
  let line = `${'  '.repeat(depth)}- ${element.role}`
  if (element.name) line += ` ${quote(oneLineName(element.name))}`
  if (element.ref !== undefined) line += ` [ref=${element.ref}]`
  if (boxes && element.bounds) {
    const b = element.bounds
    line += ` @(${b.x},${b.y} ${b.width}x${b.height})`
  }
  return line
}

function lineMarks(element: ElementInfo): string {
  let marks = ''
  if (!element.state.enabled) marks += ' [disabled]'
  if (element.state.visible === false) marks += ' [offscreen]'
  if (element.state.checked === true && isToggleElement(element)) marks += ' [checked]'
  if (element.state.selected === true) marks += ' [selected]'
  if (element.state.editable === true) marks += ' [editable]'
  return marks
}

const NO_REF_MARKS: Readonly<Record<NoRefReason, string>> = {
  'zero-size': ' [no ref: zero size]',
  'no-pointer-input': ' [no ref: no pointer input]',
  unknown: ' [no ref]',
}

function invalidMark(invalid: string | undefined): string {
  switch (invalid) {
    case 'true':
      return ' [invalid]'
    case 'grammar':
      return ' [invalid=grammar]'
    case 'spelling':
      return ' [invalid=spelling]'
    default:
      return ''
  }
}

const BARE_NUMBER = /^-?\d+(\.\d+)?$/

// A flag prints either way only where it was read: a flag that is absent prints nothing, and a
// mixed marker prints in its flag's place. The order is fixed; the marks whose fact had no mark
// before come after `[editable]`.
function webLineMarks(element: ElementInfo): string {
  const { state, attributes } = element
  let marks = ''
  if (!state.enabled) marks += ' [disabled]'
  if (state.visible === false) marks += ' [offscreen]'
  if (state.checkedMixed === true) marks += ' [checked=mixed]'
  else if (state.checked !== undefined) marks += state.checked ? ' [checked]' : ' [unchecked]'
  if (state.selected !== undefined) marks += state.selected ? ' [selected]' : ' [unselected]'
  if (state.editable === true) marks += ' [editable]'
  // A state read back from a store can carry a reason the type does not name.
  if (element.ref === undefined) {
    marks += NO_REF_MARKS[element.noRef ?? 'unknown'] ?? NO_REF_MARKS.unknown
  }
  if (state.expanded !== undefined) marks += state.expanded ? ' [expanded]' : ' [collapsed]'
  if (state.pressedMixed === true) marks += ' [pressed=mixed]'
  else if (state.pressed !== undefined) marks += state.pressed ? ' [pressed]' : ' [unpressed]'
  if (state.focused) marks += ' [focused]'
  marks += invalidMark(attributes.invalid)
  const level = attributes.level
  if (level !== undefined && BARE_NUMBER.test(level)) marks += ` [level=${level}]`
  if (attributes.modal === 'true') marks += ' [modal]'
  return marks
}

type Quote = (text: string) => string

// Quoters on the same line record the plain strings in print order.
function recordingQuoter(
  toJson: Quote,
  printed: string[] = [],
): { quote: Quote; printed: string[] } {
  return {
    printed,
    quote: (text) => {
      printed.push(text)
      return toJson(text)
    },
  }
}

// Page text is a JSON string, so app text with a quote, a backslash or a line break cannot forge a
// ref or a line. JSON leaves the other line terminators raw, so they are escaped too.
export const webJson: Quote = (text) =>
  JSON.stringify(text).replace(/[\u0085\u2028\u2029]/g, (c) =>
    `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )

function webPlaceholder(element: ElementInfo): string | undefined {
  const placeholder = element.attributes.placeholder ?? element.labels.placeholder
  if (placeholder === undefined || tidy(placeholder) === tidy(element.name)) return undefined
  return placeholder
}

function chosenOptions(options: readonly SelectedOption[], quote: Quote): string {
  if (options.length === 0) return 'no option chosen'
  return options
    .map(({ label, value }) =>
      value === label ? quote(label) : `${quote(label)} (option value ${quote(value)})`,
    )
    .join(', ')
}

// The words outside quotes are agent-qa's; whatever the page wrote is a JSON string, and a value is
// never collapsed or cut.
function valueForm(element: ElementInfo, quote: Quote): string | undefined {
  if (element.valueStatus === 'withheld') {
    if (element.holdsValue === undefined) return 'withheld'
    return element.holdsValue ? 'withheld, holds a value' : 'withheld, empty'
  }
  if (element.valueStatus === 'not-read') return 'not read'
  if (element.selectedOptions !== undefined) return chosenOptions(element.selectedOptions, quote)
  if (element.value !== undefined) return quote(element.value)
  const valuenow = element.attributes.valuenow
  return valuenow !== undefined ? quote(valuenow) : undefined
}

// A limit the page wrote prints bare only as a plain number, so it cannot write a mark.
const limitForm = (limit: string, quote: Quote): string =>
  BARE_NUMBER.test(limit) ? limit : quote(limit)

function webLineFacts(element: ElementInfo, quote: Quote): string {
  const { attributes } = element
  let facts = ''
  if (attributes.url !== undefined) facts += ` url: ${quote(attributes.url)}`
  const placeholder = webPlaceholder(element)
  if (placeholder !== undefined) facts += ` placeholder: ${quote(placeholder)}`
  const value = valueForm(element, quote)
  if (value !== undefined) facts += ` value: ${value}`
  if (attributes.valuetext !== undefined) facts += ` valuetext: ${quote(attributes.valuetext)}`
  if (attributes.valuemin !== undefined) facts += ` min: ${limitForm(attributes.valuemin, quote)}`
  if (attributes.valuemax !== undefined) facts += ` max: ${limitForm(attributes.valuemax, quote)}`
  return facts
}

interface PrintedLine {
  text: string
  depth: number
  printed: string[]
}

type TreeLine = PrintedLine &
  ({ kind: 'element'; index: number } | { kind: 'text'; owner?: number; before?: number })

interface StateTreeLines {
  header: string
  lines: TreeLine[]
  tabs: PrintedLine[]
}

function joinTree({ header, lines, tabs }: StateTreeLines): string {
  return [header, ...lines.map((line) => line.text), ...tabs.map((tab) => tab.text)].join('\n')
}

// The grammar Android and iOS read: the header, then one line per element at its depth.
export function renderScreenTree(
  elements: ElementInfo[],
  metadata: ScreenStateMetadata,
): string {
  return joinTree(renderSharedTree(elements, metadata, true))
}

function renderSharedTree(
  elements: ElementInfo[],
  metadata: ScreenStateMetadata,
  boxes: boolean,
): StateTreeLines {
  const structure = structureOf(elements)
  const lines = elements.map((element, index): TreeLine => {
    const { quote: quoteName, printed } = recordingQuoter(webJson)
    const { quote: quoteRow } = recordingQuoter(JSON.stringify, printed)
    const depth = structure.ancestorsOf(element).length
    const rowText = renderedRowText(element)
    const text =
      lineHead(element, depth, boxes, quoteName) +
      lineMarks(element) +
      (rowText !== undefined ? ` text: ${quoteRow(rowText)}` : '')
    return { kind: 'element', index, depth, text, printed }
  })
  return { header: treeHeader(elements, metadata), lines, tabs: [] }
}

// The web grammar adds the page's text. A run under no kept element prints on its own line with no
// indent, and a run whose owner prints its runs one level deeper than the owner; each goes before
// the line of the element it comes before, or after the last line. A text line is no element and is
// not counted in the header.
function renderWebTree(state: ScreenState, boxes: boolean): StateTreeLines {
  const { elements } = state
  const structure = structureOf(elements)
  const depthOf = (element: ElementInfo): number => structure.ancestorsOf(element).length

  const owning = new Set<ElementInfo>()
  const textBefore: TreeLine[][] = elements.map(() => [])
  const trailing: TreeLine[] = []
  for (const run of state.textRuns ?? []) {
    const owner = run.owner === undefined ? undefined : elements[run.owner]
    if (owner !== undefined) {
      owning.add(owner)
      if (keepsTextOnItsLine(owner) || repeatsName(owner)) continue
    }
    const depth = owner === undefined ? 0 : depthOf(owner) + 1
    const at = Number.isInteger(run.before) && run.before >= 0 ? textBefore[run.before] : undefined
    const { quote, printed } = recordingQuoter(webJson)
    const destination = at ?? trailing
    destination.push({
      kind: 'text',
      depth,
      text: `${'  '.repeat(depth)}- text ${quote(run.text)}`,
      printed,
      ...(owner !== undefined ? { owner: run.owner } : {}),
      ...(at !== undefined ? { before: run.before } : {}),
    })
  }

  const lines = elements.flatMap((element, index): TreeLine[] => {
    const { quote, printed } = recordingQuoter(webJson)
    const depth = depthOf(element)
    const ownText = webLineText(element, owning.has(element))
    const text =
      lineHead(element, depth, boxes, quote) +
      webLineMarks(element) +
      webLineFacts(element, quote) +
      (ownText !== undefined ? ` text: ${quote(ownText)}` : '')
    return [...textBefore[index], { kind: 'element', index, depth, text, printed }]
  })
  return {
    header: treeHeader(elements, state.metadata),
    lines: lines.concat(trailing),
    tabs: tabLines(state.tabs),
  }
}

// The tab list is the last block. In an entry agent-qa's words come first and the page's title and
// address last, so nothing a page wrote can be read as an index or the acting mark.
function tabLines(tabs: readonly ScreenTab[] | undefined): PrintedLine[] {
  if (tabs === undefined) return []
  return [
    { text: 'Tabs:', depth: 0, printed: [] },
    ...tabs.map(({ index, title, url, acting }) => {
      const { quote, printed } = recordingQuoter(webJson)
      const mark = acting ? ' [acting]' : ''
      const titleForm = title === undefined ? 'title not read' : quote(title)
      return { text: `  ${index}.${mark} ${titleForm} ${quote(url)}`, depth: 1, printed }
    }),
  ]
}

// The one place a state's grammar is chosen, by its platform alone.
export function stateTreeLines(state: ScreenState, { boxes = true } = {}): StateTreeLines {
  return state.platform === 'web'
    ? renderWebTree(state, boxes)
    : renderSharedTree(state.elements, state.metadata, boxes)
}

export function renderStateTree(state: ScreenState): string {
  return joinTree(stateTreeLines(state))
}

// The plain form of every JSON string in print order, starting each element's line with its
// name when present. The tree prints agent-qa's own words bare.
export function plainTreeStrings(state: ScreenState): string[] {
  const { lines, tabs } = stateTreeLines(state)
  return [...lines, ...tabs].flatMap((line) => line.printed)
}

// Builds fresh metadata and a new ScreenState; the input is never mutated.
export function stampCaptureMode(state: ScreenState, capture: CaptureStamp): ScreenState {
  const base: ScreenStateMetadataBase = {
    coordSpace: state.metadata.coordSpace,
    viewportWidth: state.metadata.viewportWidth,
    viewportHeight: state.metadata.viewportHeight,
    scroll: {
      offsetX: state.metadata.scroll.offsetX,
      offsetY: state.metadata.scroll.offsetY,
      contentWidth: state.metadata.scroll.contentWidth,
      contentHeight: state.metadata.scroll.contentHeight,
    },
  }

  const metadata: ScreenStateMetadata =
    capture.mode === 'full'
      ? { ...base, captureMode: 'full', imageWidth: capture.imageWidth, imageHeight: capture.imageHeight }
      : { ...base, captureMode: 'textOnly' }

  return { ...state, metadata }
}
