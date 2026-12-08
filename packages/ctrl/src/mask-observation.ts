// Masks a declared secret inside the values an observation holds: an element's value, its chosen
// options, its valuetext and its valuenow, and the same in the whole tree. There every text under
// a field node or under a node the page read gave a value, whatever its role, is masked at any
// depth as the value is: the node's own text, a string among its children and the text of every
// node under it. Names are left alone, because they feed the identity hash, and so are the limits
// valuemin and valuemax.

import { FIELD_ROLES } from '@vostride/agent-qa-schema'
import type { ElementInfo, ObservedNode, ScreenState } from '@vostride/agent-qa-schema'
import { redactSecretValue, type SecretRedactorPort } from './secrets.js'

const VALUE_ATTRIBUTES = ['valuetext', 'valuenow'] as const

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

function holdsValueAttribute(attributes: Readonly<Record<string, string>> | undefined): boolean {
  return VALUE_ATTRIBUTES.some((key) => attributes?.[key] !== undefined)
}

function maskAttributes(
  attributes: Readonly<Record<string, string>>,
  redactor: SecretRedactorPort,
): Record<string, string> {
  const masked = { ...attributes }
  for (const key of VALUE_ATTRIBUTES) {
    const value = attributes[key]
    if (value !== undefined) masked[key] = redactSecretValue(value, redactor)
  }
  return masked
}

function maskElement(element: ElementInfo, redactor: SecretRedactorPort): ElementInfo {
  const { value, selectedOptions, attributes } = element
  const valueAttribute = holdsValueAttribute(attributes)
  if (value === undefined && selectedOptions === undefined && !valueAttribute) return element
  return {
    ...element,
    ...(value !== undefined ? { value: redactSecretValue(value, redactor) } : {}),
    ...(selectedOptions !== undefined
      ? { selectedOptions: redactSecretValue(selectedOptions, redactor) }
      : {}),
    ...(valueAttribute ? { attributes: maskAttributes(attributes, redactor) } : {}),
  }
}

function maskNode(
  node: ObservedNode,
  redactor: SecretRedactorPort,
  underField = false,
): ObservedNode {
  const { read, text, children } = node
  const attributes = read?.attributes
  const field =
    underField || FIELD_ROLES.has(node.role.toLowerCase()) || read?.value !== undefined
  return {
    ...node,
    ...(field && text !== undefined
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
            ...(attributes !== undefined && holdsValueAttribute(attributes)
              ? { attributes: maskAttributes(attributes, redactor) }
              : {}),
          },
        }
      : {}),
    ...(children !== undefined
      ? {
          children: children.map((child) => {
            if (typeof child !== 'string') return maskNode(child, redactor, field)
            return field ? redactSecretValue(child, redactor) : child
          }),
        }
      : {}),
  }
}
