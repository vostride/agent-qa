import { expect, test } from 'vitest'
import { changeName, isGraphQLQuery } from './graphql.ts'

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

test('a change that shares its address with others goes by its operation or its server action', () => {
  const reserve = 'fragment Seat on Desk { id } mutation Reserve($desk: ID!) { reserve(desk: $desk) { ...Seat } }'
  for (const [body, name] of [
    [{ operationName: 'Reserve', query: reserve }, 'Reserve/reserve'],
    [{ operationName: null, query: reserve }, 'Reserve/reserve'],
    [{ operationName: 'Reserve', extensions: { persistedQuery: { sha256Hash: 'abc' } } }, 'Reserve'],
    [[{ query: 'mutation { hold(desk: 4) }' }, { query: reserve }], '/hold,Reserve/reserve'],
    [{ query: 'spare parts' }, undefined], [[{ desk: 4 }, null], undefined], ['mutation', undefined],
  ]) expect(changeName(JSON.stringify(body))).toBe(name)
  expect(changeName('desk=4')).toBeUndefined()
  expect(changeName(JSON.stringify({ query: 'mutation '.repeat(300_000) }))).toBeUndefined()
  expect(changeName('["4"]', '60b7e2')).toBe('60b7e2')
})

test('the same response alias does not make two mutations the same write', () => {
  expect(changeName(JSON.stringify({ query: 'mutation Update { result: saveAddress }' }))).toBe('Update/saveAddress')
  expect(changeName(JSON.stringify({ query: 'mutation Reserve { result: reserve }' }))).toBe('Reserve/reserve')
  expect(changeName(JSON.stringify({ query: 'mutation { result: reserve }' }))).toBe('/reserve')
})
