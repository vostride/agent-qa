import { isDeepStrictEqual } from 'node:util'
import { problem, trials, type Trial } from '@vostride/answers/attempts/trials'
import type { Control, Recipe } from '@vostride/protocol/base'
import { checksIn, needsTiming, readingKeys, sameTab, type Read, type Recording, type Step, when } from '@vostride/protocol/cases'
import type { Run, Trace } from '@vostride/protocol/facts'
import { groupKind, untimed } from '@vostride/protocol/timing'
import { sameAction } from '../tools/cases.ts'
import { looksAround } from '../tools/proof.ts'
import { lastActions, question } from '../tools/visits.ts'

export type InterruptedVisit = {
  trace: Trace, last: Step[], conditions?: Pick<Recording, 'data' | 'people' | 'values'>, originalRecords?: ReadonlySet<string>
}
type Evidence = Pick<Run, 'attempts' | 'readings' | 'recordings' | 'cases' | 'builds' | 'accepted'>

const uses = (item: Read | Step | Step[], name: string) => JSON.stringify(item).includes('{' + name + '}')

// A name alone changes nothing. Keep the row selection when it determines which record a later step acts on.
function unnamed(step: Step, later?: Step[]) {
  if (step.do === 'click' && step.makes && later && uses(later, step.makes.name)) return { ...step, result: undefined }
  const { result, makes, ...rest } = { result: undefined, makes: undefined, ...step }
  return rest
}

// The return address can come before or after the parameters that identify the person.
function signsIn(path: string, signIn: string) {
  const actual = new URL(path, 'http://localhost')
  const expected = new URL(signIn, 'http://localhost')
  return actual.pathname === expected.pathname && (!expected.hash || actual.hash === expected.hash) &&
    expected.searchParams.entries().every(([key, value]) => actual.searchParams.has(key, value))
}

// Leaving the action out shows what it does, and so does answering no. The same action on another record does not.
function comparison({ steps, control }: Recording, index: number, end: number): Control | undefined {
  if (!control) return steps.slice(index, end).some(s => 'deciding' in s && s.deciding) ? 'without the deciding step' : undefined
  if (!('number' in control) || control.number <= index || control.number > end) return
  const target = steps[control.number - 1]!
  if ('dialog' in target && sameAction({ ...target, dialog: 'dismiss' }, control.step)) return 'with another step'
}

// A check can read the row itself, the reply to a request for it or a page opened through it.
function readsRow(read: Read, name: string, later: Step[]) {
  if ('read' in read) return false
  if (uses(read, name)) return true
  if ('result' in read) return later.some(s => s.do === 'request' && s.result === read.result && uses(s, name))
  if (read.path) return false
  const page = later.findLast(s => 'as' in s && sameTab(s, read) && s.do !== 'wait' && s.do !== 'request')
  return !!page && (page.do === 'open' || page.do === 'click') && uses(page, name)
}

// The old build has to get to the same actions, whatever happens there, or differ on the way: a page, a control or a new row
// is not there, an awaited value never comes, or the app asks something. Two matching buttons or an error show no difference.
function reached({ trace: { failures, steps } }: Trial, index: number, end: number) {
  if (steps.slice(index, end).some(s => s.result.outcome !== 'not sent')) return true
  const last = steps.at(-1)?.result
  if (!last || failures?.length) return false
  if (last.outcome === 'not sent') return !!last.absentUnder || (last.after?.status ?? 0) >= 400
  return last.outcome === 'unknown' && !!last.mismatch
}

// Whether a case has done what stopped the visit, in the same way, and has checked what comes of it.
export function checkedVisit({ trace, last, conditions, originalRecords }: InterruptedVisit, saved: Evidence, people: Recipe['people']) {
  const stopped = lastActions(trace)
  if (!stopped.some(s => s.result.outcome === 'unknown')) return false
  // Even a click that was not sent can have changed the page.
  if (trace.steps.some(s => s.result.outcome === 'not sent' && s.result.changed)) return false
  const dialogs = stopped.map(question)
  const played = trace.steps.slice(0, -stopped.length).flatMap(s => s.result.outcome === 'done' && s.step ? [s.step] : [])

  const actions = (steps: Step[]) => {
    const signedIn = new Map<string, string>()
    return steps.flatMap((s, i) => {
      const later = steps.slice(i + 1)
      // Whoever opens the sign-in of somebody else goes on as that person. A request shares the cookies of the browser.
      const source = s.do === 'wait' ? s.reading : s
      const path = source && 'path' in source && source.path
      const next = path && Object.keys(people).find(as => as !== (signedIn.get(source.as) ?? source.as) && signsIn(path, people[as]!))
      if (next) signedIn.set(source.as, next)
      // Back can return to a page that was only looked at.
      const returns = path && s.do !== 'request' && later.some(x => x.do === 'back' && sameTab(x, source))
      // Two people can also open their pages one after the other if only a later action needs its timing.
      const together = needsTiming(steps, i + 1)
      return next || returns || together || !looksAround(s, later) ? [unnamed(together ? s : untimed(s), later)] : []
    })
  }
  // Depending on who is first, the app can ask the other person. What was not sent can have been a slip.
  const settling = (steps: Step[]) => steps.map((s, i) => {
    const original = last[i]!
    const sent = stopped[i] && stopped[i].result.outcome !== 'not sent'
    const corrected = !sent && s.do === original.do && 'as' in s && 'as' in original && sameTab(s, original) && when(s) === when(original)
    const step = corrected ? original : s
    return dialogs.some(Boolean) && step.do !== 'request' ? { dialog: 'accept' as const, ...step } : step
  })
  const same = (a: Step[], b: Step[]) => a.length === b.length && a.every((s, i) => sameAction(s, b[i]!))
  const asked = settling(last)
  const wanted = actions([...played, ...asked])

  function covers(recording: Recording, index: number) {
    const { steps, readings } = recording
    const end = index + last.length
    const group = settling(steps.slice(index, end))
    if (when(steps[end]) || !same(group.map(s => unnamed(s)), asked.map(s => unnamed(s))) ||
      !same(actions([...steps.slice(0, index), ...group]), wanted)) return false
    // Before an update even the new build's attempt is still running the old build.
    if (steps.slice(index).some(s => s.do === 'update')) return false

    const { before, fresh, controls } = trials(recording, saved)
    if (!before.some(t => reached(t, index, end))) return false
    const kind = comparison(recording, index, end)
    // A control can omit one reply, but the attempt that clears the visit needs the whole effect.
    const available = new Set(checksIn(recording, kind).map(c => c.id))
    const effects = recording.checks.filter(c => !c.given && available.has(c.id))
    const settled = effects.filter(check => {
      const keys = readingKeys(check)
      // That the app asked, or loaded a page, does not tell what the answer did.
      if (keys.some(key => {
        const selector = readings[key]!
        return 'result' in selector && selector.field !== 'status' && selector.field !== 'body'
      })) return false
      if (saved.cases.find(c => c.check === check.id)?.answer !== 'works') return false
      // The build that stopped the visit has to show the same questions and what followed.
      return (trace.build === 'before' ? before : fresh).some(t => !t.crash && !t.absent && !problem(t, check) &&
        keys.every(key => (t.readings.get(check.id)?.get(key)?.step ?? 0) > index) &&
        dialogs.every((dialog, i) => !dialog || t.trace.steps[index + i]?.result.dialog?.text === dialog.text))
    })
    const later = steps.slice(end)
    const named = steps.slice(index, end).map(s => s.do === 'click' ? s.makes : undefined)
    const rows = stopped.flatMap(({ step, result }, i) => result.outcome === 'unknown' && step?.do === 'click' && step.makes
      ? { makes: step.makes, made: named[i], dialog: dialogs[i] } : [])
    const control = controls.find(t => t.trace.control === kind && !t.crash && !t.problem)
    // A repair keeps only the kind of an earlier control. Any of the effects can be the one that failed there.
    const kept = !!kind && settled.length === effects.length &&
      settled.some(c => saved.cases.find(x => x.check === c.id)?.previous?.control === kind)
    const proofs = settled.filter(c => readingKeys(c).every(key => {
      const read = readings[key]!
      // Without the click there is no such row to go on with or to read.
      if (named.some(made => made && readsRow(read, made.name, later))) return true
      const record = 'in' in read && read.in && 'record' in read.in && read.in.record
      if (rows.length && record) {
        // A filtered list can hide an existing row, and a repair may have no control to read it again.
        const prior = control?.readings.get(c.id)?.get(key)
        if (originalRecords?.has(record) || prior?.state === 'read') return false
        // The control found the row but not the link inside it.
        if ('role' in read && prior?.state === 'not there' && prior.anchor === prior.record) return false
      }
      // A double click has no deciding click that could be left out.
      return control ? control.results.get(c.id)?.result === 'fail' : kept || !kind && groupKind(last) === 'double click'
    })).flatMap(c => readingKeys(c).map(key => readings[key]!))
    return proofs.length > 0 && rows.every(({ makes, made, dialog }) => {
      // A question comes before any row. Otherwise the case has to name the one that the visit could not find, unless
      // two came at once. Then it can list them instead.
      const lists = last.length > 1 && !made && !dialog
      if (!dialog && !lists && made?.key !== makes.key) return false
      // The case can describe that row in another way, but it has to look at every column that the visit asked for.
      const waits = later.flatMap(s => s.do === 'wait' && made && uses(s, made.name) ? s.reading ?? s : [])
      const columns = new Set([...proofs, ...waits].flatMap(item => 'column' in item ? item.column ?? [] : []))
      return [...Object.keys(makes.where), ...lists ? [makes.key] : []].every(name => columns.has(name) || !!made && Object.hasOwn(made.where, name))
    })
  }

  return saved.recordings.some(recording => recording.data === conditions?.data &&
    isDeepStrictEqual(recording.people, conditions?.people) && isDeepStrictEqual(recording.values, conditions?.values) &&
    recording.steps.some((_, index) => covers(recording, index)))
}
