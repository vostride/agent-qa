import type { Look } from '@vostride/engine/context'
import { nodes } from '@vostride/engine/scope'
import { hasFailedResource, isFormRefusal, type Reading } from '@vostride/protocol/worker'

// Keep only the outcome. The worker adds the identity and evidence of this observation.
type Evidence = Exclude<keyof Reading, 'state'>
export type Selection<T extends Reading = Reading> = T extends Reading ? Omit<T, Evidence> : never
export type Problem = Exclude<Selection, { state: 'read' }>

export const read = (value: unknown) => ({ state: 'read', value: JSON.stringify(value) } as const)
export const unread = (reason: string) => ({ state: 'not read', reason } as const)
export const notFound = (reason: string) => ({ ...unread(reason), notFound: 'place' } as const)
export const refused = (reason: string) => ({ state: 'not there', reason } as const)
export const missing = (anchor?: string) => anchor ? { state: 'not there', anchor } as const : { state: 'not there' } as const
export const many = { state: 'more than one' } as const
const unfinished = 'The page did not load completely.'
export const incomplete = { ...unread(unfinished), notFound: 'item' } as const
export const emptyList = { ...unread(unfinished), notFound: 'entries' } as const

export function placeMissing(page: Look, reason: string) {
  return notFound(hasFailedResource(page) ? unfinished : reason)
}

export function pageProblem(page: Look, path?: string, message = false) {
  const { status = 200 } = page
  const answer = 'The page answered with HTTP ' + status + '.'
  // A form refusal is a whole page. A failed navigation may still show a message.
  if (status >= 400 && status < 500 && !isFormRefusal(page) && !message) return refused(answer)
  if (path !== undefined) {
    const expected = new URL(path, 'http://localhost')
    if (expected.pathname + expected.search + expected.hash !== page.path) return unread('A different page opened.')
  }
  if (page.empty || !page.tree.length) return unread('The page is empty.')
  if (status >= 500) return unread(answer)
  // A blocked fetch can also throw, and a blocked frame leaves an iframe in the tree.
  if (message || hasFailedResource(page)) return
  if (page.scriptErrors.length) return unread(unfinished)
  if (nodes(page.tree).some(node => node.role === 'iframe')) return unread('The contents of a frame were not read.')
}
