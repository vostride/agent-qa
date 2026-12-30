import { join } from 'node:path'
import type { Recording } from '@vostride/protocol/cases'
import { crashCheck, type Case, type Run, type SavedExpectation, type Snapshot } from '@vostride/protocol/facts'
import type { Brief } from '@vostride/protocol/session'
import { CannotBegin } from './cannot-begin.ts'
import { interruption } from './clock.ts'
import { citedPages, messages, origins, previousChecks, previousFor } from './repairs/history.ts'
import { acceptPromises, sources } from './sources.ts'
import type { startRun } from './store.ts'
import { sameCase } from './tools/cases.ts'

type Store = Awaited<ReturnType<typeof startRun>>
type Saved = Pick<Run, 'title' | 'message' | 'request' | 'messages' | 'earlier' | 'fix' | 'decisions' | 'accepted' |
  'expectations' | 'exclusions' | 'recordings' | 'attempts' | 'readings' | 'cases' | 'validations' | 'replacements' |
  'gaps' | 'listFinished' | 'lastLook' | 'coverage'>
export type Restored = Awaited<ReturnType<typeof restore>>
export type Replay = (input: {
  expectation: SavedExpectation
  recording: Recording
  previous: ReadonlyMap<string, NonNullable<Case['previous']>>
  failing: ReadonlyMap<string, Snapshot>
  signal: AbortSignal
}) => Promise<Case[]>

// Play a repeated case once, but verify any new sources against this run and keep them with the original.
function suppliedCases({ earlier, asked }: Store) {
  const repeated = new Map<string, string>()
  const fresh: Recording[] = []
  for (const { expectation, recording } of asked.cases) {
    const same = earlier?.recordings.find(r => sameCase(r, { ...recording, expectation: r.expectation }) &&
      earlier.expectations.some(e => e.id === r.expectation && e.writtenBy === 'hand' && e.says === expectation.says))
    if (same) repeated.set(expectation.id, same.expectation)
    else fresh.push(recording)
  }
  return { repeated, fresh }
}

// Supplied names are local to the input. Even an identical name must not inherit
// a saved check's validation or a decision about it.
function additional(supplied: Recording[], ids: Map<string, string>, earlier?: Run) {
  const used = new Set(earlier?.recordings.flatMap(r => r.checks.map(c => c.id)))
  let number = 0
  return supplied.map(recording => ({
    ...recording, expectation: ids.get(recording.expectation)!,
    checks: recording.checks.map(check => {
      let id = check.id
      while (used.has(id)) id = 'c' + ++number
      used.add(id)
      return { ...check, id }
    }),
  }))
}

// startRun has checked the original build, resolved the decisions and copied
// each failing snapshot. Only the repair diff uses the immediately preceding tree.
export async function restore(run: Store, signal: AbortSignal) {
  const { earlier, asked, id, folder, builds, previous, accepted, failing } = run
  const words = messages(earlier, id, asked.message)
  const request = earlier ? earlier.request : asked.request
  const registry = await sources({
    before: join(folder, builds.before.folder), after: join(folder, builds.after.folder),
    previous, request, messages: words, signal,
  })
  const prior = earlier && origins(earlier, words[0]!.run)
  const { repeated, fresh } = suppliedCases(run)
  const entries = asked.cases.map(c => c.expectation)
  let additions
  try {
    const observations = earlier && citedPages(earlier, entries)
    additions = await acceptPromises(registry, { entries, writtenBy: 'hand', repeated, observations }, prior)
  } catch (cause) {
    signal.throwIfAborted()
    throw new CannotBegin('Cannot verify the supplied expectations.\n' + (cause as Error).message, { cause })
  }
  const { expectations, exclusions, ids } = additions
  const message = earlier?.message ?? asked.message
  const title = message.trim().split(/\r?\n/)[0] || 'A change without a message'
  const recordings = [...earlier?.recordings ?? [], ...additional(fresh, ids, earlier)]
  const history = previousChecks(earlier)
  const ignored = new Set(accepted.map(a => a.check))
  // Reserve each result before startup so even a run that cannot begin replay
  // carries the right failing build into the next repair.
  const cases: Case[] = []
  const pending = recordings.flatMap(recording => {
    // A case stays whole as long as one of its checks still counts. They share its pages and its control.
    if (recording.checks.every(c => c.given || ignored.has(c.id))) return []
    const previous = previousFor(recording, history, recordings)
    for (const { id, given } of recording.checks) {
      if (given) continue
      const prior = previous.get(id)
      cases.push({
        expectation: recording.expectation, check: id, previous: prior, failing: prior?.failing ? failing.get(prior.failing) : undefined,
        answer: 'could not check', restsOn: [], details: 'The replay has not run.', reason: 'not settled',
      })
    }
    return [{ recording, previous }]
  })
  const missed = prior?.missed ?? []
  const saved: Saved = {
    title: earlier ? title + ', with its fix' : title, message, request, messages: words,
    ...(earlier && { earlier: 'runs/' + earlier.id, fix: asked.message }),
    decisions: [...earlier?.decisions ?? [], ...asked.decisions], accepted, expectations, exclusions, recordings,
    attempts: [], readings: [], replacements: earlier?.replacements, listFinished: false, lastLook: false,
    ...(missed.length && { coverage: { gaps: missed, diffRead: false, irrelevant: false } }),
    // A case gets its own fresh gap if it still fails to run. Keep other unmet
    // obligations, but never carry a timeout or a missing reader into a new run.
    gaps: earlier?.gaps.filter(g => g.expectation && g.reason !== 'stopped' && g.reason !== 'out of time' &&
      !earlier.cases.some(c => c.expectation === g.expectation && c.answer === 'could not check' && c.details === g.details)) ?? [],
    cases,
  }
  return {
    registry, saved, pending, earlier, failing, crashes: history.crashes,
    previousFor: (recording: Recording) => previousFor(recording, history, saved.recordings),
  }
}

function brief(earlier: Run, saved: Saved, diff: string): Brief {
  const related = new Set<string>()
  const working = new Set<string>()
  const untried = new Set(earlier.gaps.flatMap(g => g.untried))
  for (const gap of earlier.coverage?.gaps ?? []) untried.add(gap.words)
  const accepted = new Set(saved.accepted?.map(a => a.check))
  for (const e of earlier.expectations) {
    const cases = earlier.cases.filter(c => c.expectation === e.id)
    const subject = [e.as, e.surface, e.setup, e.action, e.says].filter(Boolean).join(' · ')
    if (!cases.length && !saved.accepted?.some(a => a.expectation === e.id) &&
      !earlier.exclusions?.some(x => x.expectation === e.id)) untried.add(subject)
    for (const item of cases) {
      if (item.check && accepted.has(item.check)) continue
      if (item.answer === 'works') working.add(subject)
      if (item.answer === 'could not check') untried.add(subject)
      if (item.answer === 'broken' || item.failing) {
        const recording = earlier.recordings.find(r => r.expectation === e.id && r.checks.some(c => c.id === item.check))
        const people = new Set(recording?.steps.flatMap(s => 'as' in s ? [s.as] : []))
        const roles = people.size ? ' (' + [...people].join(', ') + ')' : ''
        related.add(`${item.title ?? recording?.ifBroken ?? e.says}${roles}. Vary the starting state, person and route for ${subject}`)
      }
    }
  }
  for (const item of saved.cases) {
    if (item.answer === 'could not check' && !accepted.has(item.check!)) {
      untried.add(saved.expectations.find(e => e.id === item.expectation)!.says)
    }
  }
  return { related: [...related], working: [...working], untried: [...untried], diff }
}

// Replay never calls a reader. Leave every request for a second look with the
// result until all prior and supplied recordings have had their turn.
export async function replaySaved(restored: Restored, replay: Replay, changed?: () => Promise<unknown>) {
  const { registry, saved, pending, earlier, failing } = restored
  const { signal } = registry
  const positions = new Map(saved.cases.map((item, i) => [item.check, i]))
  const replays = await Promise.allSettled(pending.map(async ({ recording, previous }) => {
    const expectation = saved.expectations.find(e => e.id === recording.expectation)!
    let results: Case[] = []
    let details = 'The replay returned no result for this check.'
    try {
      signal.throwIfAborted()
      results = await replay({ expectation, recording, previous, failing, signal })
    } catch (error) {
      details = signal.aborted ? 'The run ended before this check finished.' :
        Error.isError(error) && error.message.trim() || 'The replay failed.'
    }
    for (const item of results) {
      const crash = crashCheck(saved, item)
      const prior = (crash && restored.crashes.get(crash)) || (item.check && previous.get(item.check))
      if (prior) {
        item.previous = prior
        if (item.answer !== 'broken' && prior.failing) item.failing = failing.get(prior.failing)
      }
      if (item.check) saved.cases[positions.get(item.check)!] = item
      else saved.cases.push(item)
    }
    for (const { id, given } of recording.checks) {
      if (given || results.some(c => c.check === id)) continue
      const item = saved.cases[positions.get(id)!]!
      if (item.answer === 'could not check') {
        item.details = details
        item.reason = interruption(signal) ?? item.reason
      }
    }
    if (!signal.aborted) await changed?.()
  }))
  // The others may still be playing when one of them fails to save its result.
  for (const result of replays) if (result.status === 'rejected') throw result.reason
  if (earlier && !signal.aborted) {
    try {
      return brief(earlier, saved, await registry.diff({ since: 'previous' }))
    } catch (error) {
      if (!signal.aborted) throw error
    }
  }
}
