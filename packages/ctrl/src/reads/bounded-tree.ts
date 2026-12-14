import type { ElementInfo } from '@vostride/agent-qa-schema'
import { structureOf } from '../grounding/structure.js'
import { stateTreeLines, webJson } from '../screen-builder.js'
import type { SecretRedactorPort } from '../secrets.js'
import type { CtrlObservation } from '../session/status.js'
import type { CtrlCoverage, CtrlPlace } from './coverage.js'
import { viewportPlacement } from './in-view.js'

export interface CtrlBoundedTreeRequest {
  observationId: string
  boxes?: boolean
  cap?: number
  save?: (frame: { tree: string }) => { id: string } | undefined
  secretRedactor?: SecretRedactorPort
}

type Where = Exclude<ReturnType<typeof viewportPlacement>[number], 'in'>

interface CollapsedRun {
  handle: string
  elements: number
  where: Where
  in?: CtrlPlace
  first: number
  last: number
}

interface Cut {
  cap: number
  inViewLeftOut: number
  runsLeftOut: number
  from?: CtrlPlace
}

type FullFrame =
  | { saved: true; id: string }
  | { saved: false; why: 'nothing-left-out' | 'no-save-function' | 'save-failed' }

export type CtrlBoundedTreeResult =
  | {
      kind: 'tree'
      tree: string
      elements: number
      inView: number
      collapsed: readonly CollapsedRun[]
      cut?: Cut
      fullFrame: FullFrame
      coverage: CtrlCoverage
    }
  | { kind: 'refused'; reason: 'observation-not-retained' | 'cap-invalid'; sentence: string }

function place({ role, name, ref }: ElementInfo, index: number): CtrlPlace {
  return { role, ...(name ? { name } : {}), ...(ref !== undefined ? { ref } : {}), index }
}

function label({ role, name }: CtrlPlace) {
  const kind = /^[a-z][\w.-]*$/i.test(role) ? role : webJson(role)
  return name === undefined ? kind : `${kind} ${webJson(name)}`
}

function summaryLine(run: CollapsedRun, depth: number) {
  const { elements, where, handle } = run
  const direction = where === 'left' || where === 'right' ? `${where} of` : where
  const what = elements === 1 ? 'element' : 'elements'
  // The real [read: r0-1] comes before any handle the container's name may contain.
  const inside = run.in ? ` in ${label(run.in)}` : ''
  return (
    `${'  '.repeat(depth)}- … ${elements} ${what} ${direction} the viewport ` +
    `[read: ${handle}]${inside}`
  )
}

function cutLine({ cap, inViewLeftOut, runsLeftOut, from }: Cut) {
  if (inViewLeftOut === 0 && runsLeftOut === 0) {
    return `… cut at ${cap} characters: text not printed`
  }
  const elements = inViewLeftOut === 1 ? 'element' : 'elements'
  const runs = runsLeftOut === 1 ? 'run' : 'runs'
  const start = from ? `, from ${label(from)} on` : ''
  return (
    `… cut at ${cap} characters: ${inViewLeftOut} in-view ${elements} and ` +
    `${runsLeftOut} collapsed ${runs} not printed${start}`
  )
}

interface ViewLine {
  text: string
  inViewIndex?: number
  summary?: boolean
}

function spendCap(lines: ViewLine[], cap: number, elements: readonly ElementInfo[]) {
  let remaining = cap
  const omitted = new Set<ViewLine>()
  const cut: Cut = { cap, inViewLeftOut: 0, runsLeftOut: 0 }

  // Spend on whole lines in two passes, then print the survivors in their original order.
  for (const summaries of [false, true]) {
    for (const line of lines) {
      if (Boolean(line.summary) !== summaries) continue
      remaining -= line.text.length
      if (remaining >= 0) continue
      omitted.add(line)
      if (line.summary) cut.runsLeftOut++
      if (line.inViewIndex !== undefined) {
        cut.inViewLeftOut++
        cut.from ??= place(elements[line.inViewIndex], line.inViewIndex)
      }
    }
  }
  if (!omitted.size) return { lines }
  return { lines: lines.filter((line) => !omitted.has(line)), cut }
}

function saveFrame(
  tree: string,
  leftOut: boolean,
  save: CtrlBoundedTreeRequest['save'],
): FullFrame {
  if (!leftOut) return { saved: false, why: 'nothing-left-out' }
  if (!save) return { saved: false, why: 'no-save-function' }
  try {
    const frame = save({ tree })
    if (frame) return { saved: true, id: frame.id }
  } catch {
    // The view is still useful when the caller cannot save its full frame.
  }
  return { saved: false, why: 'save-failed' }
}

type Observation = Pick<
  CtrlObservation,
  'id' | 'capturedAt' | 'state' | 'fullTree' | 'loaded' | 'notLoaded'
>

function viewLines(observation: Observation, boxes: boolean) {
  const { state } = observation
  const { elements } = state
  const { lines, tabs } = stateTreeLines(state, { boxes })
  const positions = viewportPlacement(observation)
  const structure = structureOf(elements)
  const kept = new Set<ElementInfo>()
  let inView = 0
  positions.forEach((where, index) => {
    if (where !== 'in') return
    inView++
    let element: ElementInfo | undefined = elements[index]
    while (element && !kept.has(element)) {
      kept.add(element)
      element = structure.parentOf(element)
    }
  })

  const collapsed: CollapsedRun[] = []
  const body: ViewLine[] = []
  for (const line of lines) {
    if (line.kind === 'text') {
      const { owner, before } = line
      const hidden =
        owner !== undefined
          ? !kept.has(elements[owner])
          : before !== undefined &&
            before > 0 &&
            !kept.has(elements[before - 1]) &&
            !kept.has(elements[before])
      if (!hidden) body.push({ text: line.text })
      continue
    }

    const first = line.index
    const position = positions[first]
    if (position === 'in') {
      body.push({ text: line.text, inViewIndex: first })
    } else if (kept.has(elements[first])) {
      body.push({ text: line.text })
    } else if (first === 0 || kept.has(elements[first - 1])) {
      let last = first
      let where: Where = position
      while (last + 1 < elements.length && !kept.has(elements[last + 1])) {
        last++
        if (positions[last] !== where) where = 'outside'
      }
      const ancestor = structure.ancestorsOf(elements[first]).find((parent) => kept.has(parent))
      const run: CollapsedRun = {
        handle: `r${first}-${last}`,
        elements: last - first + 1,
        where,
        ...(ancestor ? { in: place(ancestor, structure.indexOf(ancestor)) } : {}),
        first,
        last,
      }
      collapsed.push(run)
      body.push({ text: summaryLine(run, line.depth), summary: true })
    }
  }

  return { body, inView, collapsed, tabs }
}

export function boundedTree(
  observation: Observation,
  { boxes = false, cap, save }: CtrlBoundedTreeRequest,
  latest: boolean,
): CtrlBoundedTreeResult {
  if (cap !== undefined && (!Number.isInteger(cap) || cap <= 0)) {
    return {
      kind: 'refused',
      reason: 'cap-invalid',
      sentence: 'A cap is a whole number above zero. Nothing was built.',
    }
  }

  const { id, capturedAt, state, loaded, notLoaded = [] } = observation
  const { elements, metadata } = state
  const { body, inView, collapsed, tabs } = viewLines(observation, boxes)
  const { lines: shown, cut } = cap === undefined ? { lines: body } : spendCap(body, cap, elements)
  const leftOut = collapsed.length > 0 || cut !== undefined
  const fullFrame = saveFrame(state.tree, leftOut, save)
  let header =
    `[Viewport: ${metadata.viewportWidth}x${metadata.viewportHeight}] ` +
    `[${elements.length} elements, ${inView} in view]`
  if (leftOut) header += ` [full frame: ${fullFrame.saved ? fullFrame.id : 'not saved'}]`
  const tree = [
    header,
    ...shown.map(({ text }) => text),
    ...(cut ? [cutLine(cut)] : []),
    ...tabs.map(({ text }) => text),
  ].join('\n')

  return {
    kind: 'tree',
    tree,
    elements: elements.length,
    inView,
    collapsed,
    ...(cut ? { cut } : {}),
    fullFrame,
    coverage: {
      observation: { id, capturedAt, latest },
      searched: { scope: 'observation' },
      notSearched: cut
        ? [
            {
              kind: 'cap',
              cap: cut.cap,
              inViewLeftOut: cut.inViewLeftOut,
              runsLeftOut: cut.runsLeftOut,
            },
          ]
        : [],
      loaded: leftOut && loaded === 'loaded' ? 'partly-loaded' : loaded,
      notLoaded: [
        ...notLoaded,
        ...collapsed.map(({ handle, elements }) => ({
          kind: 'collapsed' as const,
          handle,
          elements,
        })),
      ],
    },
  }
}
