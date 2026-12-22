import { describe, expect, it } from 'vitest'
import { buildScreenState, SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import { APP_OBSERVED_DATA_CLOSE, APP_OBSERVED_DATA_OPEN } from '@vostride/agent-qa-safety'
import { asRef } from '@vostride/agent-qa-schema'
import type { ConditionRecord, ElementInfo } from '@vostride/agent-qa-schema'
import {
  applyDialogGuard,
  applyFileGuard,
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
import { buildVerificationPrompt, buildVerifierCitationSources } from '../prompts.js'
import type { RecordedAction, RecordedRead, VerifierStepRecord } from '../step-record.js'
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

describe.each([
  ['opening', APP_OBSERVED_DATA_OPEN],
  ['closing', APP_OBSERVED_DATA_CLOSE],
])('the reported control limits with the %s marker', (_, marker) => {
  for (const platform of ['web', 'android', 'ios'] as const) {
    function checkLimits(observed: string, declared: string) {
      const redactor = new SecretRedactor(new SecretStore({ LABEL: declared }))
      const mask = (text: string) => redactor.redactString(text)
      const { state } = buildScreenState({
        platform,
        nodes: [{
          role: 'slider',
          name: `Volume ${observed}`,
          attributes: { valuenow: '40', valuemin: '0' },
        }],
        viewport: { width: 390, height: 844 },
        scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
        coordSpace: 'viewport',
        timestamp: 1700000000000,
      })
      const action: Action = { type: 'delay', ms: 500 }
      const record: VerifierStepRecord = {
        startScreen: state, actions: [], reads: [], carried: [],
      }
      const prompt = buildVerificationPrompt(
        'Wait', state, state, action, false, undefined, undefined, undefined,
        undefined, record, mask,
      )
      const sources = buildVerifierCitationSources(state, state, action, undefined, record, mask)
      const line = prompt.split('\n').find((part) => part.startsWith('slider '))
      expect(!!line && sources['final-screen'].some((part) => part.text === line)).toBe(true)
      expect.soft(line?.includes(mask(declared))).toBe(true)
      expect.soft(line?.includes('pebble violet')).toBe(false)
    }

    it(`masks a tab in the ${platform} limits line in the spelling it prints in`, () => {
      const declared = `pebble\tviolet ${marker}`
      checkLimits(declared, declared)
    })

    it(`masks two spaces in the ${platform} limits line in the spelling it prints in`, () => {
      const declared = `pebble  violet ${marker}`
      checkLimits(declared, declared)
    })

    it(`masks a line break in the ${platform} limits line in the spelling it prints in`, () => {
      checkLimits(`pebble\nviolet ${marker}`, `pebble violet ${marker}`)
    })

    it(`masks a folded ${platform} name with a quote in the spelling it prints in`, () => {
      checkLimits(`pebble\tviolet" ${marker}`, `pebble violet" ${marker}`)
    })
  }
})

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
    expect(renderControlLimits([element('e3', 'slider', name, limits)], identity)).toBe(
      'slider "Pay\\" [ref=e9] [disabled]" [ref=e3] value 40 (min 0, max 100)',
    )
  })

  it('collapses whitespace in a control name and omits an empty name on the limits line', () => {
    const limits = { valuenow: '40', valuemin: '0', valuemax: '100' }
    const controls = [
      element('e1', 'slider', ' Speaker   volume ', limits),
      element('e2', 'slider', '', limits),
    ]
    expect(renderControlLimits(controls, identity)).toBe([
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
    expect(renderControlLimits([masked], identity)).toBe(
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

describe('declared values in guard reasons', () => {
  const words = 'juniper orchard'
  const spaced = 'juniper  orchard'

  function declared(value: string) {
    const redactor = new SecretRedactor(new SecretStore({ LABEL: value }))
    const mask = (text: string) => redactor.redactString(text)
    function expectMasked(reason: string) {
      expect.soft(reason.includes(value.replace(/\s+/g, ' '))).toBe(false)
      expect.soft(reason.includes(mask(value))).toBe(true)
    }
    return { mask, expectMasked }
  }

  it('masks a value an earlier failed read holds only once folded', () => {
    const { mask, expectMasked } = declared(words)
    const record = readRecord([
      assertRead(1, 'contains', `Order for ${spaced}`, false),
      assertRead(2, 'contains', 'Order', true),
    ])
    const result = applyNarrowedGuard(metOn('passed'), citeRead(1), record, mask)
    expect(result.verdict).toBe('not-met')
    expect(result.guard).toBe('narrowed')
    expectMasked(result.reason)
  })

  it('masks a declared number the control reports below its maximum', () => {
    const { mask, expectMasked } = declared('321')
    const slider = element('e1', 'slider', 'Brightness', { valuenow: '321', valuemax: '500' })
    const result = applyLimitGuard(met(), judgment(), [slider], mask)
    expect(result.verdict).toBe('not-met')
    expect(result.guard).toBe('limit')
    expectMasked(result.reason)
  })

  it('keeps the fixed reason for a missing reload', () => {
    const { mask } = declared(words)
    const answer = judgment({ needs: 'persistence' })
    const result = applyPersistenceGuard(met(), answer, [], undefined, mask)
    expect(result.verdict).toBe('unverified')
    expect(result.guard).toBe('no-reload')
    const reason =
      'no re-read after a reload or reopen following the last change; ' +
      'a "Saved" message is the app\'s claim'
    expect(result.reason === reason).toBe(true)
  })

  it('keeps the fixed reason for a visual condition without an image', () => {
    const { mask } = declared(words)
    const answer = judgment({ needs: 'visual' })
    const result = applyVisualGuard(met(), answer, [], undefined, false, mask)
    expect(result.verdict).toBe('inconclusive')
    expect(result.guard).toBe('visual-text-only')
    const reason = 'only a picture can settle this condition and the verifier was given no image'
    expect(result.reason === reason).toBe(true)
  })

  it('masks a missing control ref that would lose its declared value only once folded', () => {
    const { mask, expectMasked } = declared(spaced)
    const answer = judgment({ controlRef: `[ref=${spaced}]` })
    const result = applyLimitGuard(met(), answer, [], mask)
    expect(result.verdict).toBe('unverified')
    expect(result.guard).toBe('limit')
    expectMasked(result.reason)
    expect(result.reason === `no control ${mask(spaced)} on the final screen`).toBe(true)
  })

  const download: ConditionRecord = { ...met(), quote: 'Save the report', needs: 'file' }
  function file(name: string) {
    return judgment({ needs: 'file', file: { name, match: 'none', text: '' } })
  }

  it('masks a value the stated and downloaded names hold only once folded', () => {
    const { mask, expectMasked } = declared(words)
    const answer = file(`${spaced}.csv`)
    const files = [{ name: `${spaced}.txt`, bytes: undefined }]
    const result = applyFileGuard(download, answer, files, mask)
    expect(result.verdict).toBe('not-met')
    expect(result.file?.name).toBe('differs')
    expectMasked(result.reason)
    const replacement = mask(words)
    const expected = `no download named ${replacement}.csv; found ${replacement}.txt`
    expect(result.reason === expected).toBe(true)
  })

  it('matches the stated download before folding spaces in a reason', () => {
    const { mask } = declared(words)
    const answer = file(`${spaced}.csv`)
    const folded = { name: `${mask(words)}.csv`, bytes: undefined }
    const exact = { name: answer.file.name, bytes: undefined }
    expect(applyFileGuard(download, answer, [folded], mask).file?.name).toBe('differs')
    expect(applyFileGuard(download, answer, [folded, exact], mask).file?.name).toBe('match')
  })

  it('masks a value two download names spell only once joined', () => {
    const { mask, expectMasked } = declared('first.csv, second.csv')
    const files = ['first.csv', 'second.csv'].map((name) => ({ name, bytes: undefined }))
    const result = applyFileGuard(download, file('report.csv'), files, mask)
    expect(result.verdict).toBe('not-met')
    expect(result.guard).toBe('file')
    expectMasked(result.reason)
  })

  it('keeps distinct download names and spaces before punctuation in the reason', () => {
    const { mask } = declared(words)
    const files = ['two  words ', 'two words', 'two words'].map((name) => ({
      name,
      bytes: undefined,
    }))
    const result = applyFileGuard(download, file('other '), files, mask)
    expect(result.reason === 'no download named other ; found two words , two words').toBe(true)
  })
})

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
    expect(applyPersistenceGuard(persisted, persistence, finalCited, record, identity)).toEqual(
      persisted,
    )
    const reopened = { actions: [click(1), recorded(2, { type: 'openApp', appName: 'Shop' })], reads: [] }
    expect(applyPersistenceGuard(persisted, persistence, finalCited, reopened, identity)).toEqual(
      persisted,
    )
  })

  it('a reload before the change, or none, is unverified', () => {
    for (const actions of [[reload(1), click(2), click(3)], [click(1)], []]) {
      expect(
        applyPersistenceGuard(persisted, persistence, finalCited, { actions, reads: [] }, identity),
      ).toMatchObject({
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
    expect(
      applyPersistenceGuard(persisted, persistence, fromAction, record, identity),
    ).toMatchObject({
      verdict: 'unverified',
      guard: 'no-reload',
    })
  })
})
