// Masks a declared secret inside the values an observation holds: an element's value, its chosen
// options and its valuetext, and the same in the whole tree. Names are left alone, because they
// feed the identity hash.

import type { ElementInfo, ObservedNode, ScreenState } from '@vostride/agent-qa-schema'
import { redactSecretValue, type SecretRedactorPort } from './secrets.js'

export function maskObservedValues(
  state: ScreenState,
  redactor: SecretRedactorPort | undefined,
): ScreenState {
  if (!redactor) return state
  return { ...state, elements: state.elements.map((element) => maskElement(element, redactor)) }
}

export function maskObservedTree(
  nodes: readonly ObservedNode[],
  redactor: SecretRedactorPort | undefined,
): readonly ObservedNode[] {
  if (!redactor) return nodes
  return nodes.map((node) => maskNode(node, redactor))
}

function maskElement(element: ElementInfo, redactor: SecretRedactorPort): ElementInfo {
  const { value, selectedOptions } = element
  const valuetext: string | undefined = element.attributes.valuetext
  if (value === undefined && selectedOptions === undefined && valuetext === undefined) {
    return element
  }
  return {
    ...element,
    ...(value !== undefined ? { value: redactSecretValue(value, redactor) } : {}),
    ...(selectedOptions !== undefined
      ? { selectedOptions: redactSecretValue(selectedOptions, redactor) }
      : {}),
    ...(valuetext !== undefined
      ? { attributes: { ...element.attributes, valuetext: redactSecretValue(valuetext, redactor) } }
      : {}),
  }
}

function maskNode(node: ObservedNode, redactor: SecretRedactorPort): ObservedNode {
  const { read, text, children } = node
  const valuetext: string | undefined = read?.attributes?.valuetext
  return {
    ...node,
    ...(read?.value !== undefined && text !== undefined
      ? { text: redactSecretValue(text, redactor) }
      : {}),
    ...(read !== undefined
      ? {
          read: {
            ...read,
            ...(read.value !== undefined ? { value: redactSecretValue(read.value, redactor) } : {}),
            ...(read.selectedOptions !== undefined
              ? { selectedOptions: redactSecretValue(read.selectedOptions, redactor) }
              : {}),
            ...(valuetext !== undefined
              ? {
                  attributes: {
                    ...read.attributes,
                    valuetext: redactSecretValue(valuetext, redactor),
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(children !== undefined
      ? {
          children: children.map((child) =>
            typeof child === 'string' ? child : maskNode(child, redactor),
          ),
        }
      : {}),
  }
}
