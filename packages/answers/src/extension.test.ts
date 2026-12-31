import { expect, test } from 'vitest'
import type { Expected } from '@vostride/protocol/cases'
import { Reading } from '@vostride/protocol/facts'
import { compare } from './compare.ts'

function check(value: unknown, equals: Expected, field = ['charges'], inOrder = false) {
  const reading = Reading.parse({
    id: 'seen', attempt: { id: 'trial', purpose: 'first' }, build: 'after', person: 'visitor',
    expectation: 'payment', check: 'one', place: 'bank charges', record: 'bank', field,
    state: 'read', value: JSON.stringify(value),
  })
  return compare({ id: 'one', reading: 'orders', equals, inOrder }, reading)
}

test('a list follows the columns in the answer and a named row must include every column', () => {
  const charge = { Amount: '17.5', Paid: 'true', Note: '' }
  const row = ['17.5', 'true', '']
  expect(check([charge, charge], [row, { Note: '', Paid: 'true', Amount: '17.5' }]).result).toBe('pass')
  expect(check([charge], [row, row])).toMatchObject({ result: 'fail', missing: [charge], tooMuch: [] })
  expect(check([charge], [{ Amount: '17.5', Paid: 'true' }]).result).toBe('fail')
  expect(check([charge], [['true', '17.5', '']]).result).toBe('fail')
  expect(check([charge], [['17.5', 'true']]).result).toBe('fail')
})

test('an extension compares named rows in the selected order, including a single column', () => {
  const names = ['Paid', 'Amount']
  const first = { Amount: '17.5', Paid: 'true' }
  const second = { Amount: '2', Paid: 'false' }
  const values = [['false', '2'], ['true', '17.5']]
  expect(check(values, [first, second], names).result).toBe('pass')
  expect(check(values, [first, second], names, true).result).toBe('fail')
  expect(check(values, [first, { ...second, Note: 'extra' }], names).result).toBe('fail')
  expect(check(['17.5', '2'], [{ Amount: '17.5' }, '2'], ['Amount']).result).toBe('pass')
  expect(check(['17.5'], [{ Price: '17.5' }], ['Amount']).result).toBe('fail')
  expect(check(['17.5'], ['17.50'], ['Amount']).result).toBe('fail')
  expect(check([], []).result).toBe('pass')
})

test('named rows in an API reply keep their names and types', () => {
  const reading = Reading.parse({
    id: 'seen', attempt: { id: 'trial', purpose: 'first' }, build: 'after', person: 'visitor',
    expectation: 'payment', check: 'one', place: 'GET /charges', record: 'result charges', field: ['body'],
    state: 'read', value: '[{"Amount":"17.5","Paid":true}]',
  })
  expect(compare({ id: 'one', reading: 'orders', equals: [['17.5', 'true']] }, reading).result).toBe('fail')
})
