import { join } from 'node:path'
import type { decide } from '@vostride/answers/verdict'
import type { Recording } from '@vostride/protocol/cases'
import { acceptedCrashes, crashAccepted, crashCheck, crashed, matchesCrash, titleOf } from '@vostride/protocol/crashes'
import { acceptedValues, failingBuild, savedBuild, type Case, type Run, type SavedExpectation, type Snapshot } from '@vostride/protocol/facts'
import { occasional, reproduceFailure, stillOpen, unchanged, unchangedBuild } from '@vostride/protocol/occasional'
import type { Brief, Remaining } from '@vostride/protocol/session'
import { simultaneous } from '@vostride/protocol/timing'
import { CannotBegin } from './cannot-begin.ts'
import { interruption } from './clock.ts'
import { citedPages, controlsOf, finished, messages, origins, previousChecks, previousFor } from './repairs/history.ts'
import { acceptPromises, sources } from './sources.ts'
import type { startRun } from './store.ts'
import { sameCase } from './tools/cases.ts'

type Store = Awaited<ReturnType<typeof startRun>>
type Previous = NonNullable<Case['previous']>
type Saved = Pick<Run, 'title' | 'message' | 'request' | 'messages' | 'earlier' | 'fix' | 'decisions' | 'accepted' |
  'expectations' | 'exclusions' | 'recordings' | 'attempts' | 'readings' | 'cases' | 'validations' | 'replacements' |
  'gaps' | 'listFinished' | 'lastLook' | 'coverage'>
export type Restored = Awaited<ReturnType<typeof restore>>
export type Replay = (input: {
  expectation: SavedExpectation
  recording: Recording
  previous: ReadonlyMap<string, Previous>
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

// Replays on the same build count towards how often the crash happened.
function openCrash(recording: Recording, crash: Previous, tried?: number): Case {
  const same = tried ? unchangedBuild() : undefined
  return {
    expectation: recording.expectation, previous: crash, failing: savedBuild(crash), restsOn: [],
    answer: 'could not check', reason: 'not settled', details: stillOpen(crash, same?.details),
    remedy: same?.remedy ?? (occasional(crash) ? reproduceFailure(crash, recording) : 'Repeat the verification.'),
    ...(tried && { failed: 0, tried }),
  }
}

// startRun has checked the original build, resolved the decisions and copied
// each failing snapshot. Only the repair diff uses the immediately preceding tree.
export async function restore(run: Store, signal: AbortSignal) {
  const { earlier, asked, id, folder, builds, previous, accepted, failing } = run
  const words = messages(earlier, id, asked.message)
  const request = earlier ? earlier.request : asked.request
  const registry = await sources({
    before: join(folder, builds.before.folder), after: join(folder, builds.after.folder),
    previous, request, messages: words, skills: run.skills, signal,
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
  const history = previousChecks(earlier, accepted)
  const ignored = new Set(acceptedValues(run).map(a => a.check))
  // Even after all the values are accepted, a recording that crashed can fail in another way.
  for (const item of accepted) if (item.crash) ignored.delete(item.check)
  // Reserve each result before startup so even a run that cannot begin replay
  // carries the right failing build into the next repair.
  const cases: Case[] = []
  const pending = recordings.flatMap(recording => {
    const crashes = history.crashes.get(recording.checks.find(c => !c.given)!.id) ?? []
    // A case stays whole as long as one of its checks still counts. They share its pages and its control.
    // Whoever accepts a wrong value has not accepted the crash beside it.
    if (!crashes.length && recording.checks.every(c => c.given || ignored.has(c.id))) return []
    const previous = previousFor(recording, history, recordings)
    for (const { id, given } of recording.checks) {
      if (given) continue
      const prior = previous.get(id)
      cases.push({
        expectation: recording.expectation, check: id, previous: prior, failing: savedBuild(prior),
        answer: 'could not check', restsOn: [], reason: 'not settled',
        details: 'The replay has not run.', remedy: 'Repeat the verification.',
      })
    }
    cases.push(...crashes.map(crash => openCrash(recording, crash)))
    return [{ recording, previous, crashes }]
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
    registry, saved, pending, earlier, failing, builds,
    previousFor: (recording: Recording) => previousFor(recording, history, saved.recordings, saved.validations),
  }
}

// What the search for a fix has to know. The replay and its second looks are over by now, so the verdict
// says what holds on the new build, also where a better check has replaced a wrong one.
export async function brief(
  { registry, saved, earlier }: Restored, { cases, gaps, questions }: Pick<ReturnType<typeof decide>, 'cases' | 'gaps' | 'questions'>,
  remaining?: Remaining,
): Promise<Brief | undefined> {
  if (!earlier) return
  const related = new Set<string>()
  const working: string[] = []
  const untried: string[] = []
  const settled = new Set([...saved.accepted ?? [], ...saved.exclusions ?? []].map(item => item.expectation))
  const open = new Set(gaps.map(g => g.expectation))
  const offered = new Set(remaining?.promises.map(p => p.id))
  const failed = new Set([...questions, ...cases.filter(c => c.answer === 'broken')].map(item => item.expectation))
  for (const e of saved.expectations) {
    const subject = e.writtenBy === 'hand' ? e.says : [e.as, e.surface, e.setup, e.action, e.says].filter(Boolean).join(' · ')
    for (const item of earlier.cases) {
      if (item.expectation !== e.id || (item.answer !== 'broken' && !item.failing)) continue
      const check = item.check ?? crashCheck(earlier, item)
      if (check && crashAccepted({ ...earlier, accepted: saved.accepted }, item, check)) continue
      if (!crashed(earlier, item) && acceptedValues(saved).some(a => a.check === check && a.title === item.title)) continue
      const recording = earlier.recordings.find(r => r.expectation === e.id && r.checks.some(c => c.id === check))
      const people = new Set(recording?.steps.flatMap(s => 'as' in s ? [s.as] : []))
      const roles = people.size ? ' (' + [...people].join(', ') + ')' : ''
      related.add(`${item.title ?? recording?.ifBroken ?? e.says}${roles}. Vary the starting state, person and route for ${subject}`)
    }
    const answers = saved.cases.filter(c => c.expectation === e.id).map(c => c.answer)
    // The search gets what it can go on with in remaining, with its checks. Anything else from the input has only its words.
    if (open.has(e.id) ? !offered.has(e.id) : !answers.length && !settled.has(e.id)) untried.push(subject)
    else if (answers.includes('works') && !open.has(e.id) && !failed.has(e.id)) working.push(subject)
  }
  return { related: [...related], working, untried, diff: await registry.diff({ since: 'previous' }) }
}

// Replay never calls a reader. Leave every request for a second look with the
// result until all prior and supplied recordings have had their turn.
export async function replaySaved(restored: Restored, replay: Replay, changed?: () => Promise<unknown>) {
  const { registry, saved, pending, failing, builds } = restored
  const { signal } = registry
  // A separate crash has no check, so its history marks its place.
  const positions = new Map(saved.cases.map((item, i) => [item.check ?? item.previous, i]))
  const ignored = new Set(acceptedValues(saved).map(a => a.check))
  const settled: Case[] = []
  const replays = await Promise.allSettled(pending.map(async ({ recording, previous, crashes }) => {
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
    const check = recording.checks.find(c => !c.given)!.id
    const own = previous.get(check)
    const accepted = ignored.has(check)
    const openValue = !accepted && !!own?.failed && !own.crash && own.answer !== 'works'
    // A crash that had the place of its check gets a case of its own once the check fails in another way.
    // One that a correction has inherited is still open where it came from.
    const moved = own?.crash && !own.inherited && !accepted ? { ...own, check } : undefined
    const together = simultaneous(recording.steps)
    const came = new Set<string | undefined>()
    for (const item of results) {
      const title = crashed(saved, item) ? titleOf(saved, item.restsOn[0]!) : undefined
      if (title) came.add(title)
      const open = crashes.find(c => c.crashTitle === (title ?? item.previous?.crashTitle))
      // An inconclusive control must not replace the earlier error and its count with a passing reading.
      if (!together && open && !item.check && !title && item.answer === 'could not check') continue
      // Sharing the accepted value's check would dismiss even a single crash before it gets its own failing build.
      if (title && (open || accepted || (openValue && failingBuild({ ...saved, builds }, item)?.folder === builds.after.folder))) {
        delete item.check
      }
      const prior = item.check ? previous.get(item.check) : open ?? (moved?.crashTitle === title ? moved : undefined)
      item.previous = prior
      if (item.answer !== 'broken') item.failing = savedBuild(prior)
      const at = positions.get(item.check ?? open)
      if (at === undefined) saved.cases.push(item)
      else saved.cases[at] = item
    }
    const played = results.find(c => c.check === check)
    const tries = (crash: Previous) => crash.crashedIn ? finished(controlsOf(saved, recording, crash)) : played?.tried
    function passed(crash: Previous) {
      if (!crash.crashedIn) return results.some(c => together ? c.answer === 'works' : c.tried)
      // A case that passes says nothing about an error of its control until that control has been played to its end again.
      // An accepted error can still stop some of the five that errors in turn need.
      const known = acceptedCrashes(saved, check, crash.crashedIn)
      const counted = controlsOf(saved, recording, crash).filter(t => t.eligible !== false ||
        known.keys().some(title => [t.stop, ...t.failures ?? []].some(f => f && matchesCrash(t, f.id, title))))
      return !!tries(crash) && counted.length >= (crash.seen ? 5 : 1)
    }
    for (const crash of crashes) {
      const at = positions.get(crash)!
      if (came.has(crash.crashTitle)) continue
      if (unchanged(restored, crash)) saved.cases[at] = openCrash(recording, crash, tries(crash))
      else if (!came.size && !occasional(crash) && passed(crash)) settled.push(saved.cases[at]!)
    }
    // The next repair would only know how the check failed now.
    const same = moved && unchanged(restored, moved)
    if (moved && (same || occasional(moved) || moved.crashedIn && !passed(moved)) && !came.has(moved.crashTitle) && played?.failed) {
      saved.cases.push(openCrash(recording, moved, same ? tries(moved) : undefined))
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
  for (const item of settled) saved.cases.splice(saved.cases.indexOf(item), 1)
}

// A corrected check without a result has not shown the failure itself, so this run judges it without a history.
// The next repair still has to know which failure it was meant to look for, and on which build.
export function keepHistory({ saved, previousFor }: Restored, cases: Case[]) {
  for (const item of cases) {
    const recording = !item.previous && saved.recordings.find(r => r.checks.some(c => c.id === item.check))
    const prior = recording && previousFor(recording).get(item.check!)
    if (!prior) continue
    item.previous = prior
    if (prior.failing) item.failing = savedBuild(prior)
  }
}
