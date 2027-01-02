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

test('a partial page can show extra or misordered entries but cannot prove one is missing', () => {
  const after = { path: '/shelves', notLoaded: [{ kind: 'response', path: '/prices', status: 401 }] } as const
  const list = { ...check, equals: ['Ash', 'Oak', 'Ash'] }
  const partial = (entries: string[]) => Reading.parse({ ...read(JSON.stringify(entries)), after })
  const fewer = partial(['Ash', 'Oak'])
  expect(compare(list, fewer)).toMatchObject({ result: 'unknown', missing: [], reason: expect.any(String) })
  expect(compare(list, partial(['Ash', 'Fir']))).toMatchObject({ result: 'fail', missing: [], tooMuch: ['Fir'] })
  expect(compare(list, partial(list.equals)).result).toBe('pass')
  const ordered = { ...check, equals: ['Ash', 'Oak', 'Fir'], inOrder: true }
  expect(compare(ordered, partial(['Ash', 'Fir'])).result).toBe('unknown')
  expect(compare(ordered, partial(['Fir', 'Ash'])).result).toBe('fail')
  expect(compare(list, { ...fewer, kept: ['stock.csv', 'page.png'] })).toMatchObject({ result: 'fail', missing: ['Ash'] })
  const refusal = { kind: 'refused', path: '/orders', status: 409 } as const
  expect(compare(list, { ...fewer, after: { path: '/orders', notLoaded: [refusal] } }))
    .toMatchObject({ result: 'fail', missing: ['Ash'] })
})

test('a search in a partial list cannot rule out text in a missing entry', () => {
  const after = { path: '/shelves', notLoaded: [{ kind: 'blocked', origin: 'https://pictures.example' }] } as const
  const partial = (value: string, field = ['Item']) => Reading.parse({ ...read(value), field, after })
  const labels = partial('["Ash"]')
  const wanted = { ...check, says: 'Oak' }
  expect(compare({ ...check, says: 'Ash' }, labels).result).toBe('pass')
  expect(compare(wanted, labels, before('["Ash","Oak"]')).result).toBe('unknown')
  expect(compare(wanted, labels, before('["Oak"]')).result).toBe('unknown')
  expect(compare(wanted, { ...labels, kept: ['stock.csv'] }).result).toBe('fail')
  expect(compare(wanted, partial('"Ash"')).result).toBe('fail')
  expect(compare(wanted, partial('["Ash","yes"]', ['Item', 'Sold'])).result).toBe('fail')
  const old = { ...before('["Oak in stock","Hours"]'), field: ['lines'] }
  expect(compare(wanted, partial('["Hours"]', ['lines']), old).result).toBe('unknown')
  expect(compare(wanted, partial('["Ash in stock"]', ['lines']), old).result).toBe('fail')
})

test('the text of a whole partial page shows a value that changed in its place, not one that is gone', () => {
  const after = { path: '/shelves', notLoaded: [{ kind: 'blocked', origin: 'https://pictures.example' }] } as const
  const page = (...lines: string[]) => Reading.parse({ ...read(JSON.stringify(lines)), record: '', field: ['lines'], after })
  const previous = (...lines: string[]) => Reading.parse({ ...before(JSON.stringify(lines)), record: '', field: ['lines'] })
  const old = previous('Shelves', '3 oaks left', 'Order', 'Open until 9')
  const wanted = { ...check, says: '3 oaks' }
  const result = (...lines: string[]) => compare(wanted, page(...lines), old).result
  expect(result('Shelves', '2 oaks left', 'Order', 'Open until 9')).toBe('fail')
  expect(result('All shelves', '2 oaks left', 'Order', 'Open until 9')).toBe('fail')
  expect(result('Shelves', '2 oaks left')).toBe('fail')
  expect(result('Shelves', 'Order', 'Open until 9')).toBe('unknown')
  expect(result('Shelves', 'Order', 'Open until 8')).toBe('unknown')
  expect(compare(wanted, page('Shelves', '2 oaks left')).result).toBe('unknown')
  expect(compare(wanted, page('2 oaks left'), previous('3 oaks left')).result).toBe('fail')
  const first = previous('3 oaks left', 'Open until 9', 'Order')
  const last = previous('Shelves', 'Open until 9', '3 oaks left')
  expect(compare(wanted, page('Open until 8', 'Order'), first).result).toBe('unknown')
  expect(compare(wanted, page('Shelves', 'Open until 8'), last).result).toBe('unknown')
})

test('a time or a count that changed beside a missing line of a partial page does not stand in for it', () => {
  const after = { path: '/shelves', notLoaded: [{ kind: 'blocked', origin: 'https://texts.example' }] } as const
  const wanted = { ...check, says: '3 oaks' }
  function result(record: string, old: string[], now: string[]) {
    const place = { record, field: ['lines'] }
    return compare(wanted, Reading.parse({ ...read(JSON.stringify(now)), ...place, after }),
      Reading.parse({ ...before(JSON.stringify(old)), ...place })).result
  }
  const pages = [
    ['Shelves', '3 oaks left', 'Open until 9'], ['Shelves', 'Open until 9', '3 oaks left'],
    ['3 oaks left', 'Open until 9'], ['Lee, 09:14', '3 oaks left', 'Kim, 09:20', 'Thanks'],
    ['West', '3 oaks left', 'East', '5 oaks left'],
  ]
  for (const record of ['', 'Stock']) {
    for (const old of pages) {
      // Every number changes, as with a new visit a minute later.
      const now = old.map(line => line.replaceAll(/\d+/g, digits => String(Number(digits) + 1)))
      const at = old.indexOf('3 oaks left')
      expect(result(record, old, now)).toBe('fail')
      expect(result(record, old, now.with(at, 'Sold out'))).toBe('fail')
      expect(result(record, old, now.toSpliced(at, 1))).toBe('unknown')
    }
    expect(result(record, pages[4]!, ['West', '2 oaks left', 'East'])).toBe('fail')
  }
  expect(result('Comments', ['Lee, 09:14', '3 oaks left', 'Thanks'], ['No comments'])).toBe('fail')
})

test.each([
  ['fail', ['West', '3 oaks', 'East', '2 oaks'], ['West', '2 oaks', 'East', '2 oaks']],
  ['fail', ['West', '3 oaks', 'East', '2 oaks'], ['West', '2 oaks', 'East', '1 oak']],
  ['unknown', ['West', '3 oaks', 'East', '2 oaks'], ['West', 'East', '2 oaks']],
  ['unknown', ['3 oaks', 'Details', 'Open until 9', 'Details'], ['Open until 8', 'Details']],
  ['fail', ['3 oaks', 'Open until 9', '4 oaks', '5 oaks'], ['2 oaks', 'Open until 8', '4 oaks', '4 oaks']],
  ['unknown', ['Lee, 09:14', 'Lee, 09:14', '3 oaks'], ['Lee, 09:14', 'Lee, 09:15']],
] as const)('a partial page with repeated lines gives %s for %j becoming %j', (answer, old, now) => {
  const after = { path: '/shelves', notLoaded: [{ kind: 'blocked', origin: 'https://texts.example' }] }
  for (const record of ['', 'Stock']) {
    const place = { record, field: ['lines'] }
    const current = Reading.parse({ ...read(JSON.stringify(now)), ...place, after })
    const previous = Reading.parse({ ...before(JSON.stringify(old)), ...place })
    expect(compare({ ...check, says: '3 oaks' }, current, previous).result).toBe(answer)
  }
})

test('skipping an addition on a partial page changes the count but only removes the entry', () => {
  const after = { path: '/shelves', notLoaded: [{ kind: 'response', path: '/hours', status: 502 }] }
  for (const record of ['', 'Stock']) {
    const place = { record, field: ['lines'], after }
    const saved = Reading.parse({ ...before('["2 trees","Oak","Pine"]'), ...place })
    const skipped = Reading.parse({ ...read('["1 tree","Pine"]'), ...place, attempt: control })
    expect(compare({ ...check, says: '2 trees' }, skipped, saved).result).toBe('fail')
    expect(compare({ ...check, says: 'Oak' }, skipped, saved).result).toBe('unknown')
    expect(compare({ ...check, says: 'Oak' }, skipped, saved, false).result).toBe('fail')
  }
  const nothing = Reading.parse({ ...observation, attempt: control, state: 'not read', reason: 'Some prices are missing.', notFound: 'entries', after })
  expect(compare({ ...check, says: 'Oak' }, nothing).result).toBe('unknown')
  expect(compare({ ...check, says: 'Oak' }, nothing, undefined, false).result).toBe('fail')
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

test('an ordered list counts only the extra copies that pushed rows past the old length', () => {
  const list = { ...check, inOrder: true, equals: [{ bin: '6', full: 'false' }, { bin: '5', full: 'true' }] }
  const old = before('[{"bin":6,"full":false},{"bin":5,"full":true}]')
  const extra = { bin: JSON.rawJSON('8'), full: false }
  const found = read('[{"bin":8,"full":false},{"bin":8,"full":false},{"bin":6,"full":false},{"bin":5.0,"full":true}]')
  const result = compare(list, found, old)
  expect(result).toMatchObject({
    result: 'fail', missing: [], tooMuch: [{ bin: '8', full: false }, { bin: '8', full: false }],
  })
  expect(result.rows).toEqual({ missing: [], tooMuch: [extra, extra] })
  expect(result.limitation).toBeUndefined()
})

test('ordered rows beyond the old length still distinguish numbers and booleans from text', () => {
  const list = { ...check, inOrder: true, equals: [['4', 'true'], ['6', 'false']] }
  const old = before('[[4,true]]')
  expect(compare(list, read('[[4,true],[6.0,false]]'), old).result).toBe('pass')
  expect(compare(list, read('[[4,true],["6","false"]]'), old)).toMatchObject({
    result: 'fail', missing: [['6', false]], tooMuch: [['6', 'false']],
  })
})

test('an ordered list with mixed types keeps each position distinct while counting displaced entries', () => {
  const list = { ...check, inOrder: true, equals: ['7', '7', 'true'] }
  const old = before('["7",7,true]')
  expect(compare(list, old).result).toBe('pass')
  expect(compare(list, read('[7,"7",true]'), old)).toMatchObject({ result: 'fail', missing: [], tooMuch: [] })
  expect(compare(list, read('[8,"7",7,true]'), old)).toMatchObject({ result: 'fail', missing: [], tooMuch: ['8'] })
  const longer = { ...list, equals: [...list.equals, '7'] }
  expect(compare(longer, read('["7",7,true,"7"]'), old).result).toBe('pass')
})

test('a displaced row keeps a boolean even where the old row had none', () => {
  const list: Check = { ...check, inOrder: true, equals: [{ bin: '6', full: 'false' }, { bin: '5' }] }
  const old = before('[{"bin":6,"full":true},{"bin":5}]')
  const found = read('[{"bin":8},{"bin":6,"full":false},{"bin":5}]')
  expect(compare(list, found, old)).toMatchObject({ result: 'fail', missing: [], tooMuch: [{ bin: '8' }] })
})

test('a new row in a mixed ordered list shows unchanged values alike', () => {
  const list = { ...check, inOrder: true }
  const typed = compare({ ...list, equals: [['4', 'true'], ['6', null], ['8', 'false']] },
    read('[[8,true]]'), before('[[4,true],[6,null]]'))
  const number = (digits: string) => JSON.rawJSON(digits)
  expect(typed.rows).toEqual({
    missing: [[number('4'), true], [number('6'), null], [number('8'), false]], tooMuch: [[number('8'), true]],
  })
  const old = before('[["width",5],["colour","red"],["open",true]]')
  const mixed = compare({ ...list, equals: [['height', '9'], ['width', '5'], ['colour', 'red'], ['open', 'true']] },
    read('[["height",8],["colour","red"],["open",true]]'), old)
  expect(mixed.rows).toEqual({ missing: [['height', '9'], ['width', '5']], tooMuch: [['height', '8']] })
})

test('an ordered list whose rows hold different types accepts a new or removed row', () => {
  const list = { ...check, inOrder: true }
  const old = before('[["width",5],["colour","red"],["open",true]]')
  const grown = { ...list, equals: [['height', '9'], ['width', '5'], ['colour', 'red'], ['open', 'true']] }
  expect(compare(grown, read('[["height",9],["width",5],["colour","red"],["open",true]]'), old).result).toBe('pass')
  expect(compare({ ...list, equals: grown.equals.slice(2) }, read('[["colour","red"],["open",true]]'), old).result).toBe('pass')
  expect(compare(grown, read('[["height",9],["width","5"],["colour","red"],["open",true]]'), old)).toMatchObject({
    result: 'fail', missing: [['width', '5']], tooMuch: [['width', '5']],
  })
  const twice = { ...list, equals: [['width', '5'], ['width', '5'], ['colour', 'red'], ['open', 'true']] }
  expect(compare(twice, read('[["width",5],["width",5],["colour","red"],["open",true]]'), old).result).toBe('pass')
  expect(compare(grown, read('[["height",9],["width","5"],["width",5],["colour","red"],["open",true]]'), old))
    .toMatchObject({ result: 'fail', missing: [], tooMuch: [['width', '5']] })
})

test('a new or changed row in an ordered list keeps the types on which the old rows agree', () => {
  const old = before('[{"bin":6,"note":null,"tags":[1]},{"bin":5,"note":"dry","tags":[]}]')
  const equals = [{ bin: '7', note: 'wet', tags: ['2'] }, { bin: '6', note: null, tags: ['1'] }]
  const list = { ...check, inOrder: true, equals }
  expect(compare(list, read('[{"bin":7,"note":"wet","tags":[2]},{"bin":6,"note":null,"tags":[1]}]'), old).result).toBe('pass')
  expect(compare(list, read('[{"bin":"7","note":"wet","tags":[2]},{"bin":6,"note":null,"tags":[1]}]'), old).result).toBe('fail')
  expect(compare(list, read('[{"bin":7,"note":"wet","tags":["2"]},{"bin":6,"note":null,"tags":[1]}]'), old).result).toBe('fail')
  const settings = { ...check, inOrder: true, equals: [['width', '9'], ['colour', 'red']] }
  expect(compare(settings, read('[["width","9"],["colour","red"]]'), before('[["width",5],["colour","red"]]')).result).toBe('fail')
})

test('each copy of a displaced row uses its own expected position', () => {
  const equals = [['4', 'true'], ['6', null], ['4', 'true']]
  const old = before('[[4,true],[6,null]]')
  const found = read('[[8,false],[4,true],[6,null],[4,true]]')
  expect(compare({ ...check, inOrder: true, equals }, found, old)).toMatchObject({
    result: 'fail', missing: [], tooMuch: [['8', false]],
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

test('differing rows show their types, but no number looks different only because its type is unknown', () => {
  const [seven, three, two] = ['7', '3', '2'].map(digits => JSON.rawJSON(digits))
  const row = { id: '7', left: '3', sold: 'true' }
  const rows = (value: string, old: string, equals = [row]) => compare({ ...check, equals }, read(value), before(old)).rows
  const typed = { missing: [{ id: seven, left: three, sold: true }], tooMuch: [{ id: seven, left: two, sold: true }] }
  const wrong = '[{"id":7,"left":2,"sold":true}]'
  expect(rows(wrong, '[{"id":7,"left":3,"sold":true}]')).toEqual(typed)
  const mixed = '[{"id":7,"left":3,"sold":true},{"id":null,"left":3,"sold":true}]'
  expect(rows(wrong, mixed)).toEqual(typed)
  // The old build lacks the list, a row or a field of it.
  const none = '"No such page"'
  expect(rows('[{"id":7,"left":3,"sold":true},{"id":7,"left":2,"sold":true}]', none)).toEqual({ ...typed, missing: [] })
  expect(rows(wrong, none)).toEqual({ missing: [row], tooMuch: [{ ...row, left: '2' }] })
  expect(rows('[{"id":7,"left":2,"sold":true},{"id":8,"left":3,"sold":true}]', mixed, [row, { ...row, id: '8' }])).toEqual(typed)
  expect(rows('[{"id":"7","left":3,"sold":true}]', '[{"id":7}]')).toEqual({ missing: [{ ...row, id: seven }], tooMuch: [row] })
  // The old rows differ in their types, and one of the wanted rows isn't among them.
  const [fewer, other] = [{ ...row, left: '2' }, { ...row, id: '8' }]
  expect(rows('[{"id":7,"left":3,"sold":true}]', mixed, [fewer])).toEqual({ missing: [fewer], tooMuch: [row] })
  expect(rows(wrong, mixed, [row, other])).toEqual({ missing: [row, other], tooMuch: [fewer] })
  expect(rows('[{"id":"7","left":3,"sold":true}]', mixed, [row, other]))
    .toEqual({ missing: [...typed.missing, other], tooMuch: [{ id: '7', left: three, sold: true }] })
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

test('what changes from replay to replay makes no other failure', () => {
  const show = (value: unknown) => ({ state: 'read' as const, value: JSON.stringify(value) })
  const list = { ...check, equals: ['Oak'] }
  const replays = [show(['2 trees', 'Cut at 10:02:07']), show(['2 trees', 'Cut at 10:02:19'])]
  const same = (value: unknown, others: Parameters<typeof sameReading>[3] = replays) => sameReading(list, replays[0]!, show(value), others)
  expect(same(['2 trees', 'Cut at 11:30:45'])).toBe(true)
  expect(same(['Cut at 11:30:45', '2 trees'])).toBe(true)
  for (const other of [['3 trees', 'Cut at 11:30:45'], ['2 trees', 'Moved at 11:30:45'], ['2 trees'], '2 trees, Cut at 11:30:45']) {
    expect(same(other)).toBe(false)
  }
  // One replay, or two that show the same, can't tell what changes. Neither can one with other lines.
  for (const other of [replays[0]!, show(['2 trees']), { state: 'not there' as const }]) {
    expect(same(['2 trees', 'Cut at 11:30:45'], [replays[0]!, other])).toBe(false)
  }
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
      expect(compare(gone, read(value)).result).toBe(value === '[]' ? 'pass' : 'fail')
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
  const missing = Reading.parse({ ...observation, state: 'not read', reason, notFound: 'place' })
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

test.each(['as another person', 'with another step'])('a search %s needs its surroundings even with matching failures', kind => {
  const attempt = { ...control, control: kind }
  const after = { path: '/shelves', notLoaded: [{ kind: 'blocked', origin: 'https://photos.example' }] }
  const reason = 'The page did not load completely.'
  for (const notFound of ['place', 'item', 'entries']) {
    const reading = Reading.parse({ ...observation, attempt, after, state: 'not read', reason, notFound })
    expect(compare(inventory, reading).result).toBe('unknown')
    expect(compare(inventory, reading, undefined, false).result).toBe(notFound === 'place' ? 'unknown' : 'fail')
    for (const rule of [gone, { ...check, equals: [] }]) {
      expect(compare(rule, reading, undefined, false)).toMatchObject({ result: 'unknown', reason })
    }
  }
})

test('only an anchored search proves absence', () => {
  const anchored = Reading.parse({ ...absent, anchor: 'West shelf' })
  expect(compare(gone, anchored).result).toBe('pass')
  expect(compare(gone, absent).result).toBe('unknown')
  expect(compare(gone, Reading.parse({ ...anchored, check: 'another' })).result).toBe('unknown')
  // A search for all matches gives a list, and an empty one only where its heading or record was found.
  expect(compare(gone, read('["Oak"]')).result).toBe('fail')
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
