import { readingKeys, type Source } from '@vostride/protocol/cases'
import { byHand, type Case, type Gap, type Run, type SavedExpectation } from '@vostride/protocol/facts'
import { openFailure, reproduceFailure, unchanged } from '@vostride/protocol/occasional'
import type { Remaining } from '@vostride/protocol/session'
import { publicRecording } from '../inputs.ts'
import { steps } from '../report/steps.ts'
import { surface } from '../tools/evidence.ts'

type Options = {
  saved: Pick<Run, 'attempts' | 'builds' | 'coverage' | 'expectations' | 'recordings'>
  environment: Record<string, string>
  stated: Gap[] // What somebody in this run could not try
}

// What nobody has settled yet, in the words that it was saved with.
export function remainingWork({ cases, gaps }: Pick<Run, 'cases' | 'gaps'>, { saved, environment, stated }: Options): Remaining | undefined {
  const checkOf = (item: Case) => item.check ?? item.previous?.check
  const recordingOf = (item: Case) => saved.recordings.find(r => r.checks.some(c => c.id === checkOf(item)))

  // Somebody's own case stays with them as long as it cannot be played or could never show a failure. Others go on
  // only with a failure that it showed now and then, and with what a session has added since.
  function shared(e: SavedExpectation, open: Case[]) {
    const own = (c: Case) => byHand(e, recordingOf(c))
    return open.some(c => openFailure(c) || !own(c)) && !open.some(c => own(c) && c.check && !c.tried)
  }

  // Such a promise has only its words. Whoever goes on with it has to know what its case does.
  function described(e: SavedExpectation, open: Case[]) {
    if (e.action) return e
    const failed = open.find(openFailure)
    const recording = failed && recordingOf(failed)
    const trace = recording && saved.attempts.findLast(t => t.eligible && (t.purpose === 'first' || t.purpose === 'again') &&
      recording.checks.some(c => c.id === t.check))
    if (!trace) return
    const read = recording.readings[recording.checks.find(c => c.id === checkOf(failed))!.reading]!
    const keys = new Set(recording.checks.filter(c => !c.given).flatMap(readingKeys))
    const shown = publicRecording(recording, saved.attempts, environment)
    return Object.assign(e, { as: read.as, surface: surface(read), setup: '', action: steps(shown, trace, [...keys]).join(' ') })
  }

  const open = new Set(gaps.map(g => g.expectation)).difference(new Set(stated.map(g => g.expectation)))
  const unsettled = Map.groupBy(cases.filter(c => c.answer === 'could not check'), c => c.expectation)
  const promises: Remaining['promises'] = []
  for (const e of saved.expectations) {
    const all = unsettled.get(e.id) ?? []
    // Nobody can settle a failure on the build that showed it. If it shows something new, the check itself can be wrong.
    const waiting = all.filter(c => c.failed || !unchanged(saved, c.previous))
    if (all.length && !waiting.length) continue
    const entry = open.has(e.id) && (e.writtenBy !== 'hand' || shared(e, waiting)) && described(e, waiting)
    if (!entry) continue
    const { id, says, as, surface: place, setup, action, loss } = entry
    const checks = waiting.flatMap(c => {
      const failure = openFailure(c)
      if (failure) return [{ id: failure, because: reproduceFailure(c.previous, recordingOf(c)) }]
      return c.check ? [{ id: c.check, because: c.details }] : []
    })
    promises.push({ version: 1, id, says, as: as!, surface: place!, setup: setup!, action: action!, loss, sources: [], checks })
  }
  const missed = saved.coverage?.gaps.map(({ run, ...source }): Source => source) ?? []
  if (promises.length || missed.length) return { promises, missed, because: saved.coverage?.because }
}
