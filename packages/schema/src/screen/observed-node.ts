import type { BoundingBox } from '../primitives/bounding-box'
import type { ElementLabels, ElementState, SelectedOption, ValueStatus } from './element-info'

// The roles of a field. Playwright prints a field's value, a password's included, and its content
// as strings under its node, and a string under it can also be an owned element's, a kept node's
// or a child frame's. Each reader says how far under the node it reaches: the web reader stops at
// the next kept node, the mask goes to every depth.
export const FIELD_ROLES: ReadonlySet<string> = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'spinbutton',
  'slider',
])

// One node of the whole snapshot tree, with Playwright's fields as given and no native ref.
export interface ObservedNode {
  role: string
  name?: string
  // Absent where the node's text is withheld.
  text?: string
  children?: (ObservedNode | string)[]
  box?: BoundingBox
  checked?: true | 'mixed'
  disabled?: true
  expanded?: true
  selected?: true
  pressed?: true | 'mixed'
  active?: true
  invalid?: true | 'grammar' | 'spelling'
  level?: number
  url?: string
  placeholder?: string
  ariaHidden?: true
  cursor?: string
  // The node's index in `elements[]` when it is one of them.
  elementIndex?: number
  // On an iframe node, the key of the frame its children belong to.
  frameKey?: string
  // What the page read gave for the node; absent when the page read did not reach it.
  read?: {
    // An iframe's border plus padding on the left and top. With neither, both values are zero.
    // The inset is absent on an iframe only when its own record was not read.
    inset?: { x: number; y: number }
    declared?: {
      // busy includes being inside a busy region. holdsBusy means a busy region is inside.
      busy?: true
      holdsBusy?: true
      setSize?: number
      rowCount?: number
      colCount?: number
    }
    state?: Partial<ElementState>
    value?: string
    valueStatus?: ValueStatus
    holdsValue?: boolean
    selectedOptions?: SelectedOption[]
    labels?: ElementLabels
    attributes?: Record<string, string>
  }
}
