import { readingKey, readingKeys, readInControl, type Check, type Recording } from './cases.ts'
import type { Reading, Trace } from './facts.ts'

type Subject = Pick<Recording, 'readings' | 'control' | 'expectation'>

// A check can have two readings, one per person. A visit identifies each by its exact ID instead of a check.
export function readingsFor(
  recording: Subject, check: Check, trace: Trace, byId: ReadonlyMap<string, Reading>, seen?: Record<string, string>,
) {
  const found = new Map<string, Reading>()
  for (const key of readingKeys(check)) {
    const { as } = readInControl(recording.readings[key]!, recording.control, trace.control)
    const matches = trace.readings.values().map(id => byId.get(id)).filter(r =>
      r && r.attempt.id === trace.id && r.attempt.purpose === trace.purpose && r.attempt.control === trace.control &&
      r.build === trace.build && r.person === as && (!seen || seen[key] === r.id) &&
      (seen && !r.check || r.check === check.id && r.expectation === recording.expectation)).toArray()
    if (matches.length === 1) found.set(key, matches[0]!)
  }
  return found
}

// Where a request failed, an empty list alone proves nothing. In a check of two people it counts beside the other list.
export function listFor(check: Check, reading: Reading): Reading {
  if (!check.or || reading.state !== 'not read' || reading.notFound !== 'entries') return reading
  const { reason, notFound, ...observed } = reading
  return { ...observed, state: 'read', value: '[]' }
}

// The first old value for each reading supplies any types the check left out.
export function originalsFor(recording: Subject, check: Check, readings: Iterable<Reading>) {
  const originals = new Map<string, Reading>()
  for (const r of readings) {
    if (r.expectation !== recording.expectation || r.check !== check.id || r.build !== 'before' || r.state !== 'read' || r.attempt.purpose !== 'before') continue
    const key = readingKey(recording, check, r.person)
    if (key) originals.getOrInsert(key, r)
  }
  return originals
}

// Visit readings have no check ID. Require enough observations of each person in one visit per build.
export function witnessedPairs(recording: Recording, check: string, readings: Reading[], old: boolean) {
  const required = recording.checks.filter(c => c.given || c.id === check)
  if (!required.some(c => c.or)) return true
  const needs = new Map<string, { all: Set<string>, single: Set<string> }>()
  for (const rule of required) for (const key of readingKeys(rule)) {
    const { tab = 'main', ...selector } = recording.readings[key]!
    const person = needs.getOrInsertComputed(selector.as, () => ({ all: new Set(), single: new Set() }))
    const name = JSON.stringify([selector, tab, recording.readAfter?.[key]])
    person.all.add(name)
    if (!rule.or) person.single.add(name)
  }
  const complete = (r: Reading) => r.state === 'read' || r.state === 'not there'
  const visits = Map.groupBy(readings.filter(r => complete(r) || r.state === 'not read' && r.notFound === 'entries'), r => r.attempt.id)
  const witnessed = (build: Reading['build']) => visits.values().some(items => {
    const people = Map.groupBy(items.filter(r => r.build === build), r => r.person)
    return needs.entries().every(([person, { all, single }]) => {
      const seen = people.get(person) ?? []
      return new Set(seen.map(r => r.id)).size >= all.size && new Set(seen.filter(complete).map(r => r.id)).size >= single.size
    })
  })
  return witnessed('after') && (!old || witnessed('before'))
}
