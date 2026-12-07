export function readSessionStorage() {
  const items: unknown[] = []
  for (let index = 0; index < sessionStorage.length; index++) {
    const name = sessionStorage.key(index)
    if (name !== null) items.push({ name, value: sessionStorage.getItem(name) })
  }
  return { origin: location.origin, items }
}

export function writeSessionStorage(pairs: readonly { name: string; value: string }[]) {
  for (const { name, value } of pairs) sessionStorage.setItem(name, value)
}
