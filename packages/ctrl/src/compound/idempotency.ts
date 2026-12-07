// Suppresses only on a definite read from the settled observation, never a live probe: an absent
// or mixed flag, and a word that does not fit the element, suppress nothing. A value is compared
// like for like with a masked read: the action's value is masked the way the observed one was.

import {
  isToggleElement,
  type ElementInfo,
  type ScreenState,
  type WebAction,
} from '@vostride/agent-qa-schema'
import {
  containsRedactedSecretMarker,
  findSecretTemplates,
  type SecretRedactorPort,
} from '../secrets.js'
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
  redactor?: SecretRedactorPort,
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
    return selectSatisfied(action.value, element, redactor)
  }
  if (PICKER_TYPES.has(action.type) && action.value !== undefined) {
    if (element.value !== undefined && sameValue(element.value, action.value, redactor)) {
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

function selectSatisfied(
  value: string,
  element: ElementInfo,
  redactor: SecretRedactorPort | undefined,
): IdempotentNoopMeta | undefined {
  const chosen = element.selectedOptions
  if (chosen?.length !== 1) return undefined
  const option = chosen[0]
  if (option === undefined) return undefined
  if (!sameValue(option.label, value, redactor) && !sameValue(option.value, value, redactor)) {
    return undefined
  }
  return { currentState: option.label, property: 'value' }
}

// A marker in the action is refused at the send; a template is compared as planned, unresolved.
function sameValue(
  observed: string,
  wanted: string,
  redactor: SecretRedactorPort | undefined,
): boolean {
  if (containsRedactedSecretMarker(wanted)) return false
  if (observed === wanted) return true
  if (redactor === undefined || findSecretTemplates(wanted).length > 0) return false
  return observed === redactor.redactString(wanted)
}
