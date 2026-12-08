import type { BoundingBox } from '../primitives/bounding-box'
import type { ElementLabels, ElementState, SelectedOption, ValueStatus } from './element-info'

// The field roles. Every string Playwright prints under a field node, at any depth, is the field
// element's own: its value, a password's included, or its content, such as an editor's lines.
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
  // What the page read gave for the node; absent when the page read did not reach it.
  read?: {
    state?: Partial<ElementState>
    value?: string
    valueStatus?: ValueStatus
    holdsValue?: boolean
    selectedOptions?: SelectedOption[]
    labels?: ElementLabels
    attributes?: Record<string, string>
  }
}
