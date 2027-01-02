import { crashId, type Recording } from './cases.ts'
import type { Case } from './facts.ts'
import { controlCount } from './timing.ts'

type Previous = Case['previous']

// A failure between passing tries.
export function occasional(previous: Previous) {
  return !!previous?.failed && previous.failed < previous.tried!
}

export function intermittentCrash(previous: Previous) {
  return occasional(previous) ? previous!.crashTitle : undefined
}

export function reproduceFailure(previous: Previous, recording?: Recording) {
  const title = previous?.crash ? previous.crashTitle : recording?.ifBroken
  if (!title) return 'Record all the conditions needed to reproduce it.'
  const count = recording && controlCount(recording.steps, { ...previous!, inherited: true }) === 2
    ? 'twice in up to five tries' : 'five times'
  const only = previous?.crashedIn ? ` So far it came only ${previous.crashedIn}.` : ''
  return `Record a case that reproduces “${title}” ${count} on the failing build.` + only
}

export function stillOpen(previous: NonNullable<Previous>) {
  const { crashTitle, crashedIn, seen, failed, tried } = previous
  return `“${crashTitle}” came ${seen ?? failed} of ${tried} times ${crashedIn ? crashedIn + ' ' : ''}before this fix. ` +
    (occasional(previous) ? 'One good replay does not show that this is gone.' : 'No complete replay has shown that this is gone.')
}

// Whether this control reproduced the failure that another case leaves open. A wrong value can differ with the data of the case.
export function reproduces({ control, previous }: Case, { previous: open }: Case) {
  return control === 'on the failing build' && occasional(previous) && previous!.crashTitle === open?.crashTitle &&
    previous!.failing === open?.failing && previous!.order === open?.order
}

// A repair can still need a case that shows an earlier failure. It cannot replace a failure it has just observed.
export function openFailure(item: Case) {
  if (item.answer !== 'could not check' || item.failed || !occasional(item.previous)) return
  if (item.next?.some(n => 'ask' in n && n.ask !== 'another recording')) return
  return item.check ?? (item.previous?.check && crashId(item.previous.check, item.previous.crashTitle!))
}
