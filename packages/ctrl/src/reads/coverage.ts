import type { ObservedNode, ScreenState } from '@vostride/agent-qa-schema'
import type { CtrlObservation } from '../session/status.js'

export interface CtrlPlace {
  role: string
  name?: string
  ref?: string
  index?: number
}

export type CtrlLoaded = 'loaded' | 'partly-loaded' | 'not-reported'

export type CtrlNotSearched =
  | { kind: 'match-limit'; limit: number }
  | { kind: 'cap'; cap: number; inViewLeftOut: number; runsLeftOut: number }

export type CtrlNotLoaded =
  | { kind: 'frame-not-read'; why: 'failed' | 'unreachable'; at: CtrlPlace }
  | { kind: 'nodes-not-read'; count: number; at: readonly CtrlPlace[] }
  | { kind: 'busy'; at: CtrlPlace }
  | {
      kind: 'declares-more'
      what: 'items' | 'rows' | 'columns'
      declared: number | 'unknown'
      shown: number
      at: CtrlPlace
    }
  | { kind: 'collapsed'; handle: string; elements: number }

export interface CtrlCoverage {
  observation: { id: string; capturedAt: number; latest: boolean }
  searched:
    | { scope: 'observation' }
    | { scope: 'element'; at: CtrlPlace }
    | { scope: 'run'; handle: string }
  notSearched: readonly CtrlNotSearched[]
  loaded: CtrlLoaded
  notLoaded: readonly CtrlNotLoaded[]
}

export function mayReportAbsent(coverage: CtrlCoverage): boolean {
  return coverage.loaded === 'loaded' && coverage.notSearched.length === 0
}

function placeOf({ role, name, elementIndex: index }: ObservedNode, state: ScreenState): CtrlPlace {
  const ref = index === undefined ? undefined : state.elements[index]?.ref
  return {
    role,
    ...(name !== undefined ? { name } : {}),
    ...(index !== undefined ? { index } : {}),
    ...(ref !== undefined ? { ref } : {}),
  }
}

const tables = new Set(['table', 'grid', 'treegrid'])
const cells = new Set(['cell', 'gridcell', 'columnheader', 'rowheader'])

interface Counts {
  rows: number
  columns: number
  cells: number
}

export function loadedOf(
  { state, fullTree, frames }: Pick<CtrlObservation, 'state' | 'fullTree' | 'frames'>,
  scope?: number,
): Pick<CtrlCoverage, 'loaded' | 'notLoaded'> {
  if (!fullTree || !frames?.length) return { loaded: 'not-reported', notLoaded: [] }

  const byKey = new Map(frames.map((frame) => [frame.key, frame]))
  const framePlaces = new Map<string, CtrlPlace>()
  const busyFrames = new Set<string>()
  const unread: CtrlPlace[] = []
  const notLoaded: CtrlNotLoaded[] = []
  const whole = scope === undefined
  const main = frames[0].key
  const documentPlace = { role: 'document' }
  if (whole) framePlaces.set(main, documentPlace)

  function compare(
    node: ObservedNode,
    what: 'items' | 'rows' | 'columns',
    declared: number | undefined,
    shown: number,
  ) {
    if (declared === undefined || (declared !== -1 && declared <= shown)) return
    notLoaded.push({
      kind: 'declares-more',
      what,
      declared: declared === -1 ? 'unknown' : declared,
      shown,
      at: placeOf(node, state),
    })
  }

  function visit(
    node: ObservedNode,
    frame: string,
    framePlace: CtrlPlace,
    inside: boolean,
    underBusy: boolean,
  ): Counts {
    const atScope = !whole && node.elementIndex === scope
    const included = inside || atScope
    const declared = node.read?.declared
    const busy = declared?.busy === true
    // The iframe itself was read in the enclosing document. Only its children change frames.
    const childFrame = node.frameKey ?? frame
    const childPlace = node.frameKey === undefined ? framePlace : placeOf(node, state)
    if (included) {
      if (atScope) framePlaces.set(frame, framePlace)
      if (node.frameKey !== undefined) framePlaces.set(childFrame, childPlace)
      if (node.elementIndex !== undefined && !node.read && byKey.get(frame)?.read === 'read') {
        unread.push(placeOf(node, state))
      }
      if (busy) busyFrames.add(frame)
      if ((busy && !underBusy) || (atScope && declared?.holdsBusy)) {
        notLoaded.push({ kind: 'busy', at: placeOf(node, state) })
      }
    }

    // Counts travel back up the same walk. A row owns its cells and a table owns its rows.
    let rows = 0
    let columns = 0
    let cellCount = cells.has(node.role) ? 1 : 0
    let items = 0
    let size = 0
    for (const child of node.children ?? []) {
      if (typeof child === 'string') continue
      const counts = visit(child, childFrame, childPlace, included, underBusy || (included && busy))
      if (!included) continue
      const setSize = child.read?.declared?.setSize
      if (setSize !== undefined) {
        items++
        size = size === -1 || setSize === -1 ? -1 : Math.max(size, setSize)
      }
      if (tables.has(child.role) || child.role === 'iframe') continue
      rows += counts.rows
      columns = Math.max(columns, counts.columns)
      cellCount += counts.cells
    }
    if (included) {
      compare(node, 'rows', declared?.rowCount, rows)
      compare(node, 'columns', declared?.colCount, columns)
      compare(node, 'items', size, items)
    }
    return node.role === 'row'
      ? { rows: rows + 1, columns: Math.max(columns, cellCount), cells: 0 }
      : { rows, columns, cells: cellCount }
  }

  for (const root of fullTree) visit(root, main, documentPlace, whole, false)
  // An element missing from the whole tree never gives its frame a place.
  if (framePlaces.size === 0) return { loaded: 'not-reported', notLoaded: [] }
  for (const { key, read, busyRegions } of frames) {
    const place = framePlaces.get(key)
    if (!whole && !place) continue
    const at = place ?? { role: 'iframe' }
    if (read === 'failed' || read === 'unreachable') {
      notLoaded.push({ kind: 'frame-not-read', why: read, at })
    }
    if (whole && (busyRegions ?? 0) > 0 && !busyFrames.has(key)) {
      notLoaded.push({ kind: 'busy', at })
    }
  }
  if (unread.length) notLoaded.push({ kind: 'nodes-not-read', count: unread.length, at: unread })
  return { loaded: notLoaded.length ? 'partly-loaded' : 'loaded', notLoaded }
}

export function coverageLines(coverage: CtrlCoverage, quote: (text: string) => string): string[] {
  const { observation, searched, notSearched, loaded, notLoaded } = coverage
  const lines: string[] = []
  function place({ role, name }: CtrlPlace) {
    const label = /^[a-z][\w.-]*$/i.test(role) ? role : quote(role)
    return name === undefined ? label : `${label} ${quote(name)}`
  }

  if (!observation.latest) {
    lines.push(`answered from observation ${observation.id}, which is not the latest`)
  }
  if (searched.scope === 'element') lines.push(`not searched: outside ${place(searched.at)}`)
  for (const gap of notSearched) {
    if (gap.kind === 'match-limit') {
      lines.push(`not searched: what follows the first ${gap.limit} matches`)
    } else {
      lines.push(
        `not searched: cut at ${gap.cap} characters: ${gap.inViewLeftOut} in-view elements and ` +
          `${gap.runsLeftOut} collapsed runs not printed`,
      )
    }
  }
  for (const gap of notLoaded) {
    switch (gap.kind) {
      case 'frame-not-read': {
        const why =
          gap.why === 'failed' ? 'could not be read' : 'takes no pointer input and was not read'
        lines.push(`not loaded: ${place(gap.at)} ${why}`)
        break
      }
      case 'nodes-not-read': {
        const from = gap.at.length ? `, from ${place(gap.at[0])}` : ''
        const what = gap.count === 1 ? 'element' : 'elements'
        const why = 'whose value and state the page read did not reach'
        lines.push(`not loaded: ${gap.count} ${what} ${why}${from}`)
        break
      }
      case 'busy':
        lines.push(`not loaded: ${place(gap.at)} is busy`)
        break
      case 'declares-more': {
        const total = gap.declared === 'unknown' ? 'an unknown number of' : gap.declared
        lines.push(`not loaded: ${place(gap.at)} shows ${gap.shown} of ${total} ${gap.what}`)
        break
      }
      case 'collapsed': {
        const what = gap.elements === 1 ? 'element' : 'elements'
        lines.push(`not loaded: ${gap.elements} ${what} in collapsed run ${gap.handle}`)
        break
      }
    }
  }
  if (loaded === 'not-reported') {
    lines.push('loaded: not reported, searched the hierarchy the driver returned')
  }
  return lines
}
