import { asRef } from '@vostride/agent-qa-schema'
import type { ElementInfo, ScreenState } from '@vostride/agent-qa-schema'
import type { Action, ExecuteOptions, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import { makeAdapter } from '../loop-harness.js'

export const TIMER_ROWS = ['Build web', 'Build api', 'Deploy docs'] as const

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

// One listitem per row, its text the row's words and the tick, holding one Stop button: the
// first row is e1 with its button e2, the second e3 and e4, the third e5 and e6.
export function timerRowsScreen(tick: string, rows: readonly string[] = TIMER_ROWS): ScreenState {
  const elements = rows.flatMap((row, index) => {
    const rowRef = `e${1 + index * 2}`
    const buttonRef = `e${2 + index * 2}`
    return [
      element(rowRef, 'listitem', '', {
        text: `${row} ${tick}`.trim(),
        hierarchy: { childRefs: [asRef(buttonRef)] },
      }),
      element(buttonRef, 'button', 'Stop', { hierarchy: { parentRef: asRef(rowRef) } }),
    ]
  })
  const fixture = makeScreenState({ elements })
  const refs = Object.fromEntries(elements.map((built) => [built.ref, box]))
  return { ...fixture, refMap: { ...fixture.refMap, ...refs } }
}

// Records what each execute call was handed, the action and its options.
export function optionsRecordingAdapter(observeResults: ScreenState[]): {
  adapter: PlatformAdapter
  calls: { action: Action; options: ExecuteOptions | undefined }[]
} {
  const calls: { action: Action; options: ExecuteOptions | undefined }[] = []
  const base = makeAdapter({ observeResults })
  const adapter: PlatformAdapter = {
    ...base,
    async execute(action: Action, options?: ExecuteOptions) {
      calls.push({ action, options })
      return base.execute(action)
    },
  }
  return { adapter, calls }
}
