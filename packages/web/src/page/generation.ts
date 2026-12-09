// The generation of the document this runs in: its `performance.timeOrigin` read through the
// prototype's getter, so a page that shadows the property reads its own document's value, or, where
// that gives no finite number, the token agent-qa keeps on the document, stored from `candidate`
// when it has none. Through a locator it runs in the frame of the element the locator resolves,
// which it is handed first.
export function readGeneration(_element: unknown, candidate: number): number | null {
  let generation: number | null = null
  try {
    const getter = Object.getOwnPropertyDescriptor(Performance.prototype, 'timeOrigin')?.get
    const native: unknown = getter ? getter.call(performance) : null
    if (typeof native === 'number' && Number.isFinite(native)) generation = native
  } catch {
    // The page replaced its `performance` or its `Performance`.
  }
  if (generation !== null) return generation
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
  return generation
}
