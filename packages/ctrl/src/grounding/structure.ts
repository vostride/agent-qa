// An element is its place in the list; a state recorded with ref links only reads through them.

import type { ElementInfo, Ref } from '@vostride/agent-qa-schema'

export interface ElementStructure {
  indexOf(element: ElementInfo): number
  parentOf(element: ElementInfo): ElementInfo | undefined
  ancestorsOf(element: ElementInfo): ElementInfo[]
}

export function structureOf(elements: readonly ElementInfo[]): ElementStructure {
  const places = new Map<ElementInfo, number>()
  const byRef = new Map<Ref, ElementInfo>()
  elements.forEach((element, index) => {
    if (!places.has(element)) places.set(element, index)
    if (element.ref !== undefined && !byRef.has(element.ref)) byRef.set(element.ref, element)
  })

  function parentOf(element: ElementInfo): ElementInfo | undefined {
    const hierarchy = element.hierarchy
    if (hierarchy?.parentIndex !== undefined) return elements[hierarchy.parentIndex]
    if (hierarchy?.parentRef !== undefined) return byRef.get(hierarchy.parentRef)
    return undefined
  }

  return {
    indexOf: (element) => places.get(element) ?? -1,
    parentOf,
    ancestorsOf(element) {
      const chain: ElementInfo[] = []
      const visited = new Set<ElementInfo>([element])
      let parent = parentOf(element)
      while (parent !== undefined && !visited.has(parent)) {
        visited.add(parent)
        chain.push(parent)
        parent = parentOf(parent)
      }
      return chain
    },
  }
}
