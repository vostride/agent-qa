import type { ElementInfo } from '@vostride/agent-qa-schema'

import { valueStrings } from '../mask-observation.js'
import type { CtrlObservation } from './status.js'

function sameList<T>(
  before: readonly T[] | undefined,
  after: readonly T[] | undefined,
  same: (a: T, b: T) => boolean,
): boolean {
  if (before === undefined || after === undefined) return before === after
  return before.length === after.length && before.every((item, i) => same(item, after[i]))
}

// Android and iOS trees omit values and most element text.
function sameContent(a: ElementInfo, b: ElementInfo): boolean {
  return (
    a.valueStatus === b.valueStatus &&
    a.text === b.text &&
    sameList(valueStrings(a), valueStrings(b), (left, right) => left === right)
  )
}

export function isUnchanged(
  previous: CtrlObservation,
  next: Pick<CtrlObservation, 'hash' | 'state'>,
): boolean {
  const before = previous.state
  const after = next.state
  return (
    previous.hash === next.hash &&
    before.tree === after.tree &&
    sameList(before.elements, after.elements, sameContent) &&
    sameList(
      before.textRuns,
      after.textRuns,
      (a, b) => a.text === b.text && a.owner === b.owner && a.before === b.before,
    ) &&
    sameList(
      before.tabs,
      after.tabs,
      (a, b) =>
        a.index === b.index && a.acting === b.acting && a.title === b.title && a.url === b.url,
    )
  )
}
