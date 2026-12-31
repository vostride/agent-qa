import type { Check, Expected } from '@vostride/protocol/cases'
import type { Case, Reading, Trace } from '@vostride/protocol/facts'

type Equality = Extract<Check, { equals: unknown }>
type Value = null | string | boolean | RawJSON | Value[] | { [key: string]: Value }
type Entries = NonNullable<Case['missing']>

export type Comparison = {
  result: 'pass' | 'fail' | 'unknown'
  check: string
  given: boolean
  reading?: string
  before?: string
  // Values are JSON text. A search state such as "not there" has no quotes.
  expected: string
  actual?: string
  missing: Entries
  tooMuch: Entries
  limitation?: string
  reason?: string
}

function parse(text: string): Value {
  return JSON.parse(text, (_, value, context) => typeof value === 'number' ? JSON.rawJSON(context.source!) : value)
}

const number = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/

// Move the point by adjusting the exponent, never by expanding or rounding the number.
function decimal(text: string) {
  const [, sign, whole, fraction = '', exponent = '0'] = number.exec(text)!
  const digits = (whole + fraction).replace(/^0+/, '')
  if (!digits) return '0'
  let end = digits.length
  while (digits[end - 1] === '0') end--
  const power = BigInt(exponent) + BigInt(digits.length - end - fraction.length)
  return sign + digits.slice(0, end) + 'e' + power
}

function kindOf(value?: Value) {
  if (JSON.isRawJSON(value)) return 'number'
  if (typeof value === 'boolean') return 'boolean'
  if (typeof value === 'string') return 'text'
}

type Scalar = string | boolean | RawJSON
const text = (value: Scalar) => JSON.isRawJSON(value) ? value.rawJSON : String(value)
const exact = (value: Scalar) => JSON.isRawJSON(value) ? JSON.rawJSON(decimal(value.rawJSON)) : value

function key(value: Value, scalar: (v: Scalar) => Scalar | undefined = exact) {
  return JSON.stringify(value, (_, part: Value) => {
    if (part === null || Array.isArray(part)) return part
    if (typeof part !== 'object' || JSON.isRawJSON(part)) return scalar(part)
    return Object.fromEntries(Object.keys(part).toSorted().map(k => [k, part[k]]))
  })
}

type Shown = Pick<Extract<Reading, { state: 'read' }>, 'state' | 'value' | 'expected'> | { state: Exclude<Reading['state'], 'read'> }

// Two different wrong values can both fail a check. Only the same observation
// on the original build can show that the failure was already there.
export function sameReading(check: Check, left: Shown, right: Shown) {
  if (left.state !== 'read' || right.state !== 'read') return left.state === 'not there' && right.state === 'not there'
  // Where each attempt wants a value of its own, two wrong values always differ and still show the same failure.
  if (left.expected && right.expected && JSON.stringify(left.expected) !== JSON.stringify(right.expected)) return true
  const a = parse(left.value)
  const b = parse(right.value)
  if ('equals' in check && !check.inOrder && Array.isArray(a) && Array.isArray(b)) {
    const sorted = (values: Value[]) => values.map(v => key(v)).toSorted()
    return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b))
  }
  return key(a) === key(b)
}

// Group possible matches without assuming the types of the check's strings.
function hint(value: Value) {
  return key(value, v => number.test(text(v)) ? decimal(text(v)) : text(v))
}

type Convert = (value: Value, previous: Value | undefined, expected: boolean) => Value

function mixedList(old: Value[], wanted: Value[], found: Value | undefined, convert: Convert) {
  const entries = Map.groupBy(old, item => key(item)).entries().map(([id, items]) =>
    ({ id, sample: items[0]!, count: items.length, used: new Set<number>() }))
  const groups = Map.groupBy(entries, entry => hint(entry.sample))
  for (const [id, group] of groups) {
    if (group.length > 1) groups.set(id, group.toSorted((a, b) => a.id < b.id ? -1 : 1))
  }
  const choices = wanted.map(item => groups.get(hint(item)) ?? [])

  // Both 1 and "1" can supply the type for "1", but only the number fits
  // "1.0". Move an earlier assignment if the next row needs its place.
  function assign(i: number, seen: Set<string>): boolean {
    for (const entry of choices[i]!) {
      if (seen.has(entry.id) || key(convert(wanted[i]!, entry.sample, true)) !== entry.id) continue
      seen.add(entry.id)
      if (entry.used.size === entry.count) {
        const other = entry.used.values().find(j => assign(j, seen))
        if (other === undefined) continue
        entry.used.delete(other)
      }
      entry.used.add(i)
      return true
    }
    return false
  }
  for (const [i, options] of choices.entries()) if (options.length > 1) assign(i, new Set())
  return {
    wanted: wanted.map((item, i) => {
      const options = choices[i]!
      const match = options.find(entry => entry.used.has(i)) ?? options[0]
      return convert(item, match?.sample, true)
    }),
    found: Array.isArray(found) ? found.map(item => convert(item, groups.get(hint(item))?.[0]?.sample, false)) : found,
  }
}

function prepare(check: Equality, actual: Value | undefined, old: Value | undefined, result: Comparison) {
  function convert(value: Value, previous: Value | undefined, expected: boolean): Value {
    if (value === null) return null
    if (Array.isArray(value)) {
      return value.map((item, i) => convert(item, Array.isArray(previous) ? previous[i] : undefined, expected))
    }
    if (typeof value === 'object' && !JSON.isRawJSON(value)) {
      const fields = previous && typeof previous === 'object' && !Array.isArray(previous) && !JSON.isRawJSON(previous)
        ? previous : {}
      return Object.fromEntries(Object.entries(value).map(([k, v]) =>
        [k, convert(v, Object.hasOwn(fields, k) ? fields[k] : undefined, expected)]))
    }
    const kind = check.kind ?? kindOf(previous)
    if (!kind) {
      result.limitation = 'Compared as text where neither the check nor the old reading gave a type.'
      return text(value)
    }
    if (!expected || kind === 'text' || typeof value !== 'string') return value
    if (kind === 'number' && number.test(value)) return JSON.rawJSON(value)
    if (kind === 'boolean' && (value === 'true' || value === 'false')) return value === 'true'
    result.reason = 'The expected value does not describe a ' + kind + '.'
    return value
  }

  if (!check.inOrder && Array.isArray(old) && old.length && Array.isArray(check.equals)) {
    const shape = key(old[0]!, kindOf)
    if (old.some(item => key(item, kindOf) !== shape)) return mixedList(old, check.equals, actual, convert)
    return {
      wanted: check.equals.map(item => convert(item, old[0], true)),
      found: Array.isArray(actual) ? actual.map(item => convert(item, old[0], false)) : actual,
    }
  }
  return { wanted: convert(check.equals, old, true), found: actual === undefined ? undefined : convert(actual, old, false) }
}

function difference(values: Value[], keys: string[], other: string[]): Entries {
  const counts = new Map<string, number>()
  for (const k of other) counts.set(k, (counts.get(k) ?? 0) + 1)
  const unmatched = values.filter((_, i) => {
    const k = keys[i]!
    const left = counts.get(k)
    if (!left) return true
    counts.set(k, left - 1)
    return false
  })
  // A stored difference uses the same decimal strings as a check.
  return JSON.parse(JSON.stringify(unmatched, (_, v) => JSON.isRawJSON(v) ? v.rawJSON : v))
}

function equals(check: Equality, actual: Value | undefined, old: Value | undefined, result: Comparison) {
  const { wanted, found } = prepare(check, actual, old, result)
  result.expected = JSON.stringify(wanted)
  if (found === undefined) return false
  if (!Array.isArray(wanted) || !Array.isArray(found) || !Array.isArray(actual)) return key(wanted) === key(found)

  const left = wanted.map(v => key(v))
  const right = found.map(v => key(v))
  result.missing = difference(wanted, left, right)
  result.tooMuch = difference(actual, right, left)
  return !result.missing.length && !result.tooMuch.length && (!check.inOrder || left.every((k, i) => k === right[i]))
}

function says(value: Value | undefined, words: string): boolean {
  if (typeof value === 'string') return value.includes(words)
  return !!value && typeof value === 'object' && !JSON.isRawJSON(value) && Object.values(value).some(part => says(part, words))
}

// The build that has to keep the promise. A comparison or a control needs a page that opens.
export function underTest({ build, purpose }: Pick<Trace, 'build' | 'purpose'>) {
  return build === 'failing' || (build === 'after' && purpose !== 'control')
}

// Absence and an empty list also hold where nothing was found at all.
export function wantsValue(check: Check) {
  return !('gone' in check) && !('equals' in check && Array.isArray(check.equals) && !check.equals.length)
}

// The check as its attempt had to meet it, with the values that were saved there.
export function filledIn(check: Check, expected: Expected | undefined): Check {
  if (expected === undefined) return check
  if ('equals' in check) return { ...check, equals: expected }
  return 'says' in check && typeof expected === 'string' ? { ...check, says: expected } : check
}

export function compare(asked: Check, reading: Reading | undefined, oldReading?: Reading): Comparison {
  const check = filledIn(asked, reading?.expected)
  const result: Comparison = {
    check: check.id, given: !!check.given, result: 'unknown', reading: reading?.id,
    expected: 'gone' in check ? 'not there' : JSON.stringify('says' in check ? check.says : check.equals),
    actual: reading?.state === 'read' ? reading.value : reading?.state, missing: [], tooMuch: [],
  }
  if (!reading) return { ...result, reason: 'The reading is missing.' }
  if (reading.check && reading.check !== check.id) return { ...result, reason: 'The reading belongs to another check.' }
  const refusal = reading.state === 'not there' ? reading.reason : undefined
  // With only the deciding step left out, a page or a list that is missing there shows what that step does.
  const lost = refusal || (reading.state === 'not read' && reading.placeMissing)
  if (lost && reading.attempt.control === 'without the deciding step' && wantsValue(check)) return { ...result, result: 'fail' }
  if (reading.state === 'not read') return { ...result, reason: reading.reason }
  if (reading.state === 'more than one') return { ...result, reason: reading.reason ?? 'More than one matched.' }
  if (refusal && !underTest({ build: reading.build, purpose: reading.attempt.purpose })) return { ...result, reason: refusal }
  if ('gone' in check) {
    if (reading.state === 'read') return { ...result, result: 'fail' }
    if (!reading.anchor) return { ...result, reason: refusal ?? 'Nothing confirmed the surrounding page.' }
    return { ...result, result: 'pass' }
  }

  const actual = reading.state === 'read' ? parse(reading.value) : undefined
  if ('says' in check) return { ...result, result: says(actual, check.says) ? 'pass' : 'fail' }

  let old: Value | undefined
  if (!check.kind) {
    if (reading.build === 'before') old = actual
    else if (oldReading?.build === 'before' && oldReading.state === 'read' && oldReading.check === check.id &&
      (!reading.expectation || oldReading.expectation === reading.expectation)) {
      old = parse(oldReading.value)
      result.before = oldReading.id
    }
  }
  const same = equals(check, actual, old, result)
  if (!result.reason) result.result = same ? 'pass' : 'fail'
  return result
}
