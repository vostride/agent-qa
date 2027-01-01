import { crashId, type Recording } from './cases.ts'
import type { Case, Failure, Run, Snapshot, Trace } from './facts.ts'
import { controlCount, releaseOrder } from './timing.ts'
import { withoutTime } from './worker.ts'

// The titles in decisions must match the ones derived from the failures in the report.
export const failedStart = 'The new build does not start'

// A new record can have a different ID in every attempt, such as a UUID, V1StGXR8_Z5jdHi6B-myT or 507f1f77bcf86cd799439011.
// The words around it stay, and so do names such as monthly-report-v2 and West_Wing_Report_2026.
const uuid = /[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/gi
const withoutIds = (path = '') => withoutTime(path.replaceAll(uuid, '…')
  .replaceAll(/[\w-]{20,}/g, part => /\d/.test(part) && /[a-z][A-Z]/.test(part) ? '…' : part)
  .replaceAll(/[a-z\d]{20,}/gi, part => /\d/.test(part) ? '…' : part))

export function crashTitle(failure: Failure) {
  switch (failure.kind) {
    case 'exit': return 'The app stopped' + (failure.exitCode === undefined ? '' : ' with exit code ' + failure.exitCode)
    case 'response': return `${withoutIds(failure.place)} answered with status ${failure.status}`
    case 'empty page': return `A script failed and left ${withoutIds(failure.place)} empty`
    case 'no response': return (withoutIds(failure.place) || 'The app') + ' stopped answering'
  }
}

// Evidence without a reading is a crash, unless it is a command that failed beside a running app.
const isCrash = (run: Pick<Run, 'attempts' | 'readings'>, id: string) =>
  !run.readings.some(r => r.id === id) && !run.attempts.some(t => t.commands?.some(c => c.id === id))

// The counted failures come first, even if an unreadable retry follows.
export function crashed(run: Pick<Run, 'attempts' | 'readings'>, item: Case) {
  return !!item.failed && isCrash(run, item.restsOn[0]!)
}

// A crash that came only once has no title in its case.
export function titleOf(run: Pick<Run, 'attempts'>, id: string) {
  const failure = run.attempts.values().flatMap(t => t.failures ?? []).find(f => f.id === id)
  return failure ? crashTitle(failure)! : failedStart
}

export function savedCrashTitle(run: Pick<Run, 'attempts'>, item: Case, build: Snapshot | undefined) {
  // An unconfirmed new reading may still point to a failure from an earlier run.
  if (!item.failed || build?.folder.startsWith('builds/failing/')) return item.previous?.crashTitle
  // Two people can get the error at different addresses. A repair repeats only the order of the first failure.
  const orders = new Map(run.attempts.flatMap(t => (t.failures ?? []).map(f => [f.id, releaseOrder(t)] as const)))
  const [first] = Map.groupBy(item.restsOn.slice(0, item.failed), id => orders.get(id)).values()
  const titles = new Set(first!.map(id => titleOf(run, id)))
  if (titles.size === 1) return titles.values().next().value
}

// A crash beside a wrong value has a case of its own, without a check. Its attempt or its
// history identifies the recording, even when several recordings test the same expectation.
export function crashCheck(run: Pick<Run, 'attempts' | 'recordings'>, item: Case) {
  const trace = run.attempts.find(a => a.failures?.some(f => item.restsOn.includes(f.id)) ||
    (a.stop && item.restsOn.includes(a.stop.id)))
  const check = trace?.check ?? item.check ?? item.previous?.check
  const recordings = run.recordings.filter(r => r.expectation === item.expectation &&
    (!check || r.checks.some(c => c.id === check)))
  if (recordings.length === 1) return recordings[0]!.checks.find(c => !c.given)?.id
}

// An accepted error at an address can come now and then in every case. If the app stops in another case,
// nobody can tell whether it is for the same reason, so that is accepted only where it was seen.
export function acceptedCrashes({ accepted }: Pick<Run, 'accepted'>, check: string | undefined) {
  const titles = new Map<string, 'always' | 'sometimes'>()
  for (const { crash, title, check: seen } of accepted ?? []) {
    if (!crash) continue
    if (seen === check && crash === 'always') titles.set(title, crash)
    else if (seen === check || title.includes('/')) titles.getOrInsert(title, 'sometimes')
  }
  return titles
}

// Whether somebody accepted the crash that a case has shown, now or in an earlier run.
export function crashAccepted(run: Pick<Run, 'readings' | 'attempts' | 'accepted'>, item: Case, check: string) {
  const fresh = crashed(run, item)
  const crash = fresh ? item : !item.failed && item.previous?.crash ? item.previous : undefined
  if (!crash) return false
  const title = fresh ? titleOf(run, item.restsOn[0]!) : item.previous!.crashTitle ?? ''
  const accepted = acceptedCrashes(run, check).get(title)
  return accepted === 'always' || (accepted === 'sometimes' && crash.failed! < crash.tried!)
}

// An accepted error on the original build cannot make a different crash a shared failure.
export function crashedBefore(run: Pick<Run, 'readings' | 'attempts' | 'recordings' | 'accepted'>, item: Case) {
  const accepted = acceptedCrashes(run, item.check ?? crashCheck(run, item))
  return item.before?.some(id => isCrash(run, id) && !accepted.has(titleOf(run, id)))
}

export function intermittentCrash(previous: Case['previous']) {
  return previous?.crash && previous.failing && previous.failed && previous.failed < previous.tried! ? previous.crashTitle : undefined
}

export function reproduceCrash(previous: Case['previous'], recording?: Recording) {
  if (!previous?.crashTitle) return 'Record all the conditions needed to reproduce it.'
  const count = recording && controlCount(recording.steps, { ...previous, inherited: true }) === 2
    ? 'twice in up to five tries' : 'five times'
  return `Record a case that reproduces “${previous.crashTitle}” ${count} on the failing build.`
}

// Whether this control reproduced the crash that another case leaves open.
export function reproduces({ control, previous }: Case, open: Case) {
  const title = intermittentCrash(previous)
  return control === 'on the failing build' && !!title && title === open.previous?.crashTitle &&
    previous!.failing === open.previous.failing && previous!.order === open.previous.order
}

// A repair can still need a reproducer of an earlier crash. It cannot replace a failure it has just observed.
export function openCrashId(item: Case) {
  if (item.answer !== 'could not check' || item.failed || !intermittentCrash(item.previous)) return
  if (item.next?.some(n => 'ask' in n && n.ask !== 'another recording')) return
  return item.check ?? (item.previous?.check && crashId(item.previous.check))
}

export function matchesCrash(trace: Trace, id: string, title: string) {
  // A direct error stops playback. A background response alone must not hide an interrupted attempt.
  const { stop } = trace
  if (stop) return stop.id === id && stop.cause === 'app' && stop.build === trace.build && title === failedStart && trace.reason === 'does not start'
  if (trace.reason && trace.reason !== 'effect unknown') return false
  const failure = trace.failures?.find(f => f.id === id)
  if (!failure || crashTitle(failure) !== title) return false
  if (failure.kind === 'response' && failure.background) return !trace.reason && trace.eligible !== false
  return true
}
