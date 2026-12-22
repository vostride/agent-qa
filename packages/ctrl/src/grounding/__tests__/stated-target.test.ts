import { describe, expect, it } from 'vitest'

import { asRef } from '@vostride/agent-qa-schema'
import type { ElementInfo, ElementLabels } from '@vostride/agent-qa-schema'

import { quotedName } from '../../screen-builder.js'
import { SecretRedactor, SecretStore } from '../../secrets.js'
import { judgeStatedTarget, renderTargetMismatch } from '../stated-target.js'
import { strictMatch } from '../strict-match.js'
import type { StatedTarget, TargetMismatchInput, TargetMismatchReason } from '../stated-target.js'

interface ElementOverrides {
  value?: string
  labels?: ElementLabels
}

function element(role: string, name: string, overrides: ElementOverrides = {}): ElementInfo {
  return {
    ref: asRef('e1'),
    role,
    name,
    nameNormalized: name.toLowerCase(),
    ...(overrides.value !== undefined ? { value: overrides.value } : {}),
    state: { enabled: true, focused: false, visible: true },
    labels: overrides.labels ?? {},
    attributes: {},
  }
}

function reasons(stated: StatedTarget, observed: ElementInfo): TargetMismatchReason[] {
  const judgement = judgeStatedTarget(stated, observed, [observed])
  return judgement.verdict === 'contradicts' ? judgement.reasons : []
}

describe('a stated name from the screen', () => {
  const values = { PIN_1: 'coral stone', USER: 'fern', USER_2: 'raven' }
  const redactor = new SecretRedactor(new SecretStore(values))
  const nameAsShown = (name: string) => redactor.redactString(name)
  const order = element('button', `Order 55 ${values.PIN_1}`)
  const user = element('button', values.USER_2)
  const quoted = element('button', `Order "items" 55 ${values.PIN_1}`)

  function check(observed: ElementInfo, name: string) {
    const result = judgeStatedTarget({ name }, observed, [observed], { nameAsShown })
    return result.verdict === 'contradicts' ? result.reasons : []
  }

  it('refuses a digit borrowed from the whole name as shown', () => {
    expect(check(order, 'Order 1')).toEqual(['name-number'])
  })

  it('refuses another replacement sharing words with the whole name as shown', () => {
    expect(check(user, nameAsShown(values.USER))).toEqual(['name-no-shared-word'])
  })

  it('refuses a replacement that is only part of the whole name as shown', () => {
    expect(check(order, nameAsShown(values.PIN_1))).toEqual(['name-no-shared-word', 'name-number'])
  })

  it('keeps the trailing number when comparing the whole name as shown', () => {
    expect(check(element('button', 'Order 55'), 'Order 1')).toEqual(['name-number'])
  })

  it('checks role and row even for the whole name as shown', () => {
    const row = { ...element('row', 'Order 3'), ref: asRef('e2') }
    const observed = { ...user, hierarchy: { parentRef: row.ref } }
    const stated = { role: 'textbox', name: nameAsShown(user.name), row: 'Order 4' }
    const result = judgeStatedTarget(stated, observed, [row, observed], { nameAsShown })
    expect(result.verdict === 'contradicts' && result.reasons).toEqual(
      expect.arrayContaining(['role-kind', 'row']),
    )
  })

  it('needs a display function to recognise the whole name as shown', () => {
    expect(reasons({ name: nameAsShown(order.name) }, order)).toEqual(['name-number'])
    expect(reasons({ name: nameAsShown(user.name) }, user)).toEqual(['name-no-shared-word'])
    const escaped = quotedName(nameAsShown(quoted.name)).slice(1, -1)
    expect(reasons({ name: escaped }, quoted)).toEqual(['name-number'])
  })

  it('accepts the whole name as shown when the replacement adds a digit', () => {
    expect(check(order, nameAsShown(order.name))).toEqual([])
  })

  it('accepts the whole name as shown when it is just a replacement', () => {
    expect(check(user, nameAsShown(user.name))).toEqual([])
  })

  it('decodes the whole name as shown with escaped quotes in the tree', () => {
    expect(check(quoted, quotedName(nameAsShown(quoted.name)).slice(1, -1))).toEqual([])
  })

  it('collapses line breaks before showing the name and folds the whole name as shown', () => {
    const split = element('button', `Order 55 ${values.PIN_1.replace(' ', '\n')}`)
    const stated = nameAsShown(order.name).toUpperCase().replace(' ', '  ')
    expect(check(split, stated)).toEqual([])
  })
})

describe('judgeStatedTarget', () => {
  it.each([
    ['the tab escape', '\\t'],
    ['an escaped exclamation mark', '\\u0021'],
  ])('keeps the mismatch when %s decodes to nothing comparable', (_, name) => {
    const observed = element('button', 'Continue')
    expect(reasons({ role: 'button', name }, observed)).toEqual(['name-no-shared-word'])
  })

  it.each([
    ['parentheses', '(\\t5)'],
    ['square brackets', '[\\t5]'],
  ])('keeps the mismatch for a number in %s when the decoded key is empty', (_, name) => {
    const observed = element('button', 'Delete 5')
    expect(reasons({ role: 'button', name }, observed)).toEqual(['name-no-shared-word'])
  })

  it.each([
    ['another digit in the badge', '(\\t6)'],
    ['a literal t before the digit', '(t5)'],
    ['an escaped exclamation mark', '\\u0021'],
  ])('keeps the mismatch with Delete 5 for %s', (_, name) => {
    const observed = element('button', 'Delete 5')
    expect(reasons({ role: 'button', name }, observed)).toEqual(['name-no-shared-word'])
  })

  it.each(['\\t5', '5'])('agrees with the shared digit in %s outside a badge', (name) => {
    const observed = element('button', 'Delete 5')
    expect(reasons({ role: 'button', name }, observed)).toEqual([])
  })

  it('agrees with a name starting with a tab stated as the tree prints it', () => {
    const observed = element('button', '\tOK')
    expect(judgeStatedTarget({ name: '\\tOK' }, observed, [observed])).toEqual({
      verdict: 'agrees',
      rowStated: false,
      rowKnown: false,
    })
  })

  it('agrees with a button name stated as the caller showed it', () => {
    const nameAsShown = (name: string) => name.replaceAll('<end>', '<end, shown>')
    const observed = element('button', '<end>')
    const stated = { role: 'button', name: nameAsShown(observed.name) }
    expect(judgeStatedTarget(stated, observed, [observed])).toEqual({
      verdict: 'agrees',
      rowStated: false,
      rowKnown: false,
    })
  })

  it('keeps the original name reasons when the decoded name still contradicts', () => {
    expect(reasons({ name: '\\tCancel' }, element('button', 'OK'))).toEqual([
      'name-no-shared-word',
    ])
    expect(reasons({ name: '\\tOrder 4' }, element('button', 'Order 3'))).toEqual([
      'name-no-shared-word',
      'name-number',
    ])
  })

  it('keeps the role and row contradictions for a name stated as the tree prints it', () => {
    const row = { ...element('row', 'Order 3'), ref: asRef('e2') }
    const observed = { ...element('button', '\tOK'), hierarchy: { parentRef: row.ref } }
    const stated = { role: 'textbox', name: '\\tOK', row: 'Order 4' }
    expect(judgeStatedTarget(stated, observed, [row, observed])).toEqual({
      verdict: 'contradicts',
      reasons: ['role-kind', 'row'],
      rowStated: true,
      observedRow: 'Order 3 OK',
    })
  })

  it('button vs textbox is a role-kind contradiction', () => {
    expect(reasons({ role: 'button', name: 'Submit' }, element('textbox', ''))).toEqual([
      'role-kind',
    ])
  })

  it('button vs link agrees (both press)', () => {
    expect(reasons({ role: 'button', name: 'Help' }, element('link', 'Help'))).toEqual([])
  })

  it('a stated button agrees with an observed text or cell', () => {
    expect(reasons({ role: 'button', name: 'Pay' }, element('text', 'Pay'))).toEqual([])
    expect(reasons({ role: 'button', name: 'Pay' }, element('cell', 'Pay'))).toEqual([])
  })

  it('a stated target with no role never contradicts on role', () => {
    expect(reasons({ name: 'Email' }, element('textbox', 'Email'))).toEqual([])
    expect(reasons({ name: 'Email' }, element('button', 'Email'))).toEqual([])
  })

  it('"Log in" vs "Sign in" agrees', () => {
    expect(reasons({ role: 'button', name: 'Log in' }, element('button', 'Sign in'))).toEqual([])
  })

  it('"Delete" vs "Save" shares no word', () => {
    expect(reasons({ role: 'button', name: 'Delete' }, element('button', 'Save'))).toEqual([
      'name-no-shared-word',
    ])
  })

  it('an unnamed textbox stated "Email" agrees', () => {
    expect(reasons({ role: 'textbox', name: 'Email' }, element('textbox', ''))).toEqual([])
  })

  it('the value, aria-label, placeholder and title are observed words; the test id is not', () => {
    const stated = { role: 'textbox', name: 'Email' }
    const login = (overrides: ElementOverrides) =>
      reasons(stated, element('textbox', 'Login', overrides))
    expect(login({ value: 'email' })).toEqual([])
    expect(login({ labels: { ariaLabel: 'Email' } })).toEqual([])
    expect(login({ labels: { placeholder: 'Email' } })).toEqual([])
    expect(login({ labels: { title: 'Email' } })).toEqual([])
    expect(login({ labels: { testId: 'email' } })).toEqual(['name-no-shared-word'])
  })

  it('asked to leave the value out, a value starts no name check', () => {
    const field = element('textbox', '', { value: 'alice@example.test' })
    const stated = { role: 'textbox', name: 'Shipping notes' }
    expect(judgeStatedTarget(stated, field, [field], { readValue: false })).toEqual({
      verdict: 'agrees',
      rowStated: false,
      rowKnown: false,
    })
  })

  it('asked to leave the value out, a word shared only with the value proves nothing', () => {
    const field = element('textbox', 'Login', { value: 'email' })
    const judgement = judgeStatedTarget({ role: 'textbox', name: 'Email' }, field, [field], {
      readValue: false,
    })
    expect(judgement).toMatchObject({ verdict: 'contradicts', reasons: ['name-no-shared-word'] })
  })

  it('by default the value is read, as before', () => {
    const field = element('textbox', '', { value: 'alice@example.test' })
    const stated = { role: 'textbox', name: 'Shipping notes' }
    expect(judgeStatedTarget(stated, field, [field])).toMatchObject({
      verdict: 'contradicts',
      reasons: ['name-no-shared-word'],
    })
    expect(judgeStatedTarget(stated, field, [field], { readValue: true })).toMatchObject({
      verdict: 'contradicts',
      reasons: ['name-no-shared-word'],
    })
  })

  it('a masked value proves no mismatch, and role, number and row still contradict', () => {
    const masked = { value: 'card [secret:CARD_NUMBER]' }
    expect(reasons({ role: 'textbox', name: 'Shipping notes' }, element('textbox', '', masked)))
      .toEqual([])
    expect(reasons({ role: 'textbox', name: 'Shipping' }, element('textbox', 'Card', masked)))
      .toEqual([])
    expect(reasons({ role: 'button', name: 'Card' }, element('textbox', 'Card', masked))).toEqual([
      'role-kind',
    ])
    expect(
      reasons({ role: 'textbox', name: 'Card 2' }, element('textbox', 'Card 1', masked)),
    ).toEqual(['name-number'])
    const row: ElementInfo = { ...element('row', 'Order 946'), ref: asRef('r1') }
    const field: ElementInfo = {
      ...element('textbox', '', masked),
      ref: asRef('f1'),
      hierarchy: { parentRef: asRef('r1') },
    }
    const stated = { role: 'textbox', name: 'Shipping notes', row: 'Order 947' }
    expect(judgeStatedTarget(stated, field, [row, field])).toMatchObject({
      verdict: 'contradicts',
      reasons: ['row'],
    })
  })

  it('"Invoice 947" vs "Invoice 946" is a name-number contradiction', () => {
    expect(reasons({ role: 'link', name: 'Invoice 947' }, element('link', 'Invoice 946'))).toEqual([
      'name-number',
    ])
  })

  it('"Invoice 947" vs "Invoice 947" agrees', () => {
    const observed = element('link', 'Invoice 947')
    expect(reasons({ role: 'link', name: 'Invoice 947' }, observed)).toEqual([])
  })

  it('"Cart" vs "Cart (3)" agrees (only one side has a number)', () => {
    expect(reasons({ role: 'button', name: 'Cart' }, element('button', 'Cart (3)'))).toEqual([])
  })

  it('"Invoice 947" vs "Invoice 947 due `2026-10-31`" agrees (every stated number is observed)', () => {
    const observed = element('link', 'Invoice 947 due 2026-10-31')
    expect(reasons({ role: 'link', name: 'Invoice 947' }, observed)).toEqual([])
  })

  it('"Pay $1234.50" vs "Pay $1,234.50" agrees (a thousands separator is ignored)', () => {
    expect(
      reasons({ role: 'button', name: 'Pay $1234.50' }, element('button', 'Pay $1,234.50')),
    ).toEqual([])
    expect(
      reasons({ role: 'button', name: 'Pay $1234.50' }, element('button', 'Pay $1，234.50')),
    ).toEqual([])
  })

  it('"Pay $1,234.50" vs "Pay $1,235.50" is a name-number contradiction', () => {
    expect(
      reasons({ role: 'button', name: 'Pay $1,234.50' }, element('button', 'Pay $1,235.50')),
    ).toEqual(['name-number'])
  })

  it('"Rows 1,2" vs "Rows 12" is a name-number contradiction (only a thousands separator is ignored)', () => {
    expect(reasons({ role: 'button', name: 'Rows 1,2' }, element('button', 'Rows 12'))).toEqual([
      'name-number',
    ])
  })

  // A digit group is one number to the shared-word rule too.
  it('"1234" vs "1,234" agrees (a digit group is one number)', () => {
    expect(reasons({ role: 'button', name: '1234' }, element('button', '1,234'))).toEqual([])
  })

  it('"1,234" vs "1234" agrees', () => {
    expect(reasons({ role: 'button', name: '1,234' }, element('button', '1234'))).toEqual([])
  })

  it('"1234" vs "1 234" with a narrow no-break space agrees', () => {
    expect(reasons({ role: 'button', name: '1234' }, element('button', '1\u202F234'))).toEqual([])
  })

  it('"1234" vs "1 234" with a no-break space agrees', () => {
    expect(reasons({ role: 'button', name: '1234' }, element('button', '1\u00A0234'))).toEqual([])
  })

  it('"Weight 1.234" vs "Weight 1234" is a name-number contradiction (a dot is never a separator)', () => {
    expect(
      reasons({ role: 'button', name: 'Weight 1.234' }, element('button', 'Weight 1234')),
    ).toEqual(['name-number'])
  })

  it('a full-width "Ｓｕｂｍｉｔ" agrees with "Submit"', () => {
    const observed = element('button', 'Submit')
    expect(reasons({ role: 'button', name: 'Ｓｕｂｍｉｔ' }, observed)).toEqual([])
  })

  it('"SUBMIT" agrees with "Submit"', () => {
    expect(reasons({ role: 'button', name: 'SUBMIT' }, element('button', 'Submit'))).toEqual([])
  })

  it('an agreeing judgement reports whether a row was stated', () => {
    const observed = element('button', 'Edit label')
    const unrowed = judgeStatedTarget({ role: 'button', name: 'Edit label' }, observed, [observed])
    expect(unrowed).toEqual({ verdict: 'agrees', rowStated: false, rowKnown: false })
    const rowed = { role: 'button', name: 'Edit label', row: '7 Elm Street' }
    expect(judgeStatedTarget(rowed, observed, [observed])).toMatchObject({
      verdict: 'agrees',
      rowStated: true,
    })
  })

  it('scrubs each name and row after collapsing it and before it is cut', () => {
    const value = 'pebble violet'
    const redactor = new SecretRedactor(new SecretStore({ LABEL: value }))
    const scrub = (text: string) => redactor.redactString(text)
    const name = `${'x'.repeat(71)} pebble\nviolet`
    const input: TargetMismatchInput = {
      lane: 'ref',
      ref: 'e1',
      stated: { role: 'textbox', name, row: name },
      observed: { role: 'button', name, row: name },
      reasons: ['role-kind'],
    }
    expect(renderTargetMismatch(input).includes('pebble')).toBe(true)
    const line = renderTargetMismatch(input, scrub)
    expect(line.includes('pebble')).toBe(false)
    const quoted = quotedName(`${scrub(name.replace('\n', ' ')).slice(0, 80)}…`)
    expect(line.includes(`button ${quoted} in row ${quoted}`)).toBe(true)
    expect(line.includes(`textbox ${quoted} in row ${quoted}`)).toBe(true)
  })

  it('renderTargetMismatch names both identities on one line', () => {
    const line = renderTargetMismatch({
      lane: 'ref',
      ref: 'e4',
      stated: { role: 'button', name: 'Submit' },
      observed: { role: 'textbox', name: 'First\nSecond' },
      reasons: ['role-kind'],
    })
    expect(line.startsWith('target-mismatch: ')).toBe(true)
    expect(line).toContain('"Submit"')
    expect(line).toContain('"First Second"')
    expect(line).toContain('button')
    expect(line).toContain('textbox')
    expect(line).not.toContain('\n')
  })

  it('renderTargetMismatch escapes line separators and quotes after capping names and rows', () => {
    const observed = 'A\u2028B\u2029C\u0085D"' + 'x'.repeat(73)
    const line = renderTargetMismatch({
      lane: 'ref',
      ref: 'e4',
      stated: { role: 'button', name: '\\tCancel' },
      observed: { role: 'button', name: observed, row: observed },
      reasons: ['name-no-shared-word'],
    })

    const quoted = '"A\\u2028B\\u2029C\\u0085D\\"' + 'x'.repeat(72) + '…"'
    expect(line).toContain('button ' + quoted + ' in row ' + quoted)
    expect(line).toContain('the stated target is button "\\\\tCancel"')
  })

  it('renderTargetMismatch caps each name at 80 characters', () => {
    const line = renderTargetMismatch({
      lane: 'ref',
      ref: 'e4',
      stated: { role: 'button', name: 'x'.repeat(200) },
      observed: { role: 'button', name: 'Save' },
      reasons: ['name-no-shared-word'],
    })
    expect(line).toContain(`"${'x'.repeat(80)}…"`)
    expect(line).not.toContain('x'.repeat(81))
  })

  // A leaf's row carries every enclosing treeitem's own line.
  it('leaves with one name under different grandparents are told apart', () => {
    const treeitem = (ref: string, name: string, parentRef?: string): ElementInfo => ({
      ...element('treeitem', name),
      ref: asRef(ref),
      ...(parentRef !== undefined ? { hierarchy: { parentRef: asRef(parentRef) } } : {}),
    })
    const elements = [
      treeitem('e1', 'Invoices'),
      treeitem('e2', '2025', 'e1'),
      treeitem('e3', 'Q1', 'e2'),
      treeitem('e4', 'Receipts'),
      treeitem('e5', '2025', 'e4'),
      treeitem('e6', 'Q1', 'e5'),
    ]
    const [invoicesQ1, receiptsQ1] = [elements[2], elements[5]]

    expect(strictMatch({ role: 'treeitem', name: 'Q1', row: 'Receipts 2025' }, elements)).toEqual({
      kind: 'resolved',
      ref: receiptsQ1.ref,
    })
    expect(strictMatch({ role: 'treeitem', name: 'Q1', row: 'Invoices 2025' }, elements)).toEqual({
      kind: 'resolved',
      ref: invoicesQ1.ref,
    })
    const stated = { role: 'treeitem', name: 'Q1', row: 'Receipts' }
    expect(judgeStatedTarget(stated, invoicesQ1, elements)).toMatchObject({
      verdict: 'contradicts',
      reasons: ['row'],
    })
    expect(judgeStatedTarget(stated, receiptsQ1, elements)).toMatchObject({
      verdict: 'agrees',
      rowStated: true,
      rowKnown: true,
    })
  })

  // A comma run agrees under its grouped or its list reading.
  it('a stated order inside a comma list of orders agrees', () => {
    expect(reasons({ role: 'link', name: 'Order 947' }, element('link', 'Orders 947,948'))).toEqual(
      [],
    )
    const track = (rowName: string) => {
      const row: ElementInfo = { ...element('row', rowName), ref: asRef('r1') }
      const button: ElementInfo = {
        ...element('button', 'Track'),
        ref: asRef('b1'),
        hierarchy: { parentRef: asRef('r1') },
      }
      return judgeStatedTarget(
        { role: 'button', name: 'Track', row: 'Order 947' },
        button,
        [row, button],
      )
    }
    expect(track('Orders 947,948')).toMatchObject({
      verdict: 'agrees',
      rowStated: true,
      rowKnown: true,
    })
    expect(track('Orders 946,948')).toMatchObject({ verdict: 'contradicts', reasons: ['row'] })
  })

  it('a lakh-grouped number agrees with its plain spelling', () => {
    expect(
      reasons({ role: 'button', name: 'Pay 100000' }, element('button', 'Pay 1,00,000')),
    ).toEqual([])
    expect(
      reasons({ role: 'button', name: 'Pay 1,00,000' }, element('button', 'Pay 100000')),
    ).toEqual([])
    expect(
      reasons({ role: 'button', name: 'Pay 1,00,000' }, element('button', 'Pay 1,00,001')),
    ).toEqual(['name-number'])
  })
})
