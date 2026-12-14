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
  return {
    generation,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  }
}
