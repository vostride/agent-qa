import type { BoundingBox } from '../primitives/bounding-box'
import type { Point } from '../primitives/point'
import type { Ref } from '../primitives/ref'

export interface ElementState {
  enabled: boolean
  focused: boolean
  visible: boolean
  selected?: boolean
  checked?: boolean
  editable?: boolean
  clickable?: boolean
  expanded?: boolean
  pressed?: boolean
  // Set when the flag reads mixed; the flag itself is then absent.
  checkedMixed?: true
  pressedMixed?: true
}

// 'not-read': the page read did not reach a value the element can hold; 'withheld': a password.
export type ValueStatus = 'not-read' | 'withheld'

// Why an element has no ref: its box has no width or height, it takes no pointer input, or the
// snapshot gave no box to tell.
export type NoRefReason = 'zero-size' | 'no-pointer-input' | 'unknown'

export interface SelectedOption {
  label: string
  value: string
}

export interface ElementLabels {
  testId?: string
  ariaLabel?: string
  placeholder?: string
  title?: string
}

export interface ElementHierarchy {
  parentRef?: Ref
  childRefs?: Ref[]
  // Places in the same state's elements[], on states built from this version on; the ref links
  // beside them are present where both ends have a ref.
  parentIndex?: number
  childIndices?: number[]
}

export interface ElementInfo {
  /**
   * Evidence and execution detail only. Never use ref as the identity key:
   * identity is role + nameNormalized plus a same-screen ordinal derived from
   * elements[] order at match time, never stored or reused across runs.
   */
  ref?: Ref
  // Present exactly when `ref` is absent.
  noRef?: NoRefReason
  role: string
  // App-observed data.
  name: string
  // App-observed data, normalized from `name`.
  nameNormalized: string
  value?: string
  valueStatus?: ValueStatus
  // Whether a withheld field holds a value; absent when the value is not withheld.
  holdsValue?: boolean
  selectedOptions?: SelectedOption[]
  bounds?: BoundingBox
  center?: Point
  state: ElementState
  labels: ElementLabels
  hierarchy?: ElementHierarchy
  attributes: Record<string, string>
  // App-observed data from non-element children; never part of identity hashing. The tree prints it.
  text?: string
}
