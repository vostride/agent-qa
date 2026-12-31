import type { Look } from '@vostride/engine/context'
import { nodes } from '@vostride/engine/scope'
import type { Reading } from '@vostride/protocol/worker'

// Keep only the outcome. The worker adds the identity and evidence of this observation.
type Evidence = Exclude<keyof Reading, 'state'>
export type Selection<T extends Reading = Reading> = T extends Reading ? Omit<T, Evidence> : never
export type Problem = Exclude<Selection, { state: 'read' }>

export const read = (value: unknown) => ({ state: 'read', value: JSON.stringify(value) } as const)
export const unread = (reason: string) => ({ state: 'not read', reason } as const)
export const refused = (reason: string) => ({ state: 'not there', reason } as const)
export const missing = (anchor?: string) => anchor ? { state: 'not there', anchor } as const : { state: 'not there' } as const
export const many = { state: 'more than one' } as const
export const incomplete = unread('The page did not load completely.')
export const partial = (page: Look) => page.notLoaded.some(f => f.kind !== 'refused')
export const placeMissing = (page: Look, reason: string) => partial(page) ? incomplete : { state: 'not read', reason, placeMissing: true } as const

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
  // A failed background response can leave a usable page. Only what is present can be read there.
  if (page.scriptErrors.length || notLoaded.some(f => f.kind !== 'refused' && (f.kind !== 'response' || f.status < 500))) return incomplete
  if (nodes(page.tree).some(node => node.role === 'iframe')) return unread('The contents of a frame were not read.')
}
