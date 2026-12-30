import type { Look, PageNode } from '@vostride/engine/context'
import type { Reading } from '@vostride/protocol/worker'

// Keep only the outcome. The worker adds the identity and evidence of this observation.
type Evidence = Exclude<keyof Reading, 'state'>
export type Selection<T extends Reading = Reading> = T extends Reading ? Omit<T, Evidence> : never
export type Problem = Exclude<Selection, { state: 'read' }>

export const read = (value: unknown) => ({ state: 'read', value: JSON.stringify(value) } as const)
export const unread = (reason: string) => ({ state: 'not read', reason } as const)
export const placeMissing = (reason: string) => ({ state: 'not read', reason, placeMissing: true } as const)
export const refused = (reason: string) => ({ state: 'not there', reason } as const)
export const missing = (anchor?: string) => anchor ? { state: 'not there', anchor } as const : { state: 'not there' } as const
export const many = { state: 'more than one' } as const

export function* nodes(tree: PageNode[]): Generator<PageNode> {
  for (const node of tree) {
    yield node
    yield* nodes(node.children)
  }
}

export function pageProblem(page: Look, path?: string, message = false) {
  const { status = 200, notLoaded } = page
  const answer = 'The page answered with HTTP ' + status + '.'
  // An app that refuses a form answers with a whole page. A page that it refuses to open lacks what somebody
  // asked for, but shows a message, and so does one where a part did not load.
  const answered = notLoaded.some(f => f.kind === 'refused' && f.path === page.path && f.status === status)
  if (status >= 400 && status < 500 && !answered && !message) return refused(answer)
  if (path !== undefined) {
    const expected = new URL(path, 'http://localhost')
    if (expected.pathname + expected.search + expected.hash !== page.path) return unread('A different page opened.')
  }
  if (page.empty || !page.tree.length) return unread('The page is empty.')
  if (status >= 500) return unread(answer)
  if (message) return
  if (notLoaded.some(f => f.kind !== 'refused') || page.scriptErrors.length) return unread('The page did not load completely.')
  if (nodes(page.tree).some(node => node.role === 'iframe')) return unread('The contents of a frame were not read.')
}

export function inScope({ headings, record: entry }: PageNode, heading?: string, record?: string, below = false) {
  const at = heading === undefined ? -1 : headings.lastIndexOf(heading)
  return (heading === undefined || headings.at(-1) === heading || (below && at >= 0))
    && (record === undefined || entry === record || headings.slice(0, at).includes(record))
}
