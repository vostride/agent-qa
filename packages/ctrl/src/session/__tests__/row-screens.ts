import { asRef } from '@vostride/agent-qa-schema'
import type { ElementInfo, ScreenState } from '@vostride/agent-qa-schema'

import { makeScreenState } from '../../testing/screen-fixtures.js'

const box = { bounds: { x: 0, y: 0, width: 10, height: 10 }, center: { x: 5, y: 5 } }

function element(ref: string, role: string, name: string, extra: Partial<ElementInfo>) {
  const built: ElementInfo = {
    ref: asRef(ref),
    role,
    name,
    nameNormalized: name.toLowerCase(),
    state: { enabled: true, focused: false, visible: true },
    labels: {},
    attributes: {},
    ...extra,
  }
  return built
}

export const TIMER_ROWS = ['Build web', 'Build api', 'Deploy docs'] as const

// One listitem per row, its text the row's words and the tick, holding one button; refs count
// up from `first`, so the first row's button is `e${first + 1}`.
export function rowsScreen(
  tick: string,
  first = 1,
  rows: readonly string[] = TIMER_ROWS,
  buttonName = 'Stop',
): ScreenState {
  const elements = rows.flatMap((row, index) => {
    const rowRef = `e${first + index * 2}`
    const buttonRef = `e${first + index * 2 + 1}`
    return [
      element(rowRef, 'listitem', '', {
        text: `${row} ${tick}`.trim(),
        hierarchy: { childRefs: [asRef(buttonRef)] },
      }),
      element(buttonRef, 'button', buttonName, { hierarchy: { parentRef: asRef(rowRef) } }),
    ]
  })
  const fixture = makeScreenState({ elements })
  const refs = Object.fromEntries(elements.map((built) => [built.ref, box]))
  return { ...fixture, refMap: { ...fixture.refMap, ...refs } }
}
