// A POST can ask a question before the action makes its change. A hash alone says nothing about which it is.
export function isGraphQLQuery(body: string) {
  try {
    const data = JSON.parse(body)
    const operations = Array.isArray(data) ? data : [data]
    return operations.length > 0 && operations.every(item =>
      typeof item?.query === 'string' && item.query.includes('{') && !/\bmutation\b/.test(item.query))
  } catch {
    return false
  }
}
