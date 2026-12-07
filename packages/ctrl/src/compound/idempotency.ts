// Suppresses only on a definite read from the settled observation, never a live probe: an absent
// or mixed flag, and a word that does not fit the element, suppress nothing.

import {
  isToggleElement,
  type ElementInfo,
  type ScreenState,
  type WebAction,
} from '@vostride/agent-qa-schema'
import type { IdempotentNoopMeta } from './metadata.js'

export type DesiredState = NonNullable<Extract<WebAction, { type: 'click' }>['desiredState']>

export interface DesiredStateAction {
  type: string
  ref?: string
  desiredState?: DesiredState
  value?: string
}

type NoInputProperty = NonNullable<IdempotentNoopMeta['property']>

const PICKER_TYPES = new Set(['nativeSelect', 'pickerSelect'])

export function desiredStateSatisfied(
  action: DesiredStateAction,
  screenState: ScreenState,
): IdempotentNoopMeta | undefined {
  if (action.ref === undefined) return undefined
  const element = screenState.elements.find((el) => el.ref === action.ref)
  if (!element) return undefined

  if (action.type === 'tap' && action.desiredState) {
    return tapSatisfied(action.desiredState, element)
  }
  if (action.type === 'click' && action.desiredState) {
    return clickSatisfied(action.desiredState, element)
  }
  if (action.type === 'select' && action.value !== undefined) {
    return selectSatisfied(action.value, element)
  }
  if (PICKER_TYPES.has(action.type) && action.value !== undefined) {
    if (element.value !== undefined && element.value === action.value) {
      return { currentState: element.value, property: 'value' }
    }
  }

  return undefined
}

function held(
  flag: boolean | undefined,
  want: boolean,
  property: NoInputProperty,
  currentState: string,
): IdempotentNoopMeta | undefined {
  return flag === want ? { currentState, property } : undefined
}

function tapSatisfied(word: DesiredState, element: ElementInfo): IdempotentNoopMeta | undefined {
  if (!isToggleElement(element)) return undefined
  switch (word) {
    case 'checked':
    case 'selected':
      return held(element.state.checked, true, 'checked', 'checked')
    case 'unchecked':
    case 'unselected':
      return held(element.state.checked, false, 'checked', 'unchecked')
    default:
      return undefined
  }
}

function clickSatisfied(word: DesiredState, element: ElementInfo): IdempotentNoopMeta | undefined {
  const { state } = element
  switch (word) {
    case 'checked':
    case 'unchecked':
      if (!isToggleElement(element)) return undefined
      return held(state.checked, word === 'checked', 'checked', word)
    case 'selected':
    case 'unselected': {
      const want = word === 'selected'
      if (isToggleElement(element)) {
        return held(state.checked, want, 'checked', want ? 'checked' : 'unchecked')
      }
      return held(state.selected, want, 'selected', word)
    }
    case 'expanded':
    case 'collapsed':
      return held(state.expanded, word === 'expanded', 'expanded', word)
    case 'pressed':
    case 'unpressed':
      return held(state.pressed, word === 'pressed', 'pressed', word)
  }
}

function selectSatisfied(value: string, element: ElementInfo): IdempotentNoopMeta | undefined {
  const chosen = element.selectedOptions
  if (chosen?.length !== 1) return undefined
  const option = chosen[0]
  if (option === undefined || (option.label !== value && option.value !== value)) return undefined
  return { currentState: option.label, property: 'value' }
}
