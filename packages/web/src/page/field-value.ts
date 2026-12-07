// The signature names no DOM type: the Node side reads this declaration without the DOM lib.
export function readValueOrText(target: unknown): unknown {
  if (!(target instanceof Node)) return undefined
  const value: unknown = Reflect.get(target, 'value')
  return value ?? target.textContent
}
