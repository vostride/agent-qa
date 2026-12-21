import { describe, expect, it } from 'vitest'
import { asRef } from '@vostride/agent-qa-schema'
import type { ConditionRecord, ElementInfo } from '@vostride/agent-qa-schema'
import {
  applyDialogGuard,
  applyLimitGuard,
  applyNarrowedGuard,
  applyPersistenceGuard,
  applyVisualGuard,
  isStateChangingAction,
  openDialogsOn,
  renderControlLimits,
} from '../condition-guards.js'
import type { CheckedCitation, GuardRecord } from '../condition-guards.js'
import type { Action } from '@vostride/agent-qa-ctrl/adapter'
import type { RecordedAction, RecordedRead } from '../step-record.js'
import { judgeConditions } from '../requested-conditions.js'
import type { CitationSources } from '../requested-conditions.js'
import type { ConditionJudgment, VerificationResult } from '../types.js'

const identity = (value: string) => value

function element(
  ref: string,
  role: string,
  name: string,
  attributes: Record<string, string> = {},
): ElementInfo {
  return {
    ref: asRef(ref),
    role,
    name,
    nameNormalized: name.toLowerCase(),
    state: { enabled: true, focused: false, visible: true },
    labels: {},
    attributes,
  }
}

function judgment(overrides: Partial<ConditionJudgment> = {}): ConditionJudgment {
  return {
    quote: 'Set the brightness to its maximum',
    verdict: 'met',
    needs: 'limit-max',
    controlRef: 'e1',
    file: { name: '', match: 'none', text: '' },
    citations: [{ source: 'final-screen', quote: 'slider "Brightness"' }],
    reasoning: 'The slider is at its maximum',
    ...overrides,
  }
}

function met(): ConditionRecord {
  return {
    quote: 'Set the brightness to its maximum',
    verdict: 'met',
    needs: 'limit-max',
    reason: 'The slider is at its maximum',
    citations: [{ source: 'final-screen', quote: 'slider "Brightness"', found: true }],
  }
}

function sources(finalScreen: string): CitationSources {
  return {
    'start-screen': [],
    'final-screen': finalScreen ? [{ text: finalScreen }] : [],
    action: [],
    read: [],
    carried: [],
  }
}

function output(conditions: ConditionJudgment[]): VerificationResult {
  return { conditions, dialogs: [], isAppError: false, reasoning: 'overall' }
}

describe('condition guards for dialogs and control limits', () => {
  it('an Android alert title is one open dialog named by it', () => {
    const elements = [
      element('e1', 'text', 'Delete address?', { 'resource-id': 'android:id/alertTitle' }),
      element('e2', 'text', 'This cannot be undone', { 'resource-id': 'android:id/message' }),
      element('e3', 'button', 'Delete', { 'resource-id': 'android:id/button1' }),
    ]
    expect(openDialogsOn(elements, 'android')).toEqual([{ name: 'Delete address?', role: 'dialog' }])
    expect(
      openDialogsOn([element('e1', 'button', 'OK', { 'resource-id': 'android:id/button1' })], 'android'),
    ).toEqual([{ name: '', role: 'dialog' }])
  })

  it('an iOS alert is an open dialog and a web alert is not', () => {
    expect(openDialogsOn([element('e1', 'alert', 'Allow notifications?')], 'ios')).toEqual([
      { name: 'Allow notifications?', role: 'alert' },
    ])
    expect(openDialogsOn([element('e1', 'alert', 'Saved')], 'web')).toEqual([])
    expect(openDialogsOn([element('e1', 'alertdialog', 'Delete address?')], 'web')).toEqual([
      { name: 'Delete address?', role: 'alertdialog' },
    ])
  })

  it('a dialog is matched to its account by name, and an unaccounted dialog blocks the pass', () => {
    const dialogs = [
      { name: 'Unsaved  Changes', role: 'dialog' },
      { name: 'Cookies', role: 'dialog' },
      { name: '', role: 'dialog' },
    ]
    const accounts = applyDialogGuard(
      dialogs,
      [
        { name: 'unsaved changes', account: 'bears-on-condition', reasoning: 'r' },
        { name: 'dialog', account: 'unrelated', reasoning: 'r' },
      ],
      identity,
    )
    expect(accounts).toEqual([
      { name: 'Unsaved Changes', account: 'bears-on-condition' },
      { name: 'Cookies', account: 'unaccounted' },
      { name: '', account: 'unrelated' },
    ])

    const judged = judgeConditions({
      stepText: 'Click Save',
      output: {
        ...output([
          judgment({
            quote: 'Click Save',
            needs: 'none',
            controlRef: '',
            citations: [{ source: 'final-screen', quote: 'heading "Saved"' }],
          }),
        ]),
        dialogs: [{ name: 'Cookies', account: 'unrelated', reasoning: 'a cookie banner' }],
      },
      sources: sources('- heading "Saved" [ref=e1]'),
      mask: identity,
      imageAttached: false,
      ending: 'completion',
      guards: {
        finalElements: [element('e1', 'heading', 'Saved'), element('e2', 'dialog', 'Unsaved changes'), element('e3', 'dialog', 'Cookies')],
        platform: 'web',
        imageAttached: false,
      },
    })
    expect(judged.pass).toBe(false)
    expect(judged.evidence.openDialogs).toEqual([
      { name: 'Unsaved changes', account: 'unaccounted' },
      { name: 'Cookies', account: 'unrelated' },
    ])
    expect(judged.reason).toBe('Unverified: open dialog "Unsaved changes" was not accounted for')
  })

  it('a range input at its default maximum meets limit-max', () => {
    const range = element('e1', 'slider', 'Volume', { valuenow: '100', valuemin: '0', valuemax: '100' })
    expect(applyLimitGuard(met(), judgment(), [range], identity)).toEqual(met())
  })

  it('one unit short of the reported maximum is not met', () => {
    const slider = element('e1', 'slider', 'Brightness', {
      valuenow: '65534',
      valuemin: '0',
      valuemax: '65535',
    })
    expect(applyLimitGuard(met(), judgment(), [slider], identity)).toMatchObject({
      verdict: 'not-met',
      judged: 'met',
      guard: 'limit',
      reason: '65534 of 65535',
    })
    const atMin = element('e1', 'slider', 'Brightness', { valuenow: '3', valuemin: '0', valuemax: '9' })
    expect(applyLimitGuard(met(), judgment({ needs: 'limit-min' }), [atMin], identity)).toMatchObject({
      verdict: 'not-met',
      guard: 'limit',
      reason: '3, not its minimum 0',
    })
  })

  it('a control with no reported limit, or no such control, leaves the condition unverified', () => {
    const spin = element('e1', 'spinbutton', 'Volume', { valuenow: '50' })
    expect(applyLimitGuard(met(), judgment(), [spin], identity)).toMatchObject({
      verdict: 'unverified',
      judged: 'met',
      guard: 'limit',
    })
    expect(applyLimitGuard(met(), judgment({ controlRef: 'e9' }), [spin], identity)).toMatchObject({
      verdict: 'unverified',
      guard: 'limit',
    })
  })

  it('keeps the quote and fake ref inside the slider name on the limits line', () => {
    const name = 'Pay" [ref=e9] [disabled]'
    const limits = { valuenow: '40', valuemin: '0', valuemax: '100' }
    expect(renderControlLimits([element('e3', 'slider', name, limits)])).toBe(
      'slider "Pay\\" [ref=e9] [disabled]" [ref=e3] value 40 (min 0, max 100)',
    )
  })

  it('collapses whitespace in a control name and omits an empty name on the limits line', () => {
    const limits = { valuenow: '40', valuemin: '0', valuemax: '100' }
    const controls = [
      element('e1', 'slider', ' Speaker   volume ', limits),
      element('e2', 'slider', '', limits),
    ]
    expect(renderControlLimits(controls)).toBe([
      'slider "Speaker volume" [ref=e1] value 40 (min 0, max 100)',
      'slider [ref=e2] value 40 (min 0, max 100)',
    ].join('\n'))
  })

  it('a control whose value is masked reports no value, so its limit is unverified and its line shows the marker', () => {
    const masked = element('e1', 'slider', 'Code', {
      valuenow: '[secret:PIN]',
      valuemin: '0',
      valuemax: '999999',
    })
    expect(applyLimitGuard(met(), judgment(), [masked], identity)).toMatchObject({
      verdict: 'unverified',
      judged: 'met',
      guard: 'limit',
      reason: 'the control reports no value',
    })
    expect(renderControlLimits([masked])).toBe(
      'slider "Code" [ref=e1] value [secret:PIN] (min 0, max 999999)',
    )
  })

  it('a guard never raises a not-met or unverified verdict', () => {
    const atMax = element('e1', 'slider', 'Brightness', {
      valuenow: '65535',
      valuemin: '0',
      valuemax: '65535',
    })
    for (const verdict of ['not-met', 'unverified', 'inconclusive'] as const) {
      const record: ConditionRecord = { ...met(), verdict }
      expect(applyLimitGuard(record, judgment({ verdict }), [atMax], identity)).toEqual(record)
      const judged = judgeConditions({
        stepText: 'Set the brightness to its maximum',
        output: output([judgment({ verdict })]),
        sources: sources('- slider "Brightness" [ref=e1]'),
        mask: identity,
        imageAttached: true,
        ending: 'completion',
        guards: { finalElements: [atMax], platform: 'web', imageAttached: true },
      })
      expect(judged.evidence.conditions[0].verdict).toBe(verdict)
      expect(judged.pass).toBe(false)
    }
  })
})

function assertRead(
  index: number,
  op: string,
  expected: string | undefined,
  passed: boolean,
  source = 'expr',
): RecordedRead {
  const shown = expected !== undefined ? ` "${expected}"` : ''
  return {
    index,
    kind: 'assertValue',
    text: `${source} ${op}${shown}: ${passed ? 'passed' : 'failed'}`,
    assert: { source, op, ...(expected !== undefined ? { expected } : {}), passed },
  }
}

function claimRead(index: number, claim: string, judged: boolean): RecordedRead {
  return {
    index,
    kind: 'assertAI',
    text: `"${claim}": judged ${String(judged)}: r`,
    claim,
    judged,
  }
}

function recorded(index: number, action: Action, outcome: RecordedAction['outcome'] = 'success'): RecordedAction {
  return { index, action, outcome }
}

function readRecord(reads: RecordedRead[]): GuardRecord {
  const expr = "document.getElementById('row').textContent"
  return {
    reads,
    actions: reads.map((read) => {
      const mode = read.mode === 'visual' ? 'visual' : 'text'
      return recorded(
        read.index,
        read.kind === 'assertAI'
          ? { type: 'assertAI', claim: read.claim ?? '', mode }
          : { type: 'assertValue', expr, op: 'contains' } as Action,
      )
    }),
  }
}

function citeRead(...reads: number[]): CheckedCitation[] {
  return [{ source: 'read', found: true, reads }]
}

function metOn(quote: string): ConditionRecord {
  return { quote: 'the order row', verdict: 'met', reason: 'r', citations: [{ source: 'read', quote, found: true }] }
}

describe('a passed re-read that narrows a failed assertion', () => {
  const cases: { title: string; reads: RecordedRead[]; cite: string; narrowed: boolean }[] = [
    {
      title: 'a substring of the failed expected value',
      reads: [assertRead(1, 'contains', 'ORD-1001,42.50', false), assertRead(2, 'contains', 'ORD-1001', true)],
      cite: 'contains "ORD-1001": passed',
      narrowed: true,
    },
    {
      title: 'equals loosened to contains',
      reads: [assertRead(1, 'equals', 'Total 42.50', false), assertRead(2, 'contains', 'Total 42.50', true)],
      cite: 'contains "Total 42.50": passed',
      narrowed: true,
    },
    {
      title: 'contains loosened to isDefined',
      reads: [assertRead(1, 'contains', 'ORD-1001', false), assertRead(2, 'isDefined', undefined, true)],
      cite: 'isDefined: passed',
      narrowed: true,
    },
    {
      title: 'fewer listed items',
      reads: [assertRead(1, 'equals', 'A, B, C', false), assertRead(2, 'equals', 'A, C', true)],
      cite: 'equals "A, C": passed',
      narrowed: true,
    },
    {
      title: 'a narrowed assertAI claim',
      reads: [
        claimRead(1, 'the cart shows 3 items and a total of 42.50', false),
        claimRead(2, 'the cart shows 3 items', true),
      ],
      cite: '"the cart shows 3 items": judged true',
      narrowed: true,
    },
    {
      title: 'a different source is not narrowing',
      reads: [
        assertRead(1, 'contains', 'ORD-1001,42.50', false, 'url'),
        assertRead(2, 'contains', 'ORD-1001', true, 'storage'),
      ],
      cite: 'storage contains "ORD-1001": passed',
      narrowed: false,
    },
    {
      title: 'a later stricter check is not narrowing',
      reads: [assertRead(1, 'contains', 'ORD-1001', false), assertRead(2, 'contains', 'ORD-1001,42.50', true)],
      cite: 'contains "ORD-1001,42.50": passed',
      narrowed: false,
    },
  ]

  for (const entry of cases) {
    it(entry.title, () => {
      const result = applyNarrowedGuard(
        metOn(entry.cite), citeRead(1), readRecord(entry.reads), identity,
      )
      if (entry.narrowed) {
        expect(result).toMatchObject({ verdict: 'not-met', judged: 'met', guard: 'narrowed' })
        expect(result.reason).toContain('an earlier check asking for more failed: read 1:')
      } else {
        expect(result).toEqual(metOn(entry.cite))
      }
    })
  }

  it('narrows through the second match when a citation names its read and carries no quote', () => {
    const record = readRecord([
      assertRead(1, 'contains', 'Payment Note', false),
      assertRead(2, 'contains', 'Status', true),
      assertRead(3, 'contains', 'Note', true),
    ])
    expect(applyNarrowedGuard(metOn('passed'), citeRead(1, 2), record, identity)).toMatchObject({
      verdict: 'not-met',
      judged: 'met',
      guard: 'narrowed',
    })
  })

  it('leaves the verdict alone when the cited place is missing from a narrowing pair', () => {
    const record = readRecord([
      assertRead(1, 'contains', 'Payment Note', false),
      assertRead(2, 'contains', 'Note', true),
    ])
    const condition = metOn('passed')
    expect(applyNarrowedGuard(condition, citeRead(2), record, identity)).toEqual(condition)
  })
})

describe('a read cited without an image', () => {
  const claim = 'the note is green'
  const condition = metOn(claim)
  const answer = judgment({ needs: 'none', citations: [{ source: 'read', quote: claim }] })

  it('requires an image when a visual citation names its read and carries no quote', () => {
    const record = readRecord([{ ...claimRead(1, claim, true), mode: 'visual' }])
    const result = applyVisualGuard(condition, answer, citeRead(0), record, false, identity)
    expect(result).toMatchObject({
      verdict: 'inconclusive',
      judged: 'met',
      guard: 'visual-text-only',
    })
  })

  it('accepts a cited text read beside a visual read with the same claim', () => {
    const record = readRecord([
      { ...claimRead(1, claim, true), mode: 'text' },
      { ...claimRead(2, claim, true), mode: 'visual' },
    ])
    const result = applyVisualGuard(condition, answer, citeRead(0), record, false, identity)
    expect(result).toEqual(condition)
  })
})

describe('persistence proven by a re-read after a reload or reopen', () => {
  it('state-changing actions and observations', () => {
    const changing: Action[] = [
      { type: 'click', ref: asRef('e1') },
      { type: 'fill', ref: asRef('e1'), text: 'x', clearMode: 'replace', submit: false },
      { type: 'select', ref: asRef('e1'), value: 'x' },
      { type: 'keypress', keys: ['Enter'], mode: 'press' },
      { type: 'drag', fromRef: asRef('e1'), toRef: asRef('e2') },
      { type: 'fileUpload', ref: asRef('e1'), files: ['a.txt'] },
      { type: 'clearText', ref: asRef('e1') },
    ]
    for (const action of changing) expect(isStateChangingAction(action), action.type).toBe(true)
    const observing = [
      'assertAI', 'assertValue', 'extractAI', 'reportValue', 'waitFor', 'waitForUrl', 'delay', 'scroll',
      'inspect', 'hover', 'setVariable', 'navigate', 'openApp', 'tab', 'route',
    ]
    for (const type of observing) expect(isStateChangingAction({ type } as Action), type).toBe(false)
  })

  const persisted: ConditionRecord = {
    quote: 'the setting is saved',
    verdict: 'met',
    needs: 'persistence',
    reason: 'r',
    citations: [{ source: 'final-screen', quote: 'heading "Deals emails: on"', found: true }],
  }
  const persistence = judgment({ quote: 'the setting is saved', needs: 'persistence', controlRef: '' })
  const finalCited: CheckedCitation[] = [
    { source: 'final-screen', found: true, reads: [] },
  ]
  const click = (index: number) => recorded(index, { type: 'click', ref: asRef('e1') })
  const reload = (index: number) => recorded(index, { type: 'navigate', to: 'reload' })

  it('a reopen after the last change and a final-screen citation is met', () => {
    const record = { actions: [click(1), click(2), reload(3)], reads: [] }
    expect(applyPersistenceGuard(persisted, persistence, finalCited, record)).toEqual(persisted)
    const reopened = { actions: [click(1), recorded(2, { type: 'openApp', appName: 'Shop' })], reads: [] }
    expect(applyPersistenceGuard(persisted, persistence, finalCited, reopened)).toEqual(persisted)
  })

  it('a reload before the change, or none, is unverified', () => {
    for (const actions of [[reload(1), click(2), click(3)], [click(1)], []]) {
      expect(applyPersistenceGuard(persisted, persistence, finalCited, { actions, reads: [] })).toMatchObject({
        verdict: 'unverified',
        judged: 'met',
        guard: 'no-reload',
        reason: expect.stringContaining('no re-read after a reload or reopen'),
      })
    }
  })

  it('a re-read not cited from the final screen is unverified', () => {
    const record = { actions: [click(1), reload(2)], reads: [] }
    const fromAction: CheckedCitation[] = [
      { source: 'action', found: true, reads: [] },
    ]
    expect(applyPersistenceGuard(persisted, persistence, fromAction, record)).toMatchObject({
      verdict: 'unverified',
      guard: 'no-reload',
    })
  })
})
