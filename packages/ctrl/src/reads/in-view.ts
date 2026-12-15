import type { BoundingBox, ObservedNode, ScreenStateMetadata } from '@vostride/agent-qa-schema'
import { structureOf } from '../grounding/structure.js'
import type { CtrlObservation } from '../session/status.js'

type Placement = 'in' | 'above' | 'below' | 'left' | 'right' | 'outside'

// A display: contents control can have a ref even though only its children have layout boxes.
export function hasArea(bounds: BoundingBox | undefined): bounds is BoundingBox {
  return bounds !== undefined && bounds.width > 0 && bounds.height > 0
}

// A web box is relative to its own frame's viewport. Move it out through the innermost frame first.
function framesByElement(roots: readonly ObservedNode[]) {
  const frames = new Map<number, readonly ObservedNode[]>()
  function visit(node: ObservedNode, ancestors: readonly ObservedNode[]) {
    if (node.elementIndex !== undefined && ancestors.length > 0) {
      frames.set(node.elementIndex, ancestors)
    }
    const enclosing = node.role === 'iframe' ? [node, ...ancestors] : ancestors
    for (const child of node.children ?? []) {
      if (typeof child !== 'string') visit(child, enclosing)
    }
  }
  for (const root of roots) visit(root, [])
  return frames
}

function placeBox(
  bounds: BoundingBox,
  frames: readonly ObservedNode[],
  { viewportWidth, viewportHeight }: ScreenStateMetadata,
): Placement {
  let left = bounds.x
  let top = bounds.y
  let right = left + bounds.width
  let bottom = top + bounds.height
  for (const { box, read } of frames) {
    if (!box) return 'in'
    const x = box.x + (read?.inset?.x ?? 0)
    const y = box.y + (read?.inset?.y ?? 0)
    left = Math.max(left + x, box.x)
    top = Math.max(top + y, box.y)
    right = Math.min(right + x, box.x + box.width)
    bottom = Math.min(bottom + y, box.y + box.height)
    if (right <= left || bottom <= top) return 'outside'
  }
  if (bottom <= 0) return 'above'
  if (top >= viewportHeight) return 'below'
  if (right <= 0) return 'left'
  if (left >= viewportWidth) return 'right'
  return 'in'
}

export function viewportPlacement({
  state,
  fullTree,
}: Pick<CtrlObservation, 'state' | 'fullTree'>): Placement[] {
  const { elements } = state
  if (state.platform !== 'web') {
    return elements.map((element) => (element.state.visible === false ? 'outside' : 'in'))
  }

  const frames = framesByElement(fullTree ?? [])
  const structure = structureOf(elements)
  return elements.map((element, index) => {
    if (hasArea(element.bounds)) {
      return placeBox(element.bounds, frames.get(index) ?? [], state.metadata)
    }
    for (const parent of structure.ancestorsOf(element)) {
      if (hasArea(parent.bounds)) {
        return placeBox(parent.bounds, frames.get(structure.indexOf(parent)) ?? [], state.metadata)
      }
    }
    return 'in'
  })
}
