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

export interface ScreenState {
  platform: Platform
  tree: string
  elements: ElementInfo[]
  // Consumers re-keying Object.keys(refMap) must rebrand strings back to Ref.
  refMap: Record<Ref, ElementBounds>
  url?: string
  // The page's text runs; only the web adapter fills them.
  textRuns?: ScreenTextRun[]
  timestamp: number
  metadata: ScreenStateMetadata
}
