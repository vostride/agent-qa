import type { Control } from './base.ts'
import type { Recording, Step } from './cases.ts'
import type { Case, Order, Trace } from './facts.ts'

type Place = { as: string, tab?: string }
export const sameTab = (a: Place, b: Place) => a.as === b.as && (a.tab ?? 'main') === (b.tab ?? 'main')
export const when = (step?: Step) => step && 'when' in step ? step.when : undefined
export const omittedStep = (steps: readonly Step[], control?: Control) => control === 'without the deciding step'
  ? steps.findIndex(s => 'deciding' in s && s.deciding) + 1 : 0

export function untimed(step: Step) {
  if (!('when' in step)) return step
  const { when, ...action } = step
  return action
}

// Keep the original positions until the control has been applied.
export function stepsIn({ steps, control }: Pick<Recording, 'steps' | 'control'>, kind?: Control) {
  if (kind === 'with another step' && control && 'step' in control && control.number <= steps.length) {
    return steps.with(control.number - 1, control.step)
  }
  if (kind === 'as another person' && control && 'as' in control) {
    return steps.map(step => 'as' in step && Object.hasOwn(control.as, step.as) ? { ...step, as: control.as[step.as]! } : step)
  }
  return steps
}

// The step that switches to the new build, or 0 if an attempt begins with it. A control can leave the update out and never get there.
export function updateIn(recording: Pick<Recording, 'steps' | 'control'>, control?: Control) {
  const steps = stepsIn(recording, control)
  const update = steps.findIndex(s => s.do === 'update') + 1
  if (update && update !== omittedStep(steps, control)) return update
  return recording.steps.some(s => s.do === 'update') ? Infinity : 0
}

// A marker belongs to the action immediately before it. Never reach back across a missing step.
export function* groups(steps: readonly Step[], omitted = 0) {
  for (let i = 0; i < steps.length;) {
    const first = steps[i++]!
    if (i === omitted) continue
    const group = [omitted && i === omitted + 1 ? untimed(first) : first]
    while (i + 1 !== omitted && when(steps[i])) group.push(steps[i++]!)
    yield group
  }
}

export function groupKind(group: readonly Step[]) {
  const [first, second] = group
  if (!first || !second || !('as' in first) || !('as' in second)) return
  if (when(second) === 'before the answer') return 'late answer'
  if (when(second) === 'at the same moment') return first.as === second.as ? 'double click' : 'two people'
}

export const twoPeople = (steps: readonly Step[], omitted = 0) => groups(steps, omitted).some(group => groupKind(group) === 'two people')
export const twoPeopleIn = (recording: Recording, control?: Control) =>
  twoPeople(stepsIn(recording, control), omittedStep(recording.steps, control))
export const simultaneous = (steps: readonly Step[]) => steps.some(s => when(s) === 'at the same moment')

export const needsOrder = (steps: readonly Step[]) => steps.some((s, i) => when(s) === 'at the same moment' &&
  groupKind([steps[i - 1]!, s]) === 'two people' && needsTiming(steps, i + 1))

// A different recording still has to establish a lone earlier failure on every try.
export function controlCount(steps: readonly Step[], previous: Case['previous']) {
  if (!previous?.failed || previous.failed >= (previous.tried ?? 0)) return 1
  return simultaneous(steps) && !(previous.inherited && (previous.seen ?? previous.failed) === 1) ? 2 : 5
}

export function releaseOrder(trace: Pick<Trace, 'steps'>) {
  for (const { timing } of trace.steps) if (timing === 'forward' || timing === 'reverse') return timing
}

// A complete series starts with the written order and alternates. The citations can be in any order.
export function bothOrders(traces: Iterable<Trace>) {
  const releases = Object.groupBy(traces, trace => releaseOrder(trace) ?? 'unknown')
  return releases.forward?.length === 3 && releases.reverse?.length === 2
}

// Two opens can just prepare the pages for a later timed action.
export function needsTiming(steps: readonly Step[], number: number) {
  let i = number - 1
  if (!steps[i]) return false
  while (when(steps[i])) i--
  const next = steps[i + 1]
  if (!when(next)) return false
  return steps[i]?.do !== 'open' || next?.do !== 'open' || when(next) !== 'at the same moment' ||
    !steps.values().drop(i + 2).some(when)
}

// A control that changes a step or a person only needs to show that the check can fail.
export function missedTiming(steps: readonly Step[], trace: Trace) {
  if (trace.control && trace.control !== 'on the failing build') return
  return trace.steps.find(s => s.missed && needsTiming(steps, s.number))?.missed
}

// A failure can arrive before its partner's reply. Both belong to the group that stopped the replay.
export function traceProblem(steps: readonly Step[], trace: Trace, omitted: number) {
  let order: Order | undefined
  let offset = 0
  for (const group of groups(steps, omitted)) {
    if (offset >= trace.steps.length) break
    const kind = groupKind(group)
    const played = trace.steps.slice(offset, offset + group.length)
    const complete = played.length === group.length && played.every(s => s.result.outcome === 'done')
    for (const [i, step] of played.entries()) {
      const index = offset + i
      if (!kind || !complete || i !== group.length - 1) {
        if (step.timing || step.missed) return { index, message: 'Only the last step of a completed group can show timing' }
        continue
      }
      const { timing } = step
      if (step.missed) continue
      if (!timing) return { index, message: 'Give the observed timing or say why it was missed' }
      if (timing === 'forward' || timing === 'reverse') {
        if (kind !== 'two people' || order && timing !== order) return { index, message: 'Expected the same release order for every pair of people' }
        order = timing
      } else if (kind !== (timing === 'one request' || timing === 'two requests' ? 'double click' : 'late answer')) {
        return { index, message: 'This timing does not match the actions' }
      }
    }
    offset += group.length
    if (!complete && (kind || trace.purpose !== 'look') && offset < trace.steps.length) {
      return { index: offset - 1, message: 'The replay stopped here' }
    }
  }
}

export const placeholder = /\{([a-z_][\w-]*)(\.[\w.-]+)?\}/gi

function dependency(input: unknown, created: Set<string>): string | undefined {
  if (typeof input === 'string') return input.matchAll(placeholder).find(([, key]) => created.has(key!))?.[0]
  if (input && typeof input === 'object') {
    for (const part of Object.values(input)) {
      const key = dependency(part, created)
      if (key) return key
    }
  }
}

// A visit can start with a tab and values from earlier calls, but timing never spans calls.
export function timingProblem(steps: readonly Step[]) {
  if (when(steps[0])) return { index: 0, field: 'when', message: 'Put both actions together, with when on the later step' }
  let offset = 0
  for (const group of groups(steps)) {
    const start = offset
    offset += group.length
    if (group.length === 1) continue
    const first = group[0]!
    const second = group[1]!
    if (!('as' in first) || first.do === 'wait' || first.do.includes(' ')) {
      return { index: start + 1, field: 'when', message: 'Only a page action or a request can start a timed group' }
    }
    if (when(second) === 'before the answer') {
      for (const [i, step] of group.entries()) {
        if (!i) continue
        if (when(step) !== 'before the answer') {
          return { index: start + i, field: 'when', message: 'Leave out when on the first step of another pair' }
        }
        if (first.do === 'request' || !('as' in step) || !sameTab(first, step)) {
          return { index: start + i, field: 'when', message: 'Before the answer, use page actions by the same person in the same tab' }
        }
      }
    } else if (group.length > 2) {
      return { index: start + 2, field: 'when', message: 'Only two actions can happen at the same moment. Start another pair without when' }
    } else if ('as' in second && first.as === second.as) {
      if (first.do !== 'click' || second.do !== 'click' || !sameTab(first, second) || first.role !== second.role ||
        first.name !== second.name || first.in?.heading !== second.in?.heading || first.in?.record !== second.in?.record || first.dialog !== second.dialog) {
        return { index: start + 1, field: 'when', message: 'Choose two different people or repeat the same click in the same tab' }
      }
      if (first.deciding || second.deciding) {
        return { index: first.deciding ? start : start + 1, field: 'deciding', message: 'Neither click of a double click can be deciding' }
      }
      if (first.makes || first.result) {
        const field = first.makes ? 'makes' : 'result'
        return { index: start, field, message: 'Put ' + field + ' on the second click of a double click' }
      }
    }

    const results = new Set<string>()
    const created = new Set<string>()
    for (const [i, step] of group.entries()) {
      if ('result' in step && step.result) {
        if (results.has(step.result)) return { index: start + i, field: 'result', message: 'Duplicate result “' + step.result + '”' }
        results.add(step.result)
      }
      if (step.do === 'click' && step.makes) {
        const key = step.makes.name
        if (created.has(key)) return { index: start + i, field: 'makes', message: 'Duplicate binding “' + key + '”' }
        created.add(key)
      }
    }
    if (created.size) for (const [i, step] of group.entries()) {
      const key = dependency(step, created)
      if (key) return { index: start + i, field: 'do', message: 'Use ' + key + ' only after the timed actions have finished' }
    }
  }
}
