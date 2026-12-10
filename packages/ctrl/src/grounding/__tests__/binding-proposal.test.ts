import { describe, expect, it } from 'vitest'

import { asRef } from '@vostride/agent-qa-schema'
import type { Action, ElementInfo } from '@vostride/agent-qa-schema'

import { proposeBinding, sameRow, tidyName } from '../index.js'
import type { BindingProposal, StatedTargets } from '../index.js'

interface ElementOverrides {
  parentRef?: string
  childRefs?: string[]
  text?: string
}

function element(
  ref: string,
  role: string,
  name: string,
  overrides: ElementOverrides = {},
): ElementInfo {
  const el: ElementInfo = {
    ref: asRef(ref),
    role,
    name,
    nameNormalized: tidyName(name).toLowerCase(),
    state: { enabled: true, focused: false, visible: true },
    labels: {},
    attributes: {},
  }
  if (overrides.parentRef !== undefined || overrides.childRefs !== undefined) {
    el.hierarchy = {
      ...(overrides.parentRef !== undefined ? { parentRef: asRef(overrides.parentRef) } : {}),
      ...(overrides.childRefs !== undefined ? { childRefs: overrides.childRefs.map(asRef) } : {}),
    }
  }
  if (overrides.text !== undefined) el.text = overrides.text
  return el
}

// A button in a listitem row; the row's refs follow `first`.
function rowWithButton(first: number, rowText: string, name = 'Edit label'): ElementInfo[] {
  const row = `e${first}`
  const button = `e${first + 1}`
  return [
    element(row, 'listitem', '', { childRefs: [button], text: rowText }),
    element(button, 'button', name, { parentRef: row }),
  ]
}

const BANNER = element('e90', 'button', 'Banner')

const click = (ref: string): Action => ({ type: 'click', ref: asRef(ref) })

const drag = (fromRef: string, toRef: string): Action => ({
  type: 'drag',
  fromRef: asRef(fromRef),
  toRef: asRef(toRef),
})

function proposeForRows(plannedRow: string | undefined, freshRow: string | undefined) {
  const planned = plannedRow === undefined
    ? [element('e2', 'button', 'Edit label')]
    : rowWithButton(1, plannedRow)
  const fresh = freshRow === undefined
    ? [element('e12', 'button', 'Edit label')]
    : rowWithButton(11, freshRow)
  return proposeBinding(click('e2'), planned, [BANNER, ...fresh])
}

describe('a proposal needs exactly one element with the same role, exact name and row', () => {
  it('proposes the one fresh element that matches the planned element', () => {
    const planned = [element('e1', 'textbox', 'Email'), element('e2', 'button', 'Save')]
    const fresh = [BANNER, element('e3', 'textbox', 'Email'), element('e4', 'button', 'Save')]
    expect(proposeBinding(click('e2'), planned, fresh)).toEqual<BindingProposal>({
      kind: 'proposed',
      refs: { ref: asRef('e4') },
      rowsCompared: false,
    })
  })

  it('proposes both lanes of a drag when each has exactly one match', () => {
    const planned = [element('e1', 'listitem', 'Card A'), element('e2', 'listitem', 'Column B')]
    const fresh = [
      BANNER,
      element('e5', 'listitem', 'Card A'),
      element('e6', 'listitem', 'Column B'),
    ]
    expect(proposeBinding(drag('e1', 'e2'), planned, fresh)).toEqual<BindingProposal>({
      kind: 'proposed',
      refs: { fromRef: asRef('e5'), toRef: asRef('e6') },
      rowsCompared: true,
    })
  })

  it('proposes nothing when no fresh element matches, and says absent', () => {
    const planned = [element('e2', 'button', 'Save')]
    const fresh = [BANNER, element('e3', 'button', 'Save draft')]
    const result = proposeBinding(click('e2'), planned, fresh)
    expect(result).toEqual<BindingProposal>({ kind: 'none', why: 'absent' })
    expect(result).not.toHaveProperty('refs')
  })

  it('proposes nothing when more than one fresh element matches, and says not-unique', () => {
    const planned = [element('e2', 'button', 'Save')]
    const fresh = [element('e3', 'button', 'Save'), element('e4', 'button', 'Save')]
    const result = proposeBinding(click('e2'), planned, fresh)
    expect(result).toEqual<BindingProposal>({ kind: 'none', why: 'not-unique' })
    expect(result).not.toHaveProperty('refs')
  })

  it('proposes nothing when two lanes with different planned refs resolve to one element', () => {
    const planned = [element('e1', 'button', 'Tile'), element('e2', 'button', 'Tile')]
    const fresh = [BANNER, element('e5', 'button', 'Tile')]
    const result = proposeBinding(drag('e1', 'e2'), planned, fresh)
    expect(result).toEqual<BindingProposal>({ kind: 'none', why: 'not-unique' })
    expect(result).not.toHaveProperty('refs')
  })

  it('a candidate row with the planned words and extra words is not the same row', () => {
    expect(sameRow('Work 7 Elm Street', 'Work 7 Elm Street, Springfield')).toBe(false)
    const result = proposeForRows('Work 7 Elm Street', 'Work 7 Elm Street, Springfield')
    expect(result).toEqual<BindingProposal>({ kind: 'none', why: 'absent' })
    expect(result).not.toHaveProperty('refs')
  })

  it('rows that differ only in case are not the same row', () => {
    expect(sameRow('Work 7 Elm Street', 'work 7 elm street')).toBe(false)
    expect(proposeForRows('Work 7 Elm Street', 'work 7 elm street')).toEqual<BindingProposal>({
      kind: 'none',
      why: 'absent',
    })
  })

  it('rows that differ only in punctuation are not the same row', () => {
    expect(sameRow('Work 7 Elm Street', 'Work: 7 Elm Street.')).toBe(false)
    expect(proposeForRows('Work 7 Elm Street', 'Work: 7 Elm Street.')).toEqual<BindingProposal>({
      kind: 'none',
      why: 'absent',
    })
  })

  it('a known planned row against an unknown candidate row is not the same row', () => {
    expect(sameRow('Work 7 Elm Street', undefined)).toBe(false)
    expect(proposeForRows('Work 7 Elm Street', undefined)).toEqual<BindingProposal>({
      kind: 'none',
      why: 'absent',
    })
  })

  it('an unknown planned row against a known candidate row is not the same row', () => {
    expect(sameRow(undefined, 'Work 7 Elm Street')).toBe(false)
    expect(proposeForRows(undefined, 'Work 7 Elm Street')).toEqual<BindingProposal>({
      kind: 'none',
      why: 'absent',
    })
  })

  it('two unknown rows are the same row', () => {
    expect(sameRow(undefined, undefined)).toBe(true)
    expect(proposeForRows(undefined, undefined)).toEqual<BindingProposal>({
      kind: 'proposed',
      refs: { ref: asRef('e12') },
      rowsCompared: false,
    })
  })

  it('rows that differ only in whitespace are the same row', () => {
    expect(sameRow(' Work  7 Elm\tStreet\n', 'Work 7 Elm Street')).toBe(true)
    expect(proposeForRows('Work  7 Elm\tStreet', 'Work 7 Elm Street')).toEqual<BindingProposal>({
      kind: 'proposed',
      refs: { ref: asRef('e12') },
      rowsCompared: true,
    })
  })

  it('says a row was compared only when every planned element is in a known row', () => {
    const inRow = proposeForRows('Work 7 Elm Street', 'Work 7 Elm Street')
    const inNoRow = proposeForRows(undefined, undefined)
    const planned = [...rowWithButton(1, 'Work 7 Elm Street'), element('e5', 'button', 'Bin')]
    const fresh = [
      BANNER,
      ...rowWithButton(11, 'Work 7 Elm Street'),
      element('e15', 'button', 'Bin'),
    ]
    const oneOfTwo = proposeBinding(drag('e2', 'e5'), planned, fresh)

    expect(inRow).toMatchObject({ kind: 'proposed', rowsCompared: true })
    expect(inNoRow).toMatchObject({ kind: 'proposed', rowsCompared: false })
    expect(oneOfTwo).toEqual<BindingProposal>({
      kind: 'proposed',
      refs: { fromRef: asRef('e12'), toRef: asRef('e15') },
      rowsCompared: false,
    })
  })

  it('is unknown when a ref of the action is not among the planned elements', () => {
    const planned = [element('e1', 'listitem', 'Card A')]
    const fresh = [element('e5', 'listitem', 'Card A'), element('e6', 'listitem', 'Column B')]
    const result = proposeBinding(drag('e1', 'e2'), planned, fresh)
    expect(result).toEqual<BindingProposal>({ kind: 'unknown' })
    expect(result).not.toHaveProperty('refs')
    expect(result).not.toHaveProperty('why')
  })

  it('is unknown when no planned screen is handed in', () => {
    const result = proposeBinding(click('e2'), undefined, [element('e2', 'button', 'Save')])
    expect(result).toEqual<BindingProposal>({ kind: 'unknown' })
    expect(result).not.toHaveProperty('refs')
    expect(result).not.toHaveProperty('why')
  })

  it('is unknown for an action with no ref lane', () => {
    const planned = [element('e2', 'button', 'Save')]
    const action: Action = { type: 'navigate', to: 'back' }
    const result = proposeBinding(action, planned, [element('e2', 'button', 'Save')])
    expect(result).toEqual<BindingProposal>({ kind: 'unknown' })
    expect(result).not.toHaveProperty('refs')
    expect(result).not.toHaveProperty('why')
  })

  it("a nested treeitem is proposed onto the same parent's item", () => {
    const planned = [
      element('e1', 'treeitem', '2024', { childRefs: ['e2'] }),
      element('e2', 'treeitem', 'Invoices', { parentRef: 'e1' }),
      element('e3', 'treeitem', '2025', { childRefs: ['e4'] }),
      element('e4', 'treeitem', 'Invoices', { parentRef: 'e3' }),
    ]
    // A banner is inserted first, so 2025's Invoices moves from e4 to e5.
    const fresh = [
      element('e1', 'button', 'Banner'),
      element('e2', 'treeitem', '2024', { childRefs: ['e3'] }),
      element('e3', 'treeitem', 'Invoices', { parentRef: 'e2' }),
      element('e4', 'treeitem', '2025', { childRefs: ['e5'] }),
      element('e5', 'treeitem', 'Invoices', { parentRef: 'e4' }),
    ]
    expect(proposeBinding(click('e4'), planned, fresh)).toEqual<BindingProposal>({
      kind: 'proposed',
      refs: { ref: asRef('e5') },
      rowsCompared: true,
    })
  })
})

describe('a proposal by the stated row words', () => {
  const stop = (row: string): StatedTargets => ({ ref: { role: 'button', name: 'Stop', row } })
  const E12: BindingProposal = { kind: 'proposed', refs: { ref: asRef('e12') }, rowsCompared: true }

  function timers(first: number, tick: string, name = 'Stop'): ElementInfo[] {
    return [
      ...rowWithButton(first, `Build web ${tick}`, name),
      ...rowWithButton(first + 2, `Build api ${tick}`, name),
      ...rowWithButton(first + 4, `Deploy docs ${tick}`, name),
    ]
  }

  it("keeps the one element whose row still holds the stated words, though the row's other text changed", () => {
    const fresh = [BANNER, ...timers(11, '0:02')]
    expect(proposeBinding(click('e2'), timers(1, '0:01'), fresh, stop('Build web'))).toEqual(E12)
  })

  it('finds nothing when no row holds the stated words any more', () => {
    const planned = [
      ...rowWithButton(1, 'Invoice 947', 'Pay'),
      ...rowWithButton(3, 'Invoice 945', 'Pay'),
    ]
    const fresh = [
      BANNER,
      ...rowWithButton(11, 'Invoice 946', 'Pay'),
      ...rowWithButton(13, 'Invoice 945', 'Pay'),
    ]
    const stated: StatedTargets = { ref: { role: 'button', name: 'Pay', row: 'Invoice 947' } }
    expect(proposeBinding(click('e2'), planned, fresh, stated))
      .toEqual<BindingProposal>({ kind: 'none', why: 'absent' })
  })

  it('compares the whole row when the stated words fit two rows, or none are stated', () => {
    const planned = timers(1, '0:01')
    const fresh = [BANNER, ...timers(11, '0:02')]
    const none: BindingProposal = { kind: 'none', why: 'absent' }
    expect(proposeBinding(click('e2'), planned, fresh, stop('Build'))).toEqual(none)
    expect(proposeBinding(click('e2'), planned, fresh, stop('  '))).toEqual(none)
    expect(proposeBinding(click('e2'), planned, fresh, {})).toEqual(none)
    expect(proposeBinding(click('e2'), planned, fresh)).toEqual(none)
    const unchanged = [BANNER, ...timers(11, '0:01')]
    expect(proposeBinding(click('e2'), planned, unchanged, stop('Build'))).toEqual(E12)
  })

  it('uses the stated words only for the lane they name one row for', () => {
    const planned = [...timers(1, '0:01'), ...rowWithButton(7, 'Bin 0:01', 'Drop')]
    const fresh = [BANNER, ...timers(11, '0:02'), ...rowWithButton(17, 'Bin 0:02', 'Drop')]
    const stated: StatedTargets = {
      fromRef: { role: 'button', name: 'Stop', row: 'Build web' },
      toRef: { role: 'button', name: 'Drop', row: 'Build' },
    }
    expect(proposeBinding(drag('e2', 'e8'), planned, fresh, stated))
      .toEqual<BindingProposal>({ kind: 'none', why: 'absent' })
    const sameBin = [BANNER, ...timers(11, '0:02'), ...rowWithButton(17, 'Bin 0:01', 'Drop')]
    expect(proposeBinding(drag('e2', 'e8'), planned, sameBin, stated)).toEqual<BindingProposal>({
      kind: 'proposed',
      refs: { fromRef: asRef('e12'), toRef: asRef('e18') },
      rowsCompared: true,
    })
  })

  it('a control whose own name changed is not proposed, with stated words or without', () => {
    const fresh = [BANNER, ...timers(11, '0:01', 'Stopped')]
    const none: BindingProposal = { kind: 'none', why: 'absent' }
    expect(proposeBinding(click('e2'), timers(1, '0:01'), fresh, stop('Build web'))).toEqual(none)
    expect(proposeBinding(click('e2'), timers(1, '0:01'), fresh)).toEqual(none)
  })
})

describe('a proposal when a fresh element has no ref', () => {
  it('proposes nothing and says absent when the only element that matches has no ref', () => {
    const planned = [element('e2', 'button', 'Save')]
    const fresh: ElementInfo[] = [
      BANNER,
      {
        noRef: 'no-pointer-input',
        role: 'button',
        name: 'Save',
        nameNormalized: 'save',
        state: { enabled: true, focused: false, visible: true },
        labels: {},
        attributes: {},
      },
    ]

    expect(proposeBinding(click('e2'), planned, fresh))
      .toEqual<BindingProposal>({ kind: 'none', why: 'absent' })
  })
})
