import { join } from 'node:path'
import type { Recording } from '@vostride/protocol/cases'
import type { Case, Run, SavedExpectation, Snapshot } from '@vostride/protocol/facts'
import type { Brief } from '@vostride/protocol/session'
import { CannotBegin } from './cannot-begin.ts'
import { interruption } from './clock.ts'
import { citedPages, messages, origins, previousChecks, previousFor } from './repairs/history.ts'
import { acceptPromises, sources } from './sources.ts'
import type { startRun } from './store.ts'

type Store = Awaited<ReturnType<typeof startRun>>
type Saved = Pick<Run, 'title' | 'message' | 'request' | 'messages' | 'earlier' | 'fix' | 'decisions' | 'accepted' |
  'expectations' | 'exclusions' | 'recordings' | 'cases' | 'gaps' | 'listFinished' | 'lastLook' | 'coverage' | 'replacements'>
type Restored = Awaited<ReturnType<typeof restore>>
export type Replay = (input: {
  expectation: SavedExpectation
  recording: Recording
  previous: ReadonlyMap<string, NonNullable<Case['previous']>>
  failing: ReadonlyMap<string, Snapshot>
  signal: AbortSignal
}) => Promise<Case[]>

// Supplied names are local to the input. Even an identical name must not inherit
// a saved check's validation or a decision about it.
function additional(run: Store, ids: Map<string, string>) {
  const used = new Set(run.earlier?.recordings.flatMap(r => r.checks.map(c => c.id)))
  let number = 0
  return run.asked.cases.map(({ recording }) => ({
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
  const entries = asked.cases.map(c => c.expectation)
  let additions
  try {
    const observations = earlier && citedPages(earlier, entries)
    additions = await acceptPromises(registry, { entries, writtenBy: 'hand', observations }, prior)
  } catch (cause) {
    signal.throwIfAborted()
    throw new CannotBegin('Cannot verify the supplied expectations.\n' + (cause as Error).message, { cause })
  }
  const { expectations, exclusions, ids } = additions
  const message = earlier?.message ?? asked.message
  const title = message.trim().split(/\r?\n/)[0] || 'A change without a message'
  const recordings = [...earlier?.recordings ?? [], ...additional(run, ids)]
  const history = previousChecks(earlier)
  const ignored = new Set(accepted.map(a => a.check))
  // Reserve each result before startup so even a run that cannot begin replay
  // carries the right failing build into the next repair.
  const cases: Case[] = []
  const pending = recordings.flatMap(recording => {
    const checks = recording.checks.filter(c => !ignored.has(c.id))
    if (checks.every(c => c.given)) return []
    const active = { ...recording, checks }
    const previous = previousFor(active, history)
    for (const { id, given } of checks) {
      if (given) continue
      const prior = previous.get(id)
      cases.push({
        expectation: recording.expectation, check: id, previous: prior, failing: prior?.failing ? failing.get(prior.failing) : undefined,
        answer: 'could not check', restsOn: [], details: 'The replay has not run.', reason: 'not settled',
      })
    }
    return [{ recording: active, previous }]
  })
  const missed = prior?.missed ?? []
  const saved: Saved = {
    title: earlier ? title + ', with its fix' : title, message, request, messages: words,
    ...(earlier && { earlier: 'runs/' + earlier.id, fix: asked.message }),
    decisions: [...earlier?.decisions ?? [], ...asked.decisions], accepted, expectations, exclusions, recordings,
    replacements: earlier?.replacements, listFinished: false, lastLook: false,
    ...(missed.length && { coverage: { gaps: missed, diffRead: false, irrelevant: false } }),
    // A case gets its own fresh gap if it still fails to run. Keep other unmet
    // obligations, but never carry a timeout or a missing reader into a new run.
    gaps: earlier?.gaps.filter(g => g.expectation && g.reason !== 'stopped' && g.reason !== 'out of time' &&
      !earlier.cases.some(c => c.expectation === g.expectation && c.answer === 'could not check' && c.details === g.details)) ?? [],
    cases,
  }
  return { registry, saved, pending, earlier, failing, previousFor: (r: Recording) => previousFor(r, history) }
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
    if (item.answer === 'could not check') untried.add(saved.expectations.find(e => e.id === item.expectation)!.says)
  }
  for (const d of saved.decisions) related.add(`Accepted only for “${d.title}”: ${d.words}`)
  return { related: [...related], working: [...working], untried: [...untried], diff }
}

// Replay never calls a reader. Leave every request for a second look with the
// result until all prior and supplied recordings have had their turn.
export async function replaySaved(restored: Restored, replay: Replay, changed?: () => Promise<void>) {
  const { registry, saved, pending, earlier, failing } = restored
  const { signal } = registry
  const positions = new Map(saved.cases.map((item, i) => [item.check, i]))
  for (const { recording, previous } of pending) {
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
      const prior = item.check && previous.get(item.check)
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
  }
  if (earlier && !signal.aborted) {
    try {
      return brief(earlier, saved, await registry.diff({ since: 'previous' }))
    } catch (error) {
      if (!signal.aborted) throw error
    }
  }
}
