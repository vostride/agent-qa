import type { PageNode } from './context.ts'

export function* nodes(tree: PageNode[]): Generator<PageNode> {
  for (const node of tree) {
    yield node
    yield* nodes(node.children)
  }
}

export function inScope({ headings, record: entry }: PageNode, heading?: string, record?: string, below = false) {
  const at = heading === undefined ? -1 : headings.lastIndexOf(heading)
  return (heading === undefined || headings.at(-1) === heading || (below && at >= 0))
    && (record === undefined || entry === record || headings.slice(0, at).includes(record))
}

export const noRow = (record: string) => `No row matches “${record}”.`

const cells = new Set(['cell', 'gridcell', 'rowheader'])

function matchesRow(row: PageNode, record: string) {
  if (row.children.every(cell => cell.role === 'columnheader')) return false
  // An icon can have different visible text and accessible name. The latter is what look shows.
  return row.text === record || row.name === record ||
    row.children.some(cell => cells.has(cell.role) && (cell.text === record || cell.name === record))
}

// Count rows before filtering by control. Only one of two matching rows might have the button.
export function scope(tree: PageNode[], place?: { heading?: string, record?: string }, below = false) {
  const { heading, record } = place ?? {}
  const matches = (node: PageNode) => inScope(node, heading, record, below)
  if (!record) return { matches }
  const [row, other] = nodes(tree).filter(node => node.role === 'row' &&
    inScope(node, heading, undefined, below) && matchesRow(node, record)).take(2)
  if (other) return { because: `More than one row matches “${record}”.` }
  if (!row) return { matches }

  // Keep the actual row. Adjacent cells can spell the same whole text in two different rows.
  const members = new Set<PageNode>()
  function include(node: PageNode) {
    members.add(node)
    for (const child of node.children) if (child.role !== 'row') include(child)
  }
  include(row)
  return { row, matches: (node: PageNode) => members.has(node) && inScope(node, heading, undefined, below) }
}
