export function readCaptureFacts(candidate: number) {
  let generation: number | null = null
  try {
    const getter = Object.getOwnPropertyDescriptor(Performance.prototype, 'timeOrigin')?.get
    const native: unknown = getter ? getter.call(performance) : null
    if (typeof native === 'number' && Number.isFinite(native)) generation = native
  } catch {
    // The page replaced its `performance` or its `Performance`.
  }
  if (generation === null) {
    try {
      const key = Symbol.for('agent-qa.document-generation')
      const held = Object.getOwnPropertyDescriptor(document, key)
      const value: unknown = held?.value
      if (held === undefined && typeof candidate === 'number' && Number.isFinite(candidate)) {
        Object.defineProperty(document, key, { value: candidate })
        generation = candidate
      } else if (typeof value === 'number' && Number.isFinite(value)) {
        generation = value
      }
    } catch {
      // A document that takes no new property has no generation.
    }
  }
  const read = (get: () => number | undefined) => {
    try {
      return get()
    } catch {
      // A page can replace a single getter without invalidating the other measurements.
      return undefined
    }
  }
  // Playwright measures a full page across both the body and the document element.
  const contentSide = (side: 'Width' | 'Height') => {
    let size: number | undefined
    for (const element of [document.body, document.documentElement]) {
      if (!element) continue
      size = Math.max(
        size ?? 0,
        element[`scroll${side}`],
        element[`offset${side}`],
        element[`client${side}`],
      )
    }
    return size
  }
  return {
    generation,
    scrollX: read(() => window.scrollX),
    scrollY: read(() => window.scrollY),
    viewportWidth: read(() => window.innerWidth),
    viewportHeight: read(() => window.innerHeight),
    contentWidth: read(() => contentSide('Width')),
    contentHeight: read(() => contentSide('Height')),
  }
}
