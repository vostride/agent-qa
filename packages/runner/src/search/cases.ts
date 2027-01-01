import { uncompared } from '@vostride/answers/accessibility'
import { compareCheck } from '@vostride/answers/compare'
import { effectId, groups, needsTiming, sameTab, when, type Recording } from '@vostride/protocol/cases'
import { originalCheck, type Case, type Replacement, type SavedExpectation } from '@vostride/protocol/facts'
import { originalsFor } from '@vostride/protocol/measurements'
import { play } from '../attempt.ts'
import { followUps, type Lead } from '../follow-ups.ts'
import { playing } from '../limit.ts'
import type { Restored } from '../repairs.ts'
import { replay } from '../replay.ts'
import type { AssessCase, Assessment } from '../tools/cases.ts'
import type { Worker } from '../worker.ts'
import type { Doubt } from './jobs.ts'

type Options = {
  restored: Restored
  setup: Parameters<typeof replay>[0] & { worker: Worker }
  announce: (pending: Case[]) => Promise<unknown>
  secondLooks: (doubts: Doubt[], signal: AbortSignal) => Promise<void>
  compareRecordings: (
    expectation: SavedExpectation, original: Recording, replacement: Recording, signal: AbortSignal,
  ) => Promise<Replacement | undefined>
}

const asks = (item: Case, wanted: 'second look' | 'full recording') => item.next?.some(n => 'ask' in n && n.ask === wanted)

// What nobody has promised becomes a question anyway, and a second reader would not change that.
export function doubtful(item: Case, { basis, loss }: SavedExpectation) {
  return asks(item, 'second look') && (basis !== 'idea' || !!loss)
}

// Timing the page loads alone cannot replace two simultaneous writes.
function keepsTiming(original: Recording, replacement: Recording) {
  function required({ steps }: Recording) {
    let number = 0
    return groups(steps).filter(group => {
      number += group.length
      return needsTiming(steps, number)
    })
  }
  const wanted = required(original)
  let next = wanted.next().value
  for (const group of required(replacement)) {
    if (!next) break
    if (when(next[1]) !== when(group[1]) || group.length !== next.length) continue
    if (next.every((step, i) => {
      const other = group[i]!
      return 'as' in step && 'as' in other && sameTab(step, other) && (step.do === 'open' || other.do !== 'open')
    })) next = wanted.next().value
  }
  return !next
}

// The sessions wait for one answer to each case, so everything that code can find out about it happens here.
export function caseAssessor({ restored, setup, announce, secondLooks, compareRecordings }: Options): AssessCase {
  const { saved, previousFor } = restored
  const { run, worker } = setup
  const tried = new Set<string>()

  function test({ expectation, recording, seen, signal }: Assessment, full?: Recording) {
    const subject = { expectation, recording: full ?? recording, previous: previousFor(full ?? recording), signal }
    return replay(setup, saved, { ...subject, seen: seen && { ...seen, full: !!full } })
  }

  // Everything that the visit did becomes a case of its own, and the shorter recording stays as it was handed in.
  // Where somebody wrote the promise by hand, it still names the check that it goes on with, or it would count as theirs.
  async function wholeVisit(recording: Recording, { writtenBy }: SavedExpectation) {
    const used = new Set(saved.recordings.flatMap(r => r.checks.map(c => c.id)))
    let number = 0
    const checks = recording.checks.map(({ replaces, ...check }) => {
      let id = 'c' + ++number
      while (used.has(id)) id = 'c' + ++number
      return { ...check, id, ...(writtenBy === 'hand' && replaces && { replaces }) }
    })
    const visit = { ...recording, checks } as Recording
    saved.recordings.push(visit)
    await run.add({ kind: 'recording', recording: visit })
    return visit
  }

  async function vary(recording: Recording, signal: AbortSignal): Promise<Lead[]> {
    const checks = new Set(recording.checks.map(c => c.id))
    const trace = saved.attempts.findLast(t => t.eligible && (t.purpose === 'first' || t.purpose === 'again') && checks.has(t.check!))
    if (!trace) return []
    return followUps({
      recording, trace, tried, signal,
      async play(look) {
        async function on(build: 'before' | 'after') {
          const result = await play({ ...setup, ...look, build })
          saved.attempts.push(result.trace)
          saved.readings.push(...result.readings)
          return result
        }
        const result = await on('after')
        if (uncompared(saved).has(result.trace.id)) await on('before')
        return result
      },
      compare(check, readings) {
        return compareCheck(check, readings, originalsFor(recording, check, saved.readings)).result
      },
    })
  }

  async function weigh(expectation: SavedExpectation, recording: Recording, cases: Case[], signal: AbortSignal) {
    const passed = new Set(cases.filter(c => c.answer === 'works').map(c => c.check))
    const first = originalCheck(saved.recordings)
    const corrected = Map.groupBy(recording.checks.filter(c => c.replaces && passed.has(c.id)),
      c => saved.recordings.find(r => r.checks.some(old => old.id === effectId(first(c.id))))!)
    for (const [original, checks] of corrected) {
      const verdict: Replacement | undefined = keepsTiming(original, recording)
        ? await compareRecordings(expectation, original, recording, signal)
        : { answer: 'less', why: 'Repeat the timed actions together with the same people in the same tabs.' }
      if (!verdict) continue
      const { answer, why } = verdict
      ;(saved.replacements ??= []).push(...checks.map(c => ({ expectation: expectation.id, check: c.id, answer, why })))
    }
  }

  return async function assessCase(input) {
    const { expectation, recording, seen, known, signal } = input
    if (!worker.available) throw new Error('The browser worker closed before this case could run.')
    let cases = known ?? await test(input)
    let visit: Recording | undefined
    if (seen && cases.some(c => asks(c, 'full recording'))) {
      visit = await wholeVisit(seen.recording, expectation)
      const whole = await test(input, visit)
      cases = [...await test({ ...input, seen: undefined }), ...whole]
    }
    const reviewed = new Set(saved.validations?.map(v => v.check))
    const doubts = cases.filter(c => doubtful(c, expectation) && !reviewed.has(c.check!)).map(item => ({
      expectation, item, recording: visit?.checks.some(c => c.id === item.check) ? visit : recording,
    }))
    let leads: Lead[] = []
    try {
      if (doubts.length) {
        const pending = known ? [] : cases
        await announce(pending)
        await secondLooks(doubts, signal)
        await announce(pending)
      }
      signal.throwIfAborted()
      if (cases.every(c => c.answer === 'works')) leads = await playing(saved)(() => vary(recording, signal), { signal })
      await weigh(expectation, recording, cases, signal)
    } catch (error) {
      // What the replays have shown counts, also if there was no time to look further.
      if (!signal.aborted) throw error
    }
    return { cases, visit, leads }
  }
}
