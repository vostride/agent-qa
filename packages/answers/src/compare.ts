import { readingKeys, sameTab, when, type Check, type Expected, type Recording } from '@vostride/protocol/cases'
import type { Case, Reading, Trace } from '@vostride/protocol/facts'
import { listFor } from '@vostride/protocol/measurements'
import { hasFailedResource } from '@vostride/protocol/worker'

const unfinished = 'The page did not load completely.'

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
  // The report keeps known types and shows values compared as text alike.
  rows?: { missing: Value[], tooMuch: Value[] }
  limitation?: string
  reason?: string
}

// Keep the spelling of numbers, even ones too long for a JS number.
export function parse(text: string): Value {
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

// Keep times, UUIDs and long mixed-case IDs together. A random ID need not contain a digit.
const changeable = /(?<![a-z\d])([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|(?<![\w-])(?-i:(?=[\w-]*[a-z])(?=[\w-]*[A-Z]))[\w-]{20,}|[a-z\d]*\d[a-z\d]*(?::\d+)*(?:\.\d+)?)/i

function varies(left: string, right: string, replays: string[]) {
  const sample = replays[0]
  if (!sample || replays.every(value => value === sample)) return false
  // UUIDs generated close together can share the first group of hex digits.
  if (/^[a-f\d-]+$/i.test(sample)) return true
  // Hyphens and underscores can occur inside an ID. Keep a prefix or suffix up to a separator
  // only where it stayed the same in every replay, as in "label-" followed by a random ID.
  for (const step of [1, -1]) {
    let matches = true
    for (let i = step === 1 ? 0 : -1; ; i += step) {
      const char = sample.at(i)
      if (!char || replays.some(value => value.at(i) !== char)) break
      if (left.at(i) !== char || right.at(i) !== char) matches = false
      if (!matches && (char === '-' || char === '_')) return false
    }
  }
  return true
}

// Two different wrong values can both fail a check. Only the same observation
// on the original build can show that the failure was already there.
// What the replays of one build show differently each time, such as the time of an edit, makes no other failure.
export function sameReading(check: Check, left: Shown, right: Shown, replays: Shown[] = []) {
  if (left.state !== 'read' || right.state !== 'read') return left.state === 'not there' && right.state === 'not there'
  // Where each attempt wants a value of its own, two wrong values always differ and still show the same failure.
  if (left.expected && right.expected && JSON.stringify(left.expected) !== JSON.stringify(right.expected)) return true
  // Every second part is changeable.
  function parts(shown: { value: string }) {
    const value = parse(shown.value)
    const unordered = 'equals' in check && !check.inOrder && Array.isArray(value)
    return key(unordered ? value.map(v => key(v)).toSorted() : value).split(changeable)
  }
  const [a, b] = [parts(left), parts(right)]
  const others = replays.filter(r => r.state === 'read').map(parts)
    .filter(o => o.length === a.length && o.every((part, i) => i % 2 === 1 || part === a[i]))
  return a.length === b.length && a.every((part, i) => part === b[i] || (i % 2 === 1 && varies(part, b[i]!, others.map(o => o[i]!))))
}

// Either person can have received either of the two answers. Keep the order inside each answer.
type Observations = ReadonlyMap<string, Shown>

// A fix can expose a different failure of the same check. Only the earlier result has been confirmed.
export function matchesPrevious(check: Check, previous: Case['previous'], shown: Observations, replays?: Observations[]) {
  if (previous?.actual === undefined) return false
  const values = check.or ? previous.actual : [previous.actual]
  const keys = readingKeys(check)
  if (!Array.isArray(values) || values.length !== keys.length) return false
  const before = new Map(keys.map((key, i) => [key, { state: 'read' as const, value: JSON.stringify(values[i]) }]))
  return sameReadings(check, shown, before, replays)
}

export function sameReadings(check: Check, left: Observations, right: Observations, replays: Observations[] = []) {
  const keys = readingKeys(check)
  function match(other: string[]) {
    return keys.every((key, i) => {
      const a = left.get(key)
      const b = right.get(other[i]!)
      return a && b && sameReading(check, a, b, replays.flatMap(m => m.get(key) ?? []))
    })
  }
  return match(keys) || !!check.or && match(keys.toReversed())
}

// A refusal can change hands along with the answer. Of two actions at the same moment the app can refuse either.
// The rest of the setup must still agree.
export function sameRefusals(
  recording: Pick<Recording, 'steps' | 'readings' | 'readAfter'>, check: Check | undefined,
  left: (boolean | number)[], right: (boolean | number)[],
) {
  if (left.length !== right.length) return false
  const together = (i: number) => when(recording.steps[i]) === 'at the same moment'
  const swapped = (i: number, other: number) => left[i] === right[other] && left[other] === right[i]
  if (left.every((value, i) => value === right[i] || together(i) && swapped(i, i - 1) || together(i + 1) && swapped(i, i + 1))) return true
  if (!check?.or || left.length !== recording.steps.length) return false
  function action(key: string) {
    const selector = recording.readings[key]!
    if ('result' in selector) return recording.steps.findIndex(s => 'result' in s && s.result === selector.result)
    return recording.steps.slice(0, recording.readAfter?.[key]).findLastIndex(s =>
      'as' in s && sameTab(s, selector) && s.do !== 'wait' && s.do !== 'request')
  }
  const a = action(check.reading)
  const b = action(check.or)
  return a >= 0 && b >= 0 && left.every((value, i) => value === right[i === a ? b : i === b ? a : i])
}

// Group possible matches without assuming the types of the check's strings.
function hint(value: Value) {
  return key(value, v => number.test(text(v)) ? decimal(text(v)) : text(v))
}

// The types on which all old rows agree, with null where they don't.
function sharedTypes(rows: Value[]): Value {
  const known = rows.filter(row => row !== null)
  const kinds = new Set(known.map(row => kindOf(row) ?? (Array.isArray(row) ? 'list' : 'entry')))
  if (kinds.size !== 1) return null
  if (kindOf(known[0])) return known[0]!
  const fields = Map.groupBy(known.flatMap(row => Object.entries(row as { [key: string]: Value })), ([name]) => name)
  const shared = [...fields].map(([name, all]) => [name, sharedTypes(all.map(([, value]) => value))] as const)
  return kinds.has('list') ? shared.map(([, value]) => value) : Object.fromEntries(shared)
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
    // A new row that matched must not change how we show a missing old row.
    untyped: (row: Value) => !groups.has(hint(row)), mixed: true,
  }
}

function prepare(check: Equality, actual: Value | undefined, old: Value | undefined, result: Comparison) {
  let untyped = false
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
      untyped ||= expected
      return text(value)
    }
    if (!expected || kind === 'text' || typeof value !== 'string') return value
    if (kind === 'number' && number.test(value)) return JSON.rawJSON(value)
    if (kind === 'boolean' && (value === 'true' || value === 'false')) return value === 'true'
    result.reason = 'The expected value does not describe a ' + kind + '.'
    return value
  }

  if (Array.isArray(old) && old.length && Array.isArray(check.equals)) {
    const shape = key(old[0]!, kindOf)
    if (old.every(item => key(item, kindOf) === shape)) {
      return {
        wanted: check.equals.map(item => convert(item, old[0], true)),
        found: Array.isArray(actual) ? actual.map(item => convert(item, old[0], false)) : actual,
        untyped: () => untyped, mixed: false,
      }
    }
    if (!check.inOrder) return mixedList(old, check.equals, actual, convert)

    // A new or removed row moves those after it, so each takes its types from its own old copy.
    // A changed row has none and uses the old row in its place, unless that one is expected elsewhere.
    const copies = Map.groupBy(old, hint)
    const expected = new Set(check.equals.map(hint))
    const shared = sharedTypes(old)
    const samples = new Map<string, Value[]>()
    const unclear = new Set<Value>()
    const wanted = check.equals.map((item, i) => {
      const id = hint(item)
      const used = samples.getOrInsertComputed(id, () => [])
      const changed = i < old.length && !expected.has(hint(old[i]!)) ? old[i] : undefined
      const sample = copies.get(id)?.[used.length] ?? changed ?? shared
      used.push(sample)
      untyped = false
      const row = convert(item, sample, true)
      if (untyped) unclear.add(row)
      return row
    })
    // The same digits can occur as both a number and text, so several copies go in order.
    const seen = new Map<string, number>()
    const found = Array.isArray(actual) ? actual.map(item => {
      const id = hint(item)
      const n = seen.get(id) ?? 0
      seen.set(id, n + 1)
      const used = samples.get(id) ?? copies.get(id) ?? [shared]
      return convert(item, used[n < used.length ? n : 0], false)
    }) : actual
    return { wanted, found, untyped: (row: Value) => unclear.has(row), mixed: true }
  }
  return {
    wanted: convert(check.equals, old, true),
    found: actual === undefined ? undefined : convert(actual, old, false),
    untyped: () => untyped, mixed: false,
  }
}

function difference(values: Value[], keys: string[], other: string[]) {
  const counts = new Map<string, number>()
  for (const k of other) counts.set(k, (counts.get(k) ?? 0) + 1)
  return values.filter((_, i) => {
    const k = keys[i]!
    const left = counts.get(k)
    if (!left) return true
    counts.set(k, left - 1)
    return false
  })
}

function asText(value: Value): Value {
  return JSON.parse(JSON.stringify(value, (_, v) => typeof v === 'boolean' || JSON.isRawJSON(v) ? text(v) : v))
}

// Whole rows keep their names. Selected columns are saved in order, with a single cell on its own.
function extensionExpected(wanted: Expected, actual: Value | undefined, fields: string[]): Expected {
  if (!Array.isArray(wanted) || !Array.isArray(actual)) return wanted
  const sample = actual[0]
  if (sample && typeof sample === 'object' && !Array.isArray(sample)) {
    const names = Object.keys(sample)
    return wanted.map(row => Array.isArray(row) && names.length === row.length
      ? Object.fromEntries(names.map((name, i) => [name, row[i]!])) : row)
  }
  return wanted.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row
    if (Object.keys(row).length !== fields.length || !fields.every(name => Object.hasOwn(row, name))) return row
    return fields.length === 1 ? row[fields[0]!]! : fields.map(name => row[name]!)
  })
}

// A stored difference uses the same decimal strings as a check.
function saved(unmatched: Value[]): Entries {
  return JSON.parse(JSON.stringify(unmatched, (_, v) => JSON.isRawJSON(v) ? v.rawJSON : v))
}

function equals(check: Equality, actual: Value | undefined, old: Value | undefined, result: Comparison, partialPage: boolean) {
  const { wanted, found, untyped, mixed } = prepare(check, actual, old, result)
  result.expected = JSON.stringify(wanted)
  if (found === undefined) return false
  if (!Array.isArray(wanted) || !Array.isArray(found) || !Array.isArray(actual)) return key(wanted) === key(found)

  const left = wanted.map(v => key(v))
  const right = found.map(v => key(v))
  const missing = difference(wanted, left, right)
  const tooMuch = difference(actual, right, left)
  result.missing = saved(missing)
  result.tooMuch = saved(tooMuch)
  if (partialPage && result.missing.length) {
    // Visible entries can contradict the requested values or order even if more could follow.
    result.missing = []
    let seen = 0
    for (const entry of left) if (entry === right[seen]) seen++
    if (!result.tooMuch.length && (!check.inOrder || seen === right.length)) result.reason ??= unfinished
    return false
  }
  // The saved rows stringify numbers but keep booleans. Show the values actually
  // compared when a missing row has fields whose types we couldn't infer.
  if (tooMuch.length && missing.some(untyped)) {
    const extra = difference(found, right, left)
    const onlyTypes = new Set(missing.map(v => hint(v))).intersection(new Set(extra.map(v => hint(v))))
    // In a mixed list some rows have more of their types than others. Then all are shown as text.
    const alike = (row: Value) => !mixed || onlyTypes.has(hint(row)) ? row : asText(row)
    result.rows = { missing: missing.map(alike), tooMuch: extra.map(alike) }
  } else if (missing.length || tooMuch.length) {
    result.rows = { missing, tooMuch }
  }
  return !result.missing.length && !result.tooMuch.length && (!check.inOrder || left.every((k, i) => k === right[i]))
}

function says(value: Value | undefined, words: string): boolean {
  if (typeof value === 'string') return value.includes(words)
  return !!value && typeof value === 'object' && !JSON.isRawJSON(value) && Object.values(value).some(part => says(part, words))
}

// A changed count can also change the plural, as in "1 tree" and "2 trees".
function unnumbered(line: Value) {
  return typeof line === 'string' ? line.replaceAll(/\d+/g, '0').replaceAll(/\b(0 \p{L}+)s\b/gu, '$1') : line
}

// An incomplete page can show that a line changed, but not that one is gone. A new line in its place, beside
// the same line or under the same heading shows it, unless the other lines of that kind explain it.
function changedText(reading: Reading, lines: Value[], original: Reading | undefined, words: string) {
  if (reading.field[0] !== 'lines' || original?.state !== 'read' || original.record !== reading.record) return false
  const before = parse(original.value)
  if (!Array.isArray(before)) return false
  // Two shelves can now show the same count. Only the extra copy is new.
  const previous = Map.groupBy(before, line => line)
  const current = Map.groupBy(lines, line => line)
  const oldKinds = before.map(unnumbered)
  const kinds = lines.map(unnumbered)
  const others = Map.groupBy(oldKinds.filter((_, i) => !says(before[i], words)), kind => kind)
  const visible = Map.groupBy(kinds, kind => kind)
  return before.some((old, at) => says(old, words) && lines.some((line, i) => {
    const kind = kinds[i]!
    const same = kind === oldKinds[at]
    const added = current.get(line)!.length > (previous.get(line)?.length ?? 0)
    const inPlace = i === at && lines[i - 1] === before[at - 1] && lines[i + 1] === before[at + 1]
    // The next entry can move up and show a new time. Only a line of the same kind can still be the old one.
    if (visible.get(kind)!.length <= (others.get(kind)?.length ?? 0)) return same && added && inPlace
    // Its new number can be one that another line had before.
    if ([-1, 1].some(d => before[at + d] !== undefined && kinds[i + d] === oldKinds[at + d])) return same || added
    return added && (reading.record || inPlace || (same && i === at))
  }))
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

// A failed request may have kept something off the page. Only the caller can rule that out.
export function compare(
  asked: Check, reading: Reading | undefined, oldReading?: Reading, incomplete = hasFailedResource(reading?.after),
): Comparison {
  const check = filledIn(asked, reading?.expected)
  const result: Comparison = {
    check: check.id, given: !!check.given, result: 'unknown', reading: reading?.id,
    expected: 'gone' in check ? 'not there' : JSON.stringify('says' in check ? check.says : check.equals),
    actual: reading?.state === 'read' ? reading.value : reading?.state, missing: [], tooMuch: [],
  }
  if (!reading) return { ...result, reason: 'The reading is missing.' }
  if (reading.check && reading.check !== check.id) return { ...result, reason: 'The reading belongs to another check.' }
  const refusal = reading.state === 'not there' ? reading.reason : undefined
  // Another step or person must still reach the place to look in. Only skipping
  // the deciding step can show that the step itself opens the page or section.
  const omitted = reading.attempt.control === 'without the deciding step'
  const missing = reading.state === 'not read' && !incomplete && reading.notFound
  const lost = omitted ? refusal || missing : missing && missing !== 'place'
  if (lost && reading.build === 'after' && reading.attempt.control && wantsValue(check)) return { ...result, result: 'fail' }
  if (reading.state === 'not read') return { ...result, reason: reading.reason }
  if (reading.state === 'more than one') return { ...result, reason: reading.reason ?? 'More than one matched.' }
  if (refusal && !underTest({ build: reading.build, purpose: reading.attempt.purpose })) return { ...result, reason: refusal }
  if ('gone' in check) {
    // A search for all matches gives an empty list once it has found the heading or record around it.
    if (reading.state === 'read') return { ...result, result: reading.value === '[]' ? 'pass' : 'fail' }
    if (!reading.anchor) return { ...result, reason: refusal ?? 'Nothing confirmed the surrounding page.' }
    return { ...result, result: 'pass' }
  }

  const actual = reading.state === 'read' ? parse(reading.value) : undefined
  // A completed download has its own contents even if the surrounding page is incomplete.
  const partialPage = incomplete && !reading.kept?.some(name => !/\.(?:png|jpe?g|webp)$/i.test(name))
  const original = oldReading?.build === 'before' && oldReading.state === 'read' && oldReading.check === check.id &&
    (!reading.expectation || oldReading.expectation === reading.expectation) ? oldReading : undefined
  if ('says' in check) {
    if (says(actual, check.says)) return { ...result, result: 'pass' }
    if (partialPage && Array.isArray(actual)) {
      // Several columns selected from a single row are a complete value.
      const row = reading.field.length > 1 && !Array.isArray(actual[0])
      if (!row && !changedText(reading, actual, original, check.says)) {
        return { ...result, reason: unfinished }
      }
    }
    return { ...result, result: 'fail' }
  }

  let old: Value | undefined
  if (!check.kind) {
    if (reading.build === 'before') old = actual
    else if (original) {
      old = parse(original.value)
      result.before = original.id
    }
  }
  // An extension records its name and the part that was read as “name part”. Every cell is already text.
  const same = reading.place.startsWith(reading.record + ' ')
    ? equals({ ...check, kind: 'text', equals: extensionExpected(check.equals, actual, reading.field) }, actual, undefined, result, false)
    : equals(check, actual, old, result, partialPage)
  if (!result.reason) result.result = same ? 'pass' : 'fail'
  return result
}

type Readings = ReadonlyMap<string, Reading>

export function compareCheck(
  check: Check, readings: Readings, before?: Readings, incomplete?: ReadonlyMap<string, boolean>,
): Comparison {
  function side(key: string) {
    const found = readings.get(key)
    const reading = found && listFor(check, found)
    return [reading, compare(check, reading, before?.get(key), incomplete?.get(key))] as const
  }
  const [a, first] = side(check.reading)
  if (!check.or) return first
  const [b, second] = side(check.or)
  const joint: Comparison = {
    check: check.id, given: !!check.given, result: 'unknown', reading: a?.id, expected: first.expected,
    missing: [], tooMuch: [], limitation: first.limitation ?? second.limitation,
  }
  if (!a || !b) return { ...joint, reason: 'The reading is missing.' }
  if (a.id === b.id || a.person === b.person || a.attempt.id !== b.attempt.id || a.build !== b.build ||
    a.attempt.purpose !== b.attempt.purpose || a.attempt.control !== b.attempt.control) {
    return { ...joint, reason: 'Read as two different people in the same attempt.' }
  }
  if (a.state === 'read' && b.state === 'read') joint.actual = '[' + a.value + ',' + b.value + ']'
  for (const [item, other, reading] of [[first, second, a], [second, first, b]] as const) {
    if (item.result !== 'unknown') continue
    // If one person saw the message, a list without it on the other page suffices even with a blocked resource.
    if (other.result === 'pass' && reading.state === 'read' && Array.isArray(parse(reading.value)) &&
      compare(check, reading, undefined, false).result === 'fail') continue
    return { ...joint, reason: item.reason }
  }
  if ((first.result === 'pass') !== (second.result === 'pass')) return { ...joint, result: 'pass' }
  // Where nobody saw it, the blocked resource could have kept it from both.
  const unproven = (key: string, reading: Reading) =>
    reading.state === 'read' && reading.value === '[]' && (incomplete?.get(key) ?? hasFailedResource(reading.after))
  if (unproven(check.reading, a) || unproven(check.or, b)) return { ...joint, reason: unfinished }
  return { ...joint, result: 'fail' }
}
