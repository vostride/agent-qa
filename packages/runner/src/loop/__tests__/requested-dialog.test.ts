// The verifier's answers are scripted JSON; no model runs.

import { describe, expect, it } from 'vitest'
import { asRef } from '@vostride/agent-qa-schema'
import type { ElementInfo, Platform } from '@vostride/agent-qa-schema'
import { buildScreenState, SecretRedactor, SecretStore } from '@vostride/agent-qa-ctrl'
import {
  APP_OBSERVED_DATA_CLOSE,
  APP_OBSERVED_DATA_OPEN,
  escapeAppObservedDataMarkers,
} from '@vostride/agent-qa-safety'
import { metVerification } from '../../testing/condition-verdicts.js'
import {
  buildVerificationPrompt,
  buildVerifierCitationSources,
  buildVerifierStableTier,
} from '../prompts.js'
import { judgeConditions } from '../requested-conditions.js'
import type { CitationSources } from '../requested-conditions.js'
import type { VerificationResult } from '../types.js'
import { VerificationResultSchema } from '../verifier.js'
import { nameExamples } from './recording-model.js'

const identity = (value: string) => value

const PRODUCT_STEP = 'Find and open the product "Everyday Ceramic Mug"'
const PRODUCT_CLICK = '1. click on ref="e34" (button "Everyday Ceramic Mug") → success'
const PRODUCT_SCREEN = [
  'Current page: https://shop.example.test/shop/',
  '- dialog "Everyday Ceramic Mug" [ref=e74]',
  '  - heading "Everyday Ceramic Mug" [ref=e77]',
  '  - button "Add to bag" [ref=e80]',
].join('\n')

function element(ref: string, role: string, name: string): ElementInfo {
  return {
    ref: asRef(ref),
    role,
    name,
    nameNormalized: name.toLowerCase(),
    state: { enabled: true, focused: false, visible: true },
    labels: {},
    attributes: {},
  }
}

const PRODUCT_ELEMENTS = [
  element('e74', 'dialog', 'Everyday Ceramic Mug'),
  element('e77', 'heading', 'Everyday Ceramic Mug'),
  element('e80', 'button', 'Add to bag'),
]

function sources(parts: Partial<Record<keyof CitationSources, string>>): CitationSources {
  const part = (text?: string) => (text ? [{ text }] : [])
  return {
    'start-screen': part(parts['start-screen']),
    'final-screen': part(parts['final-screen']),
    action: part(parts.action),
    read: part(parts.read),
    carried: part(parts.carried),
  }
}

function verifierAnswer(answer: string): VerificationResult {
  return JSON.parse(answer) as VerificationResult
}

function productAnswer(
  verdict: string,
  dialogs: { name: string; account: string }[],
): string {
  return JSON.stringify({
    conditions: [
      {
        quote: PRODUCT_STEP,
        verdict,
        needs: 'none',
        controlRef: '',
        file: { name: '', match: 'none', text: '' },
        citations: [
          { source: 'action', quote: PRODUCT_CLICK },
          { source: 'final-screen', quote: '- dialog "Everyday Ceramic Mug" [ref=e74]' },
        ],
        reasoning: 'The requested product was selected and its product dialog is now open.',
      },
    ],
    dialogs: dialogs.map((dialog) => ({ ...dialog, reasoning: 'scripted' })),
    isAppError: false,
    reasoning: 'scripted',
  })
}

function judgeProduct(answer: string, extraElements: ElementInfo[] = [], extraScreen = '') {
  return judgeConditions({
    stepText: PRODUCT_STEP,
    output: verifierAnswer(answer),
    sources: sources({
      action: PRODUCT_CLICK,
      'final-screen': `${PRODUCT_SCREEN}${extraScreen}`,
    }),
    mask: identity,
    imageAttached: false,
    ending: 'completion',
    guards: {
      finalElements: [...PRODUCT_ELEMENTS, ...extraElements],
      platform: 'web',
      imageAttached: false,
    },
  })
}

describe('a dialog named by the verifier', () => {
  const AS_THE_PAGE_SHOWS_IT = 'Delete "draft"?'
  const AS_THE_TREE_PRINTS_IT = JSON.stringify(AS_THE_PAGE_SHOWS_IT).slice(1, -1)

  function judgeDialogs(
    names: string[],
    accounts: { name: string; account: string }[],
  ) {
    const step = 'Open the delete confirmation'
    const click = '1. click on ref="e9" (button "Delete") → success'
    return judgeConditions({
      stepText: step,
      output: verifierAnswer(
        JSON.stringify({
          conditions: [
            {
              quote: step,
              verdict: 'met',
              needs: 'none',
              controlRef: '',
              file: { name: '', match: 'none', text: '' },
              citations: [{ source: 'action', quote: click }],
              reasoning: 'Delete opened the confirmation dialog.',
            },
          ],
          dialogs: accounts.map((dialog) => ({ ...dialog, reasoning: 'scripted' })),
          isAppError: false,
          reasoning: 'scripted',
        }),
      ),
      sources: sources({ action: click }),
      mask: identity,
      imageAttached: false,
      ending: 'completion',
      guards: {
        finalElements: names.map((name, i) => element(`e${i + 1}`, 'dialog', name)),
        platform: 'web',
        imageAttached: false,
      },
    })
  }

  function judgeDialog(stated: string, name = AS_THE_PAGE_SHOWS_IT) {
    return judgeDialogs([name], [{ name: stated, account: 'requested' }])
  }

  function dialogsInPrompt(
    names: string[],
    platform: Platform = 'web',
    mask?: (value: string) => string,
    earlierAccounts: VerificationResult['dialogs'] = [],
  ) {
    const screen = {
      platform,
      viewport: { width: 390, height: 844 },
      scroll: { offsetX: 0, offsetY: 0, contentWidth: 390, contentHeight: 844 },
      coordSpace: 'viewport',
      timestamp: 1700000000000,
    } as const
    const before = buildScreenState({ ...screen, nodes: [{ role: 'button', name: 'Delete' }] })
    const nodes = names.map((name) => {
      if (platform === 'android') {
        return { role: 'text', name, attributes: { 'resource-id': 'android:id/alertTitle' } }
      }
      return { role: platform === 'ios' ? 'alert' : 'dialog', name }
    })
    const after = buildScreenState({ ...screen, nodes })
    const step = 'Open the delete confirmation'
    const action = { type: 'click', ref: asRef('e1') } as const
    const prompt = buildVerificationPrompt(
      step, before.state, after.state, action, false,
      undefined, undefined, undefined, undefined, undefined, mask,
    )
    const finalScreen = prompt.split('Screen AFTER action:')[1]
    const lines = [...finalScreen.matchAll(/^- (?:dialog|alert|text) "(.*)" \[ref=.*$/gm)]
    expect(lines.length).toBe(names.length)

    function judge(...stated: string[]) {
      const output = metVerification({ step })
      const quote = lines[names.length - 1][0]
      output.conditions[0].citations = [{ source: 'final-screen', quote }]
      output.dialogs = stated.map((name) => ({ name, account: 'requested', reasoning: 'scripted' }))
      output.dialogs.unshift(...earlierAccounts)
      const judged = judgeConditions({
        stepText: step,
        output,
        sources: buildVerifierCitationSources(
          before.state, after.state, action, undefined, undefined, mask,
        ),
        mask: mask ?? identity,
        imageAttached: false,
        ending: 'completion',
        guards: {
          finalElements: after.state.elements,
          platform: screen.platform,
          imageAttached: false,
        },
      })
      const { citations } = judged.evidence.conditions[0]
      expect(citations.map(({ source, found }) => ({ source, found }))).toEqual([
        { source: 'final-screen', found: true },
      ])
      expect(judged.evidence.conditions[0].verdict).toBe('met')
      return judged
    }
    return { printed: lines.map((line) => line[1]), judge }
  }

  it('masks a value the open dialog name holds only once folded', () => {
    const value = 'juniper orchard'
    const redactor = new SecretRedactor(new SecretStore({ LABEL: value }))
    const mask = (text: string) => redactor.redactString(text)
    const name = 'Delete juniper  orchard'
    const { judge } = dialogsInPrompt([name], 'web', mask)
    const requested = judge(name)
    expect(requested.evidence.openDialogs?.[0]?.account).toBe('requested')
    expect(requested.pass).toBe(true)

    const result = judge(`Delete ${mask(value)}`)
    const dialog = result.evidence.openDialogs?.[0]
    expect(dialog?.account).toBe('unaccounted')
    expect(result.pass).toBe(false)
    for (const text of [dialog?.name, result.reason]) {
      expect.soft(text?.includes(value)).toBe(false)
      expect.soft(text?.includes(mask(value))).toBe(true)
    }
  })

  function dialogInPrompt(name: string) {
    const [printed] = dialogsInPrompt([name]).printed
    if (!printed) throw new Error('Missing dialog on the final screen')
    expect(printed).not.toBe(name)
    return printed
  }

  describe.each([
    { label: 'opening marker', marker: APP_OBSERVED_DATA_OPEN },
    { label: 'closing marker', marker: APP_OBSERVED_DATA_CLOSE },
  ])('competing dialogs with the $label', ({ marker }) => {
    const { space, LF, CRLF } = nameExamples(marker)
    const redactor = new SecretRedactor(SecretStore.fromEnvContent(`LABEL=${space.declared}`))
    const mask = (value: string) => redactor.redactString(value)
    const literal = mask(space.name)
    const encoded = `Open ${encodeURIComponent(space.declared)}`

    it.each([
      { count: 1, expected: ['unaccounted', 'requested', 'unaccounted'] },
      { count: 2, expected: ['requested', 'requested', 'unaccounted'] },
      { count: 3, expected: ['requested', 'requested', 'requested'] },
    ])('assigns copied accounts among three names that mask alike (count $count)', (row) => {
      const { count, expected } = row
      const { printed, judge } = dialogsInPrompt([space.name, literal, encoded], 'web', mask)
      expect(printed.every((name) => name === literal)).toBe(true)
      const result = judge(...printed.slice(0, count))
      expect(result.evidence.openDialogs?.map(({ account }) => account)).toEqual(expected)
      expect(result.pass).toBe(count === 3)
    })

    it('folds case and spaces to find the stated name when two names mask alike', () => {
      const { printed, judge } = dialogsInPrompt([space.name, literal], 'web', mask)
      const result = judge(printed[0].toUpperCase().replaceAll(' ', '  '))
      expect(result.evidence.openDialogs?.map(({ account }) => account)).toEqual([
        'unaccounted', 'requested',
      ])
      expect(result.pass).toBe(false)
    })

    it('reserves an encoded name stated exactly when two names mask alike', () => {
      const { judge } = dialogsInPrompt([space.name, encoded], 'web', mask)
      const result = judge(encoded)
      expect(result.evidence.openDialogs?.map(({ account }) => account)).toEqual([
        'unaccounted', 'requested',
      ])
      expect(result.pass).toBe(false)
    })

    it('settles an exact name before an earlier fallback when two names mask alike', () => {
      const { judge } = dialogsInPrompt([space.name, encoded], 'web', mask, [
        { name: literal, account: 'unrelated', reasoning: 'Unrelated' },
      ])
      const result = judge(encoded)
      expect(result.evidence.openDialogs?.map(({ account }) => account)).toEqual([
        'unrelated', 'requested',
      ])
      expect(result.pass).toBe(true)
    })

    it('shares one account when two names mask alike and are equal once folded', () => {
      const empty = new SecretRedactor(SecretStore.fromEnvContent(''))
      const { judge } = dialogsInPrompt(['Open Help', 'OPEN   help'], 'web', (name) =>
        empty.redactString(name),
      )
      const result = judge('Open Help')
      expect(result.evidence.openDialogs?.map(({ account }) => account)).toEqual([
        'requested', 'requested',
      ])
      expect(result.pass).toBe(true)
    })

    for (const platform of ['web', 'android', 'ios'] as const) {
      function shownAlike(first: string) {
        const pair = dialogsInPrompt([first, CRLF.name], platform, mask)
        expect(pair.printed.every((name) => name === mask(space.name))).toBe(true)
        return pair
      }

      it(`one copied account covers the first of two masked dialogs on ${platform}`, () => {
        const { printed, judge } = shownAlike(LF.name)
        const result = judge(printed[0])
        expect(result.evidence.openDialogs?.map(({ account }) => account)).toEqual([
          'requested', 'unaccounted',
        ])
        expect(result.pass).toBe(false)
      })

      it(`two copied accounts cover two masked dialogs on ${platform}`, () => {
        const { printed, judge } = shownAlike(LF.name)
        const result = judge(...printed)
        expect(result.evidence.openDialogs?.map(({ account }) => account)).toEqual([
          'requested', 'requested',
        ])
        expect(result.pass).toBe(true)
      })

      it(`reserves a copied account for the dialog with a literal space on ${platform}`, () => {
        const { printed, judge } = shownAlike(space.name)
        const result = judge(printed[0])
        expect(result.evidence.openDialogs?.map(({ account }) => account)).toEqual([
          'requested', 'unaccounted',
        ])
        expect(result.pass).toBe(false)
      })
    }

    it('masks the open-dialog reason in the spelling it prints in after quoting', () => {
      const { name, declared } = nameExamples(marker)['only once quoted']
      const redactor = new SecretRedactor(new SecretStore({ LABEL: declared }))
      const mask = (text: string) => redactor.redactString(text)
      const { judge } = dialogsInPrompt([name], 'web', mask)
      const result = judge()
      const dialog = result.evidence.openDialogs?.[0]
      expect(dialog?.name === name).toBe(true)
      expect(dialog?.account).toBe('unaccounted')
      expect(result.pass).toBe(false)
      expect.soft(result.reason.includes(mask(declared))).toBe(true)
      expect.soft(result.reason.includes(declared)).toBe(false)
    })

    it.each(['web', 'android', 'ios'] as const)(
      'accepts the requested %s dialog by the name masked before the frame',
      (platform) => {
        const value = `orchard${marker}sprout`
        const redactor = new SecretRedactor(new SecretStore({ LABEL: value }))
        const mask = (text: string) => redactor.redactString(text)
        const name = `Confirm ${value}`
        const { printed, judge } = dialogsInPrompt([name], platform, mask)
        expect(printed[0] === mask(name)).toBe(true)
        expect(printed[0].includes(value)).toBe(false)
        const judged = judge(printed[0])
        expect(judged.evidence.openDialogs?.[0]?.account).toBe('requested')
        expect(judged.pass).toBe(true)
      },
    )

    it.each(['web', 'android', 'ios'] as const)(
      'a copied account with escaped quotes answers for one dialog by its real name on %s',
      (platform) => {
        const name = `Confirm "draft" ${marker}`
        const literal = escapeAppObservedDataMarkers(name)
        const { printed, judge } = dialogsInPrompt([name, literal], platform)
        expect(printed[1]).toBe(JSON.stringify(literal).slice(1, -1))
        const judged = judge(printed[1])
        expect(judged.evidence.openDialogs, `pass=${judged.pass}`).toEqual([
          { name, account: 'unaccounted' },
          { name: literal, account: 'requested' },
        ])
        expect(judged.pass).toBe(false)
        expect(judged.reason).toBe(
          `Unverified: open dialog ${JSON.stringify(name)} was not accounted for`,
        )
      },
    )

    it('a copied account without quotes answers for one dialog by its real name', () => {
      const name = `Confirm draft ${marker}`
      const literal = escapeAppObservedDataMarkers(name)
      const { printed, judge } = dialogsInPrompt([name, literal])
      const judged = judge(printed[1])
      expect(judged.evidence.openDialogs).toEqual([
        { name, account: 'unaccounted' },
        { name: literal, account: 'requested' },
      ])
      expect(judged.pass).toBe(false)
    })

    it('a copied account answers for one dialog when the other marker has an extra space', () => {
      const name = `Confirm ${marker}`
      const spaced = `Confirm ${marker.replace(' ', '  ')}`
      const { printed, judge } = dialogsInPrompt([spaced, name])
      expect(printed).toEqual([spaced, escapeAppObservedDataMarkers(name)])
      const judged = judge(printed[1])
      expect(judged.evidence.openDialogs, `pass=${judged.pass}`).toEqual([
        { name, account: 'unaccounted' },
        { name, account: 'requested' },
      ])
      expect(judged.pass).toBe(false)
    })

    it('each account answers for one dialog when both names print alike', () => {
      const name = `Confirm ${marker}`
      const { printed, judge } = dialogsInPrompt([name, name])
      const one = judge(printed[1])
      expect(one.evidence.openDialogs, `pass=${one.pass}`).toEqual([
        { name, account: 'requested' },
        { name, account: 'unaccounted' },
      ])
      expect(one.pass).toBe(false)
      const both = judge(...printed)
      expect(both.evidence.openDialogs).toEqual([
        { name, account: 'requested' },
        { name, account: 'requested' },
      ])
      expect(both.pass).toBe(true)
    })

    it('one literal account covers both dialogs that bear the name', () => {
      const name = `Confirm ${marker}`
      const { judge } = dialogsInPrompt([name, name])
      const judged = judge(name)
      expect(judged.evidence.openDialogs).toEqual([
        { name, account: 'requested' },
        { name, account: 'requested' },
      ])
      expect(judged.pass).toBe(true)
    })

    it('two copied accounts cover the first two of three dialogs that print alike', () => {
      const name = `Confirm ${marker}`
      const { printed, judge } = dialogsInPrompt([name, name, name])
      const judged = judge(printed[0], printed[1])
      expect(judged.evidence.openDialogs).toEqual([
        { name, account: 'requested' },
        { name, account: 'requested' },
        { name, account: 'unaccounted' },
      ])
      expect(judged.pass).toBe(false)
    })

    it('reserves a decoded name even when a literal account covers that dialog', () => {
      const name = `Confirm "draft" ${marker}`
      const literal = escapeAppObservedDataMarkers(name)
      const { printed, judge } = dialogsInPrompt([name, literal])
      const judged = judge(literal, printed[1])
      expect(judged.evidence.openDialogs).toEqual([
        { name, account: 'unaccounted' },
        { name: literal, account: 'requested' },
      ])
      expect(judged.pass).toBe(false)
    })

    it('collapses a line break inside a marker before comparing the printed name', () => {
      const name = `Confirm ${marker}`
      const { printed, judge } = dialogsInPrompt([`Confirm ${marker.replace(' ', '\n')}`])
      expect(printed[0]).toBe(escapeAppObservedDataMarkers(name))
      const judged = judge(printed[0])
      expect(judged.evidence.openDialogs).toEqual([{ name, account: 'requested' }])
      expect(judged.pass).toBe(true)
    })

    it('ignores case and extra spaces when comparing a printed name', () => {
      const name = `Confirm ${marker}`
      const { printed, judge } = dialogsInPrompt([name])
      const judged = judge(printed[0].toLowerCase().replaceAll(' ', '  '))
      expect(judged.evidence.openDialogs).toEqual([{ name, account: 'requested' }])
      expect(judged.pass).toBe(true)
    })
  })

  it('an escaped quote answers for one dialog while a literal quote covers both', () => {
    const name = AS_THE_PAGE_SHOWS_IT
    const { printed, judge } = dialogsInPrompt([name, name])
    expect(printed[0]).toBe(AS_THE_TREE_PRINTS_IT)
    const copied = judge(printed[0])
    expect(copied.evidence.openDialogs).toEqual([
      { name, account: 'requested' },
      { name, account: 'unaccounted' },
    ])
    expect(copied.pass).toBe(false)
    const literal = judge(name)
    expect(literal.evidence.openDialogs).toEqual([
      { name, account: 'requested' },
      { name, account: 'requested' },
    ])
    expect(literal.pass).toBe(true)
  })

  it.each([
    { label: 'opening marker', name: `Delete ${APP_OBSERVED_DATA_OPEN}` },
    { label: 'closing marker', name: `Delete ${APP_OBSERVED_DATA_CLOSE}` },
    { label: 'quotes and a marker', name: `Delete "draft" ${APP_OBSERVED_DATA_CLOSE}` },
  ])('accounts for a dialog named as the frame printed it ($label)', ({ name }) => {
    const judged = judgeDialog(dialogInPrompt(name), name)
    expect(judged.evidence.openDialogs).toEqual([{ name, account: 'requested' }])
    expect(judged.reason).toBe('')
    expect(judged.pass).toBe(true)
  })

  it('gives the account to the dialog literally named as the frame printed it', () => {
    const name = `Delete ${APP_OBSERVED_DATA_CLOSE}`
    const literal = dialogInPrompt(name)
    const judged = judgeDialogs([name, literal], [{ name: literal, account: 'requested' }])
    expect(judged.evidence.openDialogs).toEqual([
      { name, account: 'unaccounted' },
      { name: literal, account: 'requested' },
    ])
    expect(judged.pass).toBe(false)
  })

  it('prefers a decoded account over an earlier name as the frame printed it', () => {
    const name = `Delete "draft" ${APP_OBSERVED_DATA_CLOSE}`
    const judged = judgeDialogs([name], [
      { name: dialogInPrompt(name), account: 'requested' },
      { name: JSON.stringify(name).slice(1, -1), account: 'bears-on-condition' },
    ])
    expect(judged.evidence.openDialogs).toEqual([{ name, account: 'bears-on-condition' }])
    expect(judged.pass).toBe(false)
  })

  it('accounts for a dialog named with the original marker', () => {
    const name = `Delete ${APP_OBSERVED_DATA_OPEN}`
    const judged = judgeDialog(name, name)
    expect(judged.evidence.openDialogs).toEqual([{ name, account: 'requested' }])
    expect(judged.pass).toBe(true)
  })

  it('leaves a dialog unaccounted when another is named as the frame printed it', () => {
    const name = `Delete ${APP_OBSERVED_DATA_CLOSE}`
    const judged = judgeDialog(dialogInPrompt(`Save ${APP_OBSERVED_DATA_CLOSE}`), name)
    expect(judged.evidence.openDialogs).toEqual([{ name, account: 'unaccounted' }])
    expect(judged.reason).toContain('was not accounted for')
    expect(judged.pass).toBe(false)
  })

  it('accounts for a dialog when the verifier states its name as the tree prints it', () => {
    const judged = judgeDialog(AS_THE_TREE_PRINTS_IT)
    expect(judged.evidence.openDialogs).toEqual([
      { name: AS_THE_PAGE_SHOWS_IT, account: 'requested' },
    ])
    expect(judged.reason).toBe('')
    expect(judged.pass).toBe(true)
  })

  it('accounts for a dialog named by a bracketed number as the final screen prints it', () => {
    const name = '(\t5)'
    const printed = dialogInPrompt(name)
    expect(printed).toBe('(\\t5)')
    const judged = judgeDialog(printed, name)
    expect(judged.evidence.openDialogs).toEqual([{ name: '( 5)', account: 'requested' }])
    expect(judged.reason).toBe('')
    expect(judged.pass).toBe(true)
  })

  it('leaves named and unnamed dialogs unaccounted when the decoded key is empty', () => {
    const tab = '\\t'
    const judged = judgeDialogs(['Confirm', ''], [{ name: tab, account: 'requested' }])
    expect(judged.evidence.openDialogs).toEqual([
      { name: 'Confirm', account: 'unaccounted' },
      { name: '', account: 'unaccounted' },
    ])
    expect(judged.pass).toBe(false)
  })

  it('accounts for the same dialog by its name as the page shows it', () => {
    const judged = judgeDialog(AS_THE_PAGE_SHOWS_IT)
    expect(judged.evidence.openDialogs).toEqual([
      { name: AS_THE_PAGE_SHOWS_IT, account: 'requested' },
    ])
    expect(judged.pass).toBe(true)
  })

  it('leaves a dialog unaccounted when the verifier names another as the tree prints it', () => {
    const judged = judgeDialog('Delete \\"copy\\"?')
    expect(judged.evidence.openDialogs).toEqual([
      { name: AS_THE_PAGE_SHOWS_IT, account: 'unaccounted' },
    ])
    expect(judged.pass).toBe(false)
    expect(judged.reason).toContain('was not accounted for')
  })

  it('quotes the name in the reason for an unaccounted dialog', () => {
    const judged = judgeDialogs([AS_THE_PAGE_SHOWS_IT], [])
    expect(judged.reason).toBe(
      'Unverified: open dialog "Delete \\"draft\\"?" was not accounted for',
    )
    expect(judged.evidence.openDialogs).toEqual([
      { name: AS_THE_PAGE_SHOWS_IT, account: 'unaccounted' },
    ])
  })

  it('quotes the name in the reason for a dialog that bears on a condition', () => {
    const judged = judgeDialogs([AS_THE_PAGE_SHOWS_IT], [
      { name: AS_THE_PAGE_SHOWS_IT, account: 'bears-on-condition' },
    ])
    expect(judged.reason).toBe('Not met: open dialog "Delete \\"draft\\"?" bears on a condition')
  })

  it('describes an unaccounted dialog with no name as unnamed', () => {
    expect(judgeDialogs([''], []).reason).toBe(
      'Unverified: an unnamed open dialog was not accounted for',
    )
  })

  it('ignores case and extra spaces after decoding a name stated as the tree prints it', () => {
    const judged = judgeDialog('DELETE   \\"Draft\\"?')
    expect(judged.evidence.openDialogs).toEqual([
      { name: AS_THE_PAGE_SHOWS_IT, account: 'requested' },
    ])
    expect(judged.pass).toBe(true)
  })

  it('uses a literal account before an earlier account stated as the tree prints it', () => {
    const judged = judgeDialogs([AS_THE_PAGE_SHOWS_IT], [
      { name: AS_THE_TREE_PRINTS_IT, account: 'requested' },
      { name: AS_THE_PAGE_SHOWS_IT, account: 'bears-on-condition' },
    ])
    expect(judged.evidence.openDialogs).toEqual([
      { name: AS_THE_PAGE_SHOWS_IT, account: 'bears-on-condition' },
    ])
    expect(judged.pass).toBe(false)
  })

  it('keeps a literal path account from also covering a dialog named by its decoded text', () => {
    const path = 'C:\\temp\\new'
    const judged = judgeDialogs([path, 'C: emp ew'], [{ name: path, account: 'requested' }])
    expect(judged.evidence.openDialogs).toEqual([
      { name: path, account: 'requested' },
      { name: 'C: emp ew', account: 'unaccounted' },
    ])
    expect(judged.pass).toBe(false)
  })

  it('accounts for an unnamed dialog with the empty string or the role word', () => {
    for (const stated of ['', 'dialog']) {
      const judged = judgeDialog(stated, '')
      expect(judged.evidence.openDialogs).toEqual([{ name: '', account: 'requested' }])
      expect(judged.pass).toBe(true)
    }
  })
})

describe('an open dialog the step requested', () => {
  it('the verifier may answer that an open dialog is the state the step asked to open or see', () => {
    const answer = productAnswer('met', [{ name: 'Everyday Ceramic Mug', account: 'requested' }])
    const parsed = VerificationResultSchema.safeParse(JSON.parse(answer))
    expect(parsed.success, 'the verifier schema accepts the requested account').toBe(true)

    const tier = buildVerifierStableTier()
    expect(tier).toContain('requested when it is the state the step asks to open or see')
    expect(tier).toContain('its account (bears-on-condition, requested or unrelated)')
  })

  it('the run 4 product step passes with the product dialog it opened accounted as requested', () => {
    const judged = judgeProduct(
      productAnswer('met', [{ name: 'Everyday Ceramic Mug', account: 'requested' }]),
    )
    expect(judged.evidence.openDialogs).toEqual([
      { name: 'Everyday Ceramic Mug', account: 'requested' },
    ])
    expect(judged.reason).toBe('')
    expect(judged.pass).toBe(true)
  })

  it('a confirmation dialog that bears on a condition still blocks', () => {
    const step = 'Delete the address "12 Elm Street"'
    const click = '1. click on ref="e9" (button "Delete") → success'
    const judged = judgeConditions({
      stepText: step,
      output: verifierAnswer(
        JSON.stringify({
          conditions: [
            {
              quote: step,
              verdict: 'met',
              needs: 'none',
              controlRef: '',
              file: { name: '', match: 'none', text: '' },
              citations: [{ source: 'action', quote: click }],
              reasoning: 'Delete was clicked.',
            },
          ],
          dialogs: [
            { name: 'Delete address?', account: 'bears-on-condition', reasoning: 'scripted' },
          ],
          isAppError: false,
          reasoning: 'scripted',
        }),
      ),
      sources: sources({ action: click, 'final-screen': '- alertdialog "Delete address?" [ref=e20]' }),
      mask: identity,
      imageAttached: false,
      ending: 'completion',
      guards: {
        finalElements: [element('e20', 'alertdialog', 'Delete address?')],
        platform: 'web',
        imageAttached: false,
      },
    })
    expect(judged.pass).toBe(false)
    expect(judged.evidence.openDialogs).toEqual([
      { name: 'Delete address?', account: 'bears-on-condition' },
    ])
    expect(judged.reason).toBe('Not met: open dialog "Delete address?" bears on a condition')

    const beside = judgeProduct(
      productAnswer('met', [
        { name: 'Everyday Ceramic Mug', account: 'requested' },
        { name: 'Unsaved changes', account: 'bears-on-condition' },
      ]),
      [element('e90', 'dialog', 'Unsaved changes')],
      '\n- dialog "Unsaved changes" [ref=e90]',
    )
    expect(beside.pass).toBe(false)
    expect(beside.evidence.openDialogs).toContainEqual({
      name: 'Unsaved changes',
      account: 'bears-on-condition',
    })
    expect(beside.reason).toContain('Not met: open dialog "Unsaved changes" bears on a condition')
  })

  it('an unrelated dialog still does not block', () => {
    const step = 'Click Save'
    const judged = judgeConditions({
      stepText: step,
      output: verifierAnswer(
        JSON.stringify({
          conditions: [
            {
              quote: step,
              verdict: 'met',
              needs: 'none',
              controlRef: '',
              file: { name: '', match: 'none', text: '' },
              citations: [{ source: 'final-screen', quote: 'heading "Saved"' }],
              reasoning: 'The page says Saved.',
            },
          ],
          dialogs: [{ name: 'Cookies', account: 'unrelated', reasoning: 'a cookie banner' }],
          isAppError: false,
          reasoning: 'scripted',
        }),
      ),
      sources: sources({ 'final-screen': '- heading "Saved" [ref=e1]\n- dialog "Cookies" [ref=e2]' }),
      mask: identity,
      imageAttached: false,
      ending: 'completion',
      guards: {
        finalElements: [element('e1', 'heading', 'Saved'), element('e2', 'dialog', 'Cookies')],
        platform: 'web',
        imageAttached: false,
      },
    })
    expect(judged.evidence.openDialogs).toEqual([{ name: 'Cookies', account: 'unrelated' }])
    expect(judged.reason).toBe('')
    expect(judged.pass).toBe(true)
  })

  it('a requested dialog never rescues an unmet condition, and an unaccounted product dialog still blocks', () => {
    const notMet = judgeProduct(
      productAnswer('not-met', [{ name: 'Everyday Ceramic Mug', account: 'requested' }]),
    )
    expect(notMet.pass).toBe(false)
    expect(notMet.reason).toContain('Not met: "Find and open the product "Everyday Ceramic Mug""')

    const unaccounted = judgeProduct(productAnswer('met', []))
    expect(unaccounted.pass).toBe(false)
    expect(unaccounted.evidence.openDialogs).toEqual([
      { name: 'Everyday Ceramic Mug', account: 'unaccounted' },
    ])
    expect(unaccounted.reason).toBe(
      'Unverified: open dialog "Everyday Ceramic Mug" was not accounted for',
    )
  })
})
