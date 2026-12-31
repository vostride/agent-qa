import { expect, test } from 'vitest'
import type { Check } from '@vostride/protocol/cases'
import { Reading } from '@vostride/protocol/facts'
import { compare, sameReading } from './compare.ts'

const check = { id: 'contents', reading: 'stock' }
const observation = {
  id: 'current', expectation: 'inventory', check: check.id,
  attempt: { id: 'trial', purpose: 'first' }, build: 'after',
  person: 'Lee', place: '/shelves', record: 'West', field: ['Item', 'Sold'],
} as const

function read(value: string) {
  return Reading.parse({ ...observation, state: 'read', value })
}

function before(value: string) {
  return Reading.parse({
    ...read(value), build: 'before', id: 'original', attempt: { id: 'baseline', purpose: 'before' },
  })
}

const control = { id: 'skipped', purpose: 'control', control: 'without the deciding step' }
const rows = [
  ['Pine', 'no'], ['Oak', 'yes'], ['Birch', 'no'], ['Elm', 'no'], ['Cherry', 'no'],
  ['Fir', 'no'], ['Pear', 'no'], ['Cedar', 'yes'], ['Ash', 'no'],
]
const inventory = { ...check, equals: rows }
const original = before(JSON.stringify(rows))

test('reports both missing records and the readings that were compared', () => {
  const value = JSON.stringify(rows.filter(([, sold]) => sold === 'no'))
  expect(compare(inventory, read(value), original)).toMatchObject({
    result: 'fail', check: check.id, reading: 'current', before: 'original', given: false,
    expected: JSON.stringify(rows), actual: value, missing: [['Oak', 'yes'], ['Cedar', 'yes']], tooMuch: [],
  })
})

test('a control can have the right count and a wrong cell', () => {
  const value = JSON.stringify(rows.with(1, ['Oak', 'no']))
  const skipped = Reading.parse({ ...read(value), attempt: control })
  expect(compare(inventory, skipped, original)).toMatchObject({
    result: 'fail', missing: [['Oak', 'yes']], tooMuch: [['Oak', 'no']],
  })
})

test('a list can be shuffled, unless the check asks for its order', () => {
  const shuffled = structuredClone(rows)
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * i)
    const row = shuffled[i]!
    shuffled[i] = shuffled[j]!
    shuffled[j] = row
  }
  const actual = read(JSON.stringify(shuffled))
  expect(compare(inventory, actual, original).result).toBe('pass')
  expect(compare({ ...inventory, inOrder: true }, actual, original)).toMatchObject({
    result: 'fail', missing: [], tooMuch: [],
  })
  expect(compare({ ...inventory, inOrder: true }, original).result).toBe('pass')
})

test('counts copies and keeps the order of unmatched entries on each side', () => {
  const equals = ['a', 'b', 'a', 'c', 'a']
  expect(compare({ ...check, equals }, read('["c","c","a","d","c"]'))).toMatchObject({
    result: 'fail', missing: ['b', 'a', 'a'], tooMuch: ['c', 'd', 'c'],
  })
})

test('cells stay in their own columns, even when they contain a separator', () => {
  const equals = [['sun | sky', 'sea'], ['up', 'down']]
  const other = [['sun', 'sky | sea'], ['down', 'up']]
  expect(compare({ ...check, equals }, read(JSON.stringify(other)))).toMatchObject({
    result: 'fail', missing: equals, tooMuch: other,
  })
})

test('object fields can move, but lists inside an entry stay in order', () => {
  const equals = [{ codes: ['a', 'b'], sold: 'true', count: '35' }, { codes: [], sold: 'false', count: '0' }]
  const old = before('[{"sold":false,"count":0,"codes":[]},{"count":35,"codes":["a","b"],"sold":true}]')
  const value = '[{"sold":true,"codes":["a","b"],"count":3.5e1},{"count":0,"sold":false,"codes":[]}]'
  expect(compare({ ...check, equals }, read(value), old).result).toBe('pass')
  expect(compare({ ...check, equals }, read(value.replace('"a","b"', '"b","a"')), old).result).toBe('fail')
  expect(compare({ ...check, equals }, read(value.replace('false', '"false"')), old).result).toBe('fail')
  expect(compare({ ...check, equals }, read(value.replace('"sold":true,', '')), old).result).toBe('fail')
})

test('matches mixed types to the same entries in an unordered baseline', () => {
  const wanted = { ...check, equals: ['5.0', 'true', '5', 'true'] }
  const old = before('[true,5,"true","5.0"]')
  const value = '["true",0.5e1,"5.0",true]'
  expect(compare(wanted, read(value), old).result).toBe('pass')
  expect(compare(wanted, read(value.replace('0.5e1', '"5"')), old).result).toBe('fail')
  expect(compare(wanted, read(value.replace('"true"', 'true')), old).result).toBe('fail')
  expect(compare(wanted, read(value.replace('"5.0"', '"5"')), old).result).toBe('fail')
})

test('a literal entry keeps its type when another entry is a number with the same digits', () => {
  const orders = ['["1",1]', '[1,"1"]']
  for (const old of orders) {
    for (const equals of [['1', '1.0'], ['1.0', '1']]) {
      for (const value of orders) expect(compare({ ...check, equals }, read(value), before(old)).result).toBe('pass')
      expect(compare({ ...check, equals }, read('[1,1]'), before(old)).result).toBe('fail')
    }
  }
})

test('nested fields with the same digits can require different types on different rows', () => {
  const old = [{ code: '8', price: 2, listed: true }, { code: 8, price: '2', listed: true }]
  const rows = [{ code: '8', price: '2', listed: 'true' }, { code: '8', price: '2.0', listed: 'true' }]
  for (const values of [old, old.toReversed()]) {
    const baseline = before(JSON.stringify(values))
    for (const equals of [rows, rows.toReversed()]) {
      expect(compare({ ...check, equals }, read(JSON.stringify(old)), baseline).result).toBe('pass')
      expect(compare({ ...check, equals }, read(JSON.stringify([old[1], old[1]])), baseline).result).toBe('fail')
    }
  }
})

test('a number keeps all its digits in the comparison and the difference', () => {
  const large = '8723456789'.repeat(60)
  const value = '[' + large + '1,' + large + '3]'
  const equals = [large + '0', large + '1']
  expect(compare({ ...check, kind: 'number', equals }, read(value))).toMatchObject({
    result: 'fail', expected: '[' + equals.join(',') + ']', actual: value,
    missing: [large + '0'], tooMuch: [large + '3'],
  })
})

test.each([
  ['-0', '0.000e-3', 'pass'],
  ['-123.500', '-1.235e+2', 'pass'],
  ['0.0000060', '6E-6', 'pass'],
  ['10e9999999999999999999', '1e10000000000000000000', 'pass'],
  ['1e9999999999999999999', '1e10000000000000000000', 'fail'],
  ['1e-10000', '0', 'fail'],
  ['0.1234567890123456789', '0.1234567890123456790', 'fail'],
  ['9007199254740995', '9007199254740996', 'fail'],
])('compares %s with %s by numeric value', (equals, value, result) => {
  const number = { ...check, equals, kind: 'number' } as const
  expect(compare(number, read(value))).toMatchObject({ result, expected: equals, actual: value })
})

test('the check can name a type even when the original supplied another one', () => {
  const bool = { ...check, equals: 'false', kind: 'boolean' } as const
  expect(compare(bool, read('false'), before('"false"')).result).toBe('pass')
  expect(compare(bool, read('"false"'))).toMatchObject({ result: 'fail', expected: 'false', actual: '"false"' })
  expect(compare({ ...bool, kind: 'text' }, read('false'), before('false')).result).toBe('fail')
  expect(compare({ ...check, equals: '4', kind: 'number' }, read('"4"')).result).toBe('fail')
})

test('the original supplies the kind even when its own value was different', () => {
  const flag = { ...check, equals: 'true' }
  expect(compare(flag, read('"true"'), before('false'))).toMatchObject({
    result: 'fail', expected: 'true', actual: '"true"', before: 'original',
  })
  expect(compare(flag, read('true'), before('"false"')).result).toBe('fail')
  expect(compare({ ...check, equals: '4' }, read('4.0'), before('1')).result).toBe('pass')
  expect(compare({ ...check, equals: '4' }, read('"4.0"'), before('"4"')).result).toBe('fail')
  expect(compare(flag, read('true'), before('false')).limitation).toBeUndefined()
})

test('without a known type only the exact text is checked and the result says so', () => {
  for (const [equals, value] of [['true', 'true'], ['true', '"true"'], ['5.00', '5.00']] as const) {
    expect(compare({ ...check, equals }, read(value))).toMatchObject({ result: 'pass', limitation: expect.stringMatching(/text/) })
  }
  expect(compare({ ...check, equals: '5' }, read('5.00')).result).toBe('fail')
})

test('only a matching original reading can supply a missing type', () => {
  const wanted = { ...check, equals: 'true' }
  const old = before('true')
  for (const unrelated of [read('true'), { ...old, check: 'other' }, { ...old, expectation: 'other' }]) {
    const comparison = compare(wanted, read('"true"'), unrelated)
    expect(comparison).toMatchObject({ result: 'pass', limitation: expect.stringMatching(/text/) })
    expect(comparison.before).toBeUndefined()
  }
})

test('an invalid typed operand cannot turn into a passing text check', () => {
  const wanted = { ...check, equals: ' 9', kind: 'number' } as const
  expect(compare(wanted, read('" 9"'))).toMatchObject({ result: 'unknown', reason: expect.stringMatching(/number/) })
})

test('says looks for a literal fragment within one text, also in a cell of a row or a field of an entry', () => {
  const message = { ...check, says: 'file [1].' }
  for (const value of [
    '"Saved file [1]. At 12:05"', '["Other","Saved file [1]. At 12:06"]',
    '[["Kim","Other"],["Lee","Saved file [1]. At 12:07"]]',
    '[{"id":1,"note":null},{"id":2,"note":{"text":"Saved file [1]. At 12:08"}}]',
  ]) {
    expect(compare(message, read(value)).result).toBe('pass')
  }
  for (const value of ['"file 1!"', '["file ","[1]."]', '[["file ","[1]."]]', '{"file [1].":1}', '1', 'null']) {
    expect(compare(message, read(value)).result).toBe('fail')
  }
  expect(compare({ ...check, says: '5' }, read('[5]')).result).toBe('fail')
  expect(compare({ ...check, equals: message.says }, read('"Saved file [1]. At 12:05"')).result).toBe('fail')
})

test('what an attempt has saved is what its own reading has to show', () => {
  const [seen, wanted] = ['"Changed 10:02"', 'Changed 10:07']
  const changed = Reading.parse({ ...read(seen), expected: wanted })
  expect(compare({ ...check, says: 'Changed {time}' }, changed)).toMatchObject({ result: 'fail', expected: JSON.stringify(wanted), actual: seen })
  expect(compare({ ...check, equals: '{seen}' }, { ...changed, expected: 'Changed 10:02' }).result).toBe('pass')
  const list = Reading.parse({ ...read('[["Oak","10:02"]]'), expected: [['Oak', '10:07']] })
  expect(compare({ ...check, equals: [['Oak', '{time}']] }, list)).toMatchObject({ missing: [['Oak', '10:07']], tooMuch: [['Oak', '10:02']] })
})

test('two attempts that want different values can show the same failure', () => {
  const wrong = { ...check, equals: '{time}' }
  const show = (value: string, expected?: string) => ({ state: 'read' as const, value, expected })
  expect(sameReading(wrong, show('"10:02"', '10:07'), show('"11:30"', '11:41'))).toBe(true)
  expect(sameReading(wrong, show('"10:02"', '10:07'), show('"11:30"', '10:07'))).toBe(false)
  expect(sameReading(wrong, show('"10:02"', '10:07'), { state: 'not there' })).toBe(false)
  // An earlier run keeps only the value that it saw, so a second reader has to look again.
  expect(sameReading(wrong, show('"10:02"', '10:07'), show('"11:30"'))).toBe(false)
  expect(sameReading(inventory, show('"10:02"'), show('"11:30"'))).toBe(false)
})

test('text is literal, including whitespace and line endings', () => {
  const equals = ' two\rparts '
  for (const other of [' two\nparts ', ' two\r\nparts ', 'two\rparts ', ' two\rparts']) {
    expect(compare({ ...check, equals }, read(JSON.stringify(other))).result).toBe('fail')
  }
  expect(compare({ ...check, equals }, read(JSON.stringify(equals))).result).toBe('pass')
})

const absent = Reading.parse({ ...observation, state: 'not there' })
const gone = { ...check, gone: true } as const

test('empty text, null, an empty list and missing data are different', () => {
  for (const equals of ['', null, [], 'null']) {
    for (const value of ['""', 'null', '[]', '"null"']) {
      expect(compare({ ...check, equals }, read(value)).result).toBe(JSON.stringify(equals) === value ? 'pass' : 'fail')
      expect(compare(gone, read(value)).result).toBe('fail')
    }
    expect(compare({ ...check, equals }, absent).result).toBe('fail')
  }
})

test('a completed search that found no row fails an ordinary check, even in a control', () => {
  const skipped = Reading.parse({ ...absent, attempt: control })
  expect(compare(inventory, skipped)).toMatchObject({ result: 'fail', actual: 'not there' })
  expect(compare({ ...check, says: 'In stock' }, skipped).result).toBe('fail')
  expect(compare({ ...check, kind: 'number', equals: '42' }, skipped)).toMatchObject({
    result: 'fail', expected: '42', actual: 'not there',
  })
  expect(compare({ ...check, equals: 'true' }, skipped, before('false'))).toMatchObject({
    result: 'fail', expected: 'true', actual: 'not there', before: 'original',
  })
  expect(compare({ ...check, equals: ['true', '2'] }, skipped, before('[2,true]'))).toMatchObject({
    result: 'fail', expected: '[true,2]', actual: 'not there',
  })
})

test('a page that is refused fails the build under test, but is no comparison and no control with somebody else', () => {
  const reason = 'The page answered with HTTP 404.'
  const refused = Reading.parse({ ...absent, reason })
  const failing = { build: 'failing', attempt: { id: 'faulty', purpose: 'control', control: 'on the failing build' } }
  const look = { attempt: { id: 'visit', purpose: 'look' } }
  for (const change of [{}, failing, look]) {
    const reading = Reading.parse({ ...refused, ...change })
    expect(compare(inventory, reading, original)).toMatchObject({ result: 'fail', actual: 'not there' })
    expect(compare({ ...check, says: 'Oak' }, reading).result).toBe('fail')
    expect(compare(gone, reading)).toMatchObject({ result: 'unknown', reason })
  }
  const other = { attempt: { ...control, control: 'as another person' } }
  for (const change of [{ build: 'before', attempt: { id: 'baseline', purpose: 'before' } }, other]) {
    const reading = Reading.parse({ ...refused, ...change })
    for (const item of [inventory, gone]) expect(compare(item, reading, original)).toMatchObject({ result: 'unknown', reason })
  }
})

test('without the deciding step a missing list or a refused page is a failure, but never proves absence', () => {
  const reason = 'The requested heading was not found.'
  const missing = Reading.parse({ ...observation, state: 'not read', reason, placeMissing: true })
  for (const reading of [missing, Reading.parse({ ...absent, reason })]) {
    const skipped = Reading.parse({ ...reading, attempt: control })
    for (const item of [inventory, { ...check, says: 'Oak' }]) expect(compare(item, skipped).result).toBe('fail')
    for (const item of [gone, { ...check, equals: [] }]) {
      if (item === gone || reading === missing) expect(compare(item, skipped)).toMatchObject({ result: 'unknown', reason })
    }
  }
  for (const change of [{}, { attempt: { ...control, control: 'with another step' } }]) {
    expect(compare(inventory, Reading.parse({ ...missing, ...change }))).toMatchObject({ result: 'unknown', reason })
  }
})

test('only an anchored search proves absence', () => {
  const anchored = Reading.parse({ ...absent, anchor: 'West shelf' })
  expect(compare(gone, anchored).result).toBe('pass')
  expect(compare(gone, absent).result).toBe('unknown')
  expect(compare(gone, Reading.parse({ ...anchored, check: 'another' })).result).toBe('unknown')
})

test('an error page, incomplete data and ambiguous matches settle nothing', () => {
  const unreadable = [
    { state: 'not read', reason: 'The server returned 503.' },
    { state: 'not read', reason: 'Only the first page loaded.' },
    { state: 'not read', reason: 'A different shelf opened.' },
    { state: 'more than one' },
    { state: 'more than one', reason: 'More than one row matches “Maple”.' },
  ]
  for (const state of unreadable) {
    for (const wanted of [gone, inventory, { ...check, says: 'In stock' }]) {
      expect(compare(wanted, Reading.parse({ ...observation, ...state }))).toMatchObject({
        result: 'unknown', reading: 'current', reason: state.reason ?? 'More than one matched.',
      })
    }
  }
})

test('a missing prerequisite is separate from evidence of the effect', () => {
  const given: Check = { id: 'location', reading: 'heading', given: true, equals: 'West' }
  expect(compare(given, undefined)).toMatchObject({ result: 'unknown', given: true, check: 'location' })
  expect(compare(given, { ...absent, check: given.id })).toMatchObject({ result: 'fail', given: true })
  expect(compare(inventory, original)).toMatchObject({ result: 'pass', given: false })
})
