function operationsIn(body: string): ({ query?: unknown; operationName?: unknown } | null)[] {
  const data = JSON.parse(body)
  return Array.isArray(data) ? data : [data]
}

// A POST can ask a question before the action makes its change. A hash alone says nothing about which it is.
export function isGraphQLQuery(body: string) {
  try {
    const operations = operationsIn(body)
    return operations.length > 0 && operations.every(item =>
      typeof item?.query === 'string' && item.query.includes('{') && !/\bmutation\b/.test(item.query))
  } catch {
    return false
  }
}

function mutationIn(query: unknown) {
  if (typeof query !== 'string') return []
  const start = query.search(/\bmutation\b/)
  const brace = query.indexOf('{', start)
  if (start < 0 || brace < 0) return []
  // The field behind an alias says what changes.
  return [/^mutation\s+(\w+)/.exec(query.slice(start, brace))?.[1], /^\s*(?:\w+\s*:\s*)?(\w+)/.exec(query.slice(brace + 1))?.[1]]
}

// Some apps send every change to one address. Then only a GraphQL operation or a server action in Next.js tells them apart.
// Two pages can name the same mutation differently, so its field follows the name, as in “QuickOrder/order”.
// A persisted operation shows only its name, and a mutation without a name starts with the slash.
export function changeName(body: string, action?: string) {
  if (action) return action
  try {
    return operationsIn(body).map(item => {
      // A single operation need not repeat its name in operationName.
      const [name, field] = mutationIn(item?.query)
      return [item?.operationName || name, field && '/' + field].filter(Boolean).join('')
    }).filter(Boolean).join() || undefined
  } catch {}
}
