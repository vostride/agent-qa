import type { Page, Locator } from 'playwright-core'
import type { Action } from '@vostride/agent-qa-ctrl/adapter'
import type { InterimNode, RefBinding } from '@vostride/agent-qa-ctrl'
import { rowTextOf } from '@vostride/agent-qa-ctrl'
import type { ElementInfo, Ref } from '@vostride/agent-qa-schema'
import type { RefEntry, RefMap } from './types.js'

// The element a checked entry was issued for, through the native ref the session stored.
export function locatorOf(page: Page, entry: RefEntry): Locator {
  return page.getByRef(entry.nativeRef)
}

// Best-effort: a box that cannot be read is none.
export async function boundingBoxOf(
  locator: Locator,
): Promise<{ x: number; y: number; width: number; height: number } | null> {
  try {
    return await locator.boundingBox()
  } catch {
    return null
  }
}

const ACTIONS_WITHOUT_REF = new Set(['navigate', 'waitFor', 'delay', 'waitForUrl', 'assertValue'])

// `elements` is index-aligned with `nodes`; a node without a native ref gets no entry.
export function buildRefMap(
  binding: Record<Ref, RefBinding>,
  nodes: InterimNode[],
  nativeRefs: (string | undefined)[],
  elements: readonly ElementInfo[],
  frameKeys: readonly string[],
): RefMap {
  const refs: RefMap = {}
  for (const [ref, bind] of Object.entries(binding)) {
    const node = nodes[bind.index]
    const nativeRef = nativeRefs[bind.index]
    const element = elements[bind.index]
    if (!node || nativeRef === undefined || !element) continue
    const entry: RefMap[string] = {
      nativeRef,
      role: node.role,
      name: node.name ?? '',
      frame: frameKeys[bind.index] ?? '',
    }
    const rowText = rowTextOf(element, elements)
    if (rowText !== undefined) entry.rowText = rowText
    if (node.bounds !== undefined) entry.bounds = node.bounds
    refs[ref] = entry
  }
  return refs
}

/** Resolves a ref through `page.getByRef` on the native ref observed under it, never by place. */
export class ElementResolver {
  constructor(
    private page: Page,
    private refs: RefMap,
  ) {}

  resolve(ref: string): Locator {
    const data = this.refs[ref]
    if (!data) {
      throw new Error(`Unknown ref "${ref}". Available refs: ${Object.keys(this.refs).join(', ') || 'none'}`)
    }
    return this.page.getByRef(data.nativeRef)
  }

  resolveAction(action: Action): Locator | null {
    if (ACTIONS_WITHOUT_REF.has(action.type)) {
      return null
    }

    if ('ref' in action && typeof action.ref === 'string') {
      return this.resolve(action.ref)
    }

    return null
  }

  async getBoundingBox(ref: string): Promise<{ x: number; y: number; width: number; height: number } | null> {
    try {
      const locator = this.resolve(ref)
      return await locator.boundingBox()
    } catch {
      return null
    }
  }
}
