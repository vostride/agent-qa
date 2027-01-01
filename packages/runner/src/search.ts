import { uncompared } from '@vostride/answers/accessibility'
import type { decide } from '@vostride/answers/verdict'
import { openCrashId, reproduceCrash } from '@vostride/protocol/crashes'
import { acceptedValues, type Case, type Coverage, type Gap, type Replacement, type SavedExpectation } from '@vostride/protocol/facts'
import type { Brief, Job, Remaining, SessionResult, ToolCall, ToolResult } from '@vostride/protocol/session'
import type { Recording, Source } from '@vostride/protocol/cases'
import { openAttempt } from './attempt.ts'
import { secondsLeft, type Clock } from './clock.ts'
import { limit } from './limit.ts'
import { brief, type Restored } from './repairs.ts'
import type { replay } from './replay.ts'
import { caseAssessor, doubtful } from './search/cases.ts'
import { sessionJobs, type Doubt, type Visit } from './search/jobs.ts'
import { checkedVisit, type InterruptedVisit } from './search/visits.ts'
import { startSession } from './session.ts'
import { cited, words } from './sources.ts'
import { handleTool } from './tools.ts'
import { unsure, type VisitOptions } from './tools/visits.ts'
import type { Worker } from './worker.ts'

type Options = {
  restored: Restored
  setup: Parameters<typeof replay>[0] & { worker: Worker }
  clock: Clock
  announce: (pending?: Case[]) => Promise<ReturnType<typeof decide>>
}
type Ended = Extract<SessionResult, { reason: string }>

// In seconds. Without the end of the search nothing can work, so it leaves no more than a short last look needs.
const limits = { search: 480, secondLook: 180, comparison: 60, lastLook: 60, least: 20 }

// Everything that was saved or handed in has been replayed by now. Each session runs in a process of its own
// and learns only what its job says. The runner keeps what they find, whatever becomes of them.
export async function search({ restored, setup, clock, announce }: Options) {
  const { registry, saved, earlier } = restored
  const { run, worker } = setup
  const { signal } = clock
  const jobs = sessionJobs({ run, registry, saved })
  const reading = limit(3)
  const visits: Visit[] = []
  const interrupted = new Map<Gap, InterruptedVisit>()
  const retried = new Set<string>()
  const excluded = new Set<string>()
  const inherited = new Set(saved.gaps)
  let searched = 0
  let noModel: Ended | undefined
  let problem: string | undefined // What kept the last part from finishing.

  const allowance = (most: number) => Math.floor(Math.min(most, secondsLeft(clock)))

  async function session(job: Job, stop: AbortSignal, answer?: (call: ToolCall & { signal: AbortSignal }) => Promise<ToolResult>) {
    let accident: unknown
    async function reply(call: ToolCall & { signal: AbortSignal }) {
      try {
        return await answer!(call)
      } catch (error) {
        // This is our own fault, and asking Claude once more would only hide it.
        if (!call.signal.aborted && worker.available) accident = error
        throw error
      }
    }
    let result: SessionResult
    try {
      result = await startSession({ job, signal: stop, handleTool: answer && reply })
    } catch (error) {
      stop.throwIfAborted()
      const late = (error as Error).name === 'TimeoutError'
      result = { accepted: [], reason: late ? 'too long' : 'unusable', detail: late ? 'The session ran out of time.' : 'The session ended unexpectedly.' }
    }
    if (accident) throw accident
    if ('reason' in result && ['limit', 'not reachable', 'refused'].includes(result.reason)) noModel ??= result
    return result
  }

  function tools(job: Job, stop: AbortSignal) {
    return handleTool({ ...setup, registry, saved, job, signal: stop, assessCase, assessVisit })
  }

  async function challenge(doubt: Doubt, stop: AbortSignal) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const seconds = allowance(limits.secondLook)
      if (noModel || !worker.available || seconds < limits.least) return
      const job = await jobs.challenge(doubt, seconds)
      await using reader = tools(job, stop)
      const result = await session(job, stop, reader)
      // A visit that this reader leaves open is no hole in the search.
      await reader.close()
      if (reader.submitted.validation || !('reason' in result) || result.reason !== 'unusable') return
    }
  }

  async function secondLooks(doubts: Doubt[], stop: AbortSignal) {
    const readers = await Promise.allSettled(doubts.map(doubt => reading(() => challenge(doubt, stop))))
    // Every process and every container has to be gone before anybody goes on.
    for (const reader of readers) if (reader.status === 'rejected') throw reader.reason
  }

  async function compareRecordings(
    expectation: SavedExpectation, original: Recording, replacement: Recording, stop: AbortSignal,
  ): Promise<Replacement | undefined> {
    const seconds = allowance(limits.comparison)
    if (noModel || seconds < limits.least) return
    const result = await session(await jobs.replacement(expectation, original, replacement, seconds), stop)
    return 'answer' in result ? result.answer : undefined
  }

  // What has failed and still waits for a second reader.
  function doubts(): Doubt[] {
    const settled = new Set([...saved.validations ?? [], ...acceptedValues(saved)].map(v => v.check))
    return saved.cases.flatMap(item => {
      const expectation = saved.expectations.find(e => e.id === item.expectation)!
      if (!doubtful(item, expectation) || settled.has(item.check!)) return []
      return [{ item, expectation, recording: saved.recordings.find(r => r.checks.some(c => c.id === item.check))! }]
    })
  }

  const assessCase = caseAssessor({ restored, setup, announce, secondLooks, compareRecordings })

  const assessVisit: VisitOptions['assessVisit'] = async ({ trace, conditions, originalRecords, gap, inspections, signal }) => {
    visits.push({ ...trace, values: conditions?.values })
    if (gap && unsure(trace)) interrupted.set(gap, { trace, conditions, originalRecords })
    if (!uncompared(saved).has(trace.id)) return
    // A violation is new only if the same way leads past it on the old build.
    await using old = await openAttempt({ ...setup, build: 'before', purpose: 'look', setup: conditions, signal })
    saved.attempts.push(old.trace)
    for (const { number, step } of trace.steps) {
      const played = await old.step(step!)
      if (played?.result.outcome !== 'done') return
      for (const item of inspections.filter(i => i.after === number)) {
        if ('look' in item) await old.look(item.look)
        else {
          const reading = await old.read(item.read)
          if (!reading) return
          saved.readings.push(reading)
          if (reading.state !== 'read') return
        }
      }
    }
  }

  const stated = () => saved.gaps.filter(g => !inherited.has(g))

  // An accepted expect can reuse this run's replay without adding a case. Whether it shows what nobody
  // could measure before, such as a speed, is for the final reader to say.
  function settle(call: ToolCall) {
    if (call.name !== 'expect' && call.name !== 'cannot') return
    const id = call.name === 'expect' ? call.input.recording.expectation : call.input.expectation
    saved.gaps = saved.gaps.filter(g => !inherited.has(g) || g.expectation !== id)
  }

  // What nobody has settled yet, in the words that it was saved with.
  function left({ cases, gaps }: ReturnType<typeof decide>): Remaining | undefined {
    const unable = new Set(stated().map(g => g.expectation))
    const open = new Set(gaps.map(g => g.expectation)).difference(unable)
    const promises: Remaining['promises'] = []
    for (const { id, says, as, surface, setup, action, loss } of saved.expectations) {
      if (!open.has(id) || !as || !surface || setup === undefined || !action) continue
      const checks = cases.flatMap(c => {
        if (c.expectation !== id || c.answer !== 'could not check') return []
        const crash = openCrashId(c)
        if (crash) {
          const recording = saved.recordings.find(r => r.checks.some(rule => rule.id === (c.check ?? c.previous?.check)))
          return [{ id: crash, because: reproduceCrash(c.previous, recording) }]
        }
        return c.check ? [{ id: c.check, because: c.details }] : []
      })
      promises.push({ version: 1, id, says, as, surface, setup, action, loss, sources: [], checks })
    }
    const missed = saved.coverage?.gaps.map(({ run, ...source }): Source => source) ?? []
    if (promises.length || missed.length) return { promises, missed, because: saved.coverage?.because }
  }

  async function discover(part: { brief?: Brief, remaining?: Remaining }) {
    const seconds = Math.floor(Math.min(limits.search - searched, secondsLeft(clock) - limits.lastLook))
    if (noModel || seconds < limits.least || !worker.available) {
      problem = worker.available ? 'There was no time left for the search.' : 'The browser closed too early.'
      return { listed: false, finished: false }
    }
    const job = await jobs.discover({ ...part, seconds })
    const begun = clock.elapsedMs()
    const checked = saved.cases.length
    const omitted = saved.exclusions?.length ?? 0
    await using author = tools(job, signal)
    const result = await session(job, signal, async call => {
      const answer = await author(call)
      if ('text' in answer) settle(call)
      await announce()
      return answer
    })
    searched += (clock.elapsedMs() - begun) / 1000
    const finished = !('reason' in result)
    if (finished) await author.close()
    problem = finished ? undefined : result.detail
    if (part.remaining?.missed.length) {
      for (const item of saved.cases.slice(checked)) retried.add(item.expectation)
      for (const item of saved.exclusions?.slice(omitted) ?? []) if (item.expectation) excluded.add(item.expectation)
    }
    return { listed: !!author.submitted.promises, finished }
  }

  function keepReview(coverage: Coverage) {
    // A fresh reader may miss an earlier omission. Keep it until somebody checks
    // that promise or names the reason why it could not be tried.
    const unable = excluded.union(new Set(saved.gaps.flatMap(g => g.expectation ?? [])))
    const prior = saved.coverage?.gaps.filter(gap => !cited(gap, saved.expectations, retried.union(unable))) ?? []
    const missing = new Map([...prior, ...coverage.gaps].map(s => [words(s.words), s]))
    const gaps = missing.values().filter(gap => !cited(gap, saved.expectations, unable)).toArray()
    saved.coverage = { ...coverage, gaps }
  }

  async function lastLook() {
    saved.lastLook = false
    for (let attempt = 0; attempt < 2; attempt++) {
      const seconds = allowance(600)
      if (noModel || seconds < limits.least) {
        problem ??= 'There was no time left for the final review.'
        return
      }
      const job = await jobs.coverage(visits, seconds)
      await using reader = tools(job, signal)
      let result
      try {
        result = await session(job, signal, reader)
      } finally {
        // Even an interrupted reader can have named a promise that nobody tried.
        if (reader.submitted.coverage) keepReview(reader.submitted.coverage)
      }
      if (!('reason' in result)) {
        saved.lastLook = true
        problem = undefined
        return
      }
      problem = result.detail
      if (result.reason !== 'unusable') return
    }
  }

  async function everything() {
    await secondLooks(doubts(), signal)
    const replayed = await announce()

    const whole = earlier ? { brief: await brief(restored, replayed), remaining: left(replayed) } : {}
    let { finished, listed } = await discover(whole)
    if (!finished && !noModel) {
      const remaining = listed ? left(await announce()) : undefined
      if (!listed || remaining) ({ finished } = await discover(remaining ? { remaining } : whole))
    }
    saved.listFinished = finished
    await secondLooks(doubts(), signal)
    if (!finished || (await announce()).answer === 'broken') return

    await lastLook()
    let tried = ''
    for (let remaining = left(await announce()); remaining; remaining = left(await announce())) {
      // Another search helps only while a new reader notices something else.
      const open = JSON.stringify([remaining.promises.map(p => p.id), remaining.missed.map(s => words(s.words))])
      if (open === tried) return
      tried = open
      saved.listFinished = (await discover({ remaining })).finished
      if (!saved.listFinished || (await announce()).answer === 'broken') return
      await lastLook()
    }
  }

  try {
    await everything()
  } catch {
    // An error may quote the contents of a file or a private path.
    if (!signal.aborted) problem = 'vostride could not finish checking the change.'
  }
  // A later session can finish checking the action. Two unrelated visits can have identical gap text.
  saved.gaps = saved.gaps.filter(gap => {
    const visit = interrupted.get(gap)
    return !visit || !checkedVisit(visit, { ...saved, builds: run.builds }, run.asked.recipe.people)
  })
  problem = noModel?.detail ?? problem
  if (!problem) return
  const untried: string[] = []
  if (!saved.listFinished) untried.push('the search for other promises')
  if (!saved.lastLook) untried.push('the independent final review')
  saved.gaps.push({
    reason: noModel ? 'no model' : saved.listFinished ? 'no last look' : 'list not finished', details: problem, untried,
    remedy: noModel ? 'Run the verification again once Claude can answer.' : 'Run the verification again.',
  })
}
