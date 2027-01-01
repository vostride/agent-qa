import { expect, test } from 'vitest'
import { isGraphQLQuery } from './graphql.ts'

test('only a question in every operation makes a POST a read', () => {
  const one = { query: 'query Stock { count }', variables: { item: 'mutation' } }
  const another = { query: '{ last_mutation }' }
  const change = { query: 'mutation Reserve { reserve }' }
  const hash = { extensions: { persistedQuery: { sha256Hash: 'abc' } } }
  for (const body of [one, another, [one, another]]) expect(isGraphQLQuery(JSON.stringify(body))).toBe(true)
  for (const body of [change, hash, [one, change], [hash, another], [], null, [one, null], { query: 'spare parts' }]) {
    expect(isGraphQLQuery(JSON.stringify(body))).toBe(false)
  }
  expect(isGraphQLQuery('query=parts')).toBe(false)
})
