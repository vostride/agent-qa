// The count of input events the target's frame saw since the check's live read armed the witness:
// the small object kept on the element's own window under the symbol, or null when there is none
// or it holds no number. It reads and writes nothing else.
export function readInputWitness(target: unknown): number | null {
  try {
    const view = target instanceof Element ? target.ownerDocument.defaultView : window
    if (!view) return null
    const key = Symbol.for('agent-qa.input-witness')
    const held: unknown = Object.getOwnPropertyDescriptor(view, key)?.value
    if (!held || typeof held !== 'object') return null
    const count: unknown = Reflect.get(held, 'count')
    return typeof count === 'number' ? count : null
  } catch {
    return null
  }
}
