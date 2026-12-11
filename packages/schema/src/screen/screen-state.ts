import type { Platform } from '../action/index'
import type { Ref } from '../primitives/ref'
import type { ElementBounds } from './element-bounds'
import type { ElementInfo } from './element-info'
import type { ScreenStateMetadata } from './metadata'

// A piece of page text the web reader read, in document order.
export interface ScreenTextRun {
  // The text, its whitespace tidied.
  text: string
  // The index in `elements[]` of the element the text folds into; absent under no kept element.
  owner?: number
  // The index in `elements[]` of the next element in document order; `elements.length` at the end.
  before: number
}

// A browser tab of the session, as the web adapter listed it.
export interface ScreenTab {
  // The tab's place in the context's pages, from 0: the number the tab tool takes.
  index: number
  // The page's title; absent when it could not be read.
  title?: string
  // The page's address.
  url: string
  // Whether actions go to this tab.
  acting: boolean
}

export interface ScreenState {
  platform: Platform
  tree: string
  elements: ElementInfo[]
  // Consumers re-keying Object.keys(refMap) must rebrand strings back to Ref.
  refMap: Record<Ref, ElementBounds>
  url?: string
  // The page's text runs; only the web adapter fills them.
  textRuns?: ScreenTextRun[]
  // The session's tabs in order; only the web adapter fills them.
  tabs?: ScreenTab[]
  timestamp: number
  metadata: ScreenStateMetadata
}
