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

export function readLocalStorageItem(key: string) {
  return localStorage.getItem(key)
}

export function readLocalStorage() {
  return Object.fromEntries(Object.keys(localStorage).map((k) => [k, localStorage.getItem(k)]))
}

export function writeLocalStorage(entries: readonly { key: string; value: string }[]) {
  for (const { key, value } of entries) {
    localStorage.setItem(key, value)
  }
}
