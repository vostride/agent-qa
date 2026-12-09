// Hide framework-injected [data-agent-qa-internal] overlays from the snapshot (they would
// otherwise get ai-mode refs and pollute the state), then restore them. Each returns the main
// frame's generation, so the observe learns which document the snapshot between them was taken
// in: its `performance.timeOrigin` read through the prototype's getter, or, where that gives no
// finite number, the token agent-qa keeps on the document, stored from `candidate` when it has
// none.
export function hideAgentQaElements(candidate: number): number | null {
  document.querySelectorAll<HTMLElement>('[data-agent-qa-internal]').forEach((el) => {
    el.style.display = 'none'
    el.setAttribute('aria-hidden', 'true')
  })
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

export function restoreAgentQaElements(candidate: number): number | null {
  document.querySelectorAll<HTMLElement>('[data-agent-qa-internal]').forEach((el) => {
    el.style.display = ''
    el.removeAttribute('aria-hidden')
  })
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
