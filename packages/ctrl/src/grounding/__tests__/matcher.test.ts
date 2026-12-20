import { describe, expect, it } from 'vitest'

import { asRef, normalizeAccessibleName } from '@vostride/agent-qa-schema'
import type { ElementInfo, Ref } from '@vostride/agent-qa-schema'

import { matchDescriptor } from '../matcher.js'
import type { DescriptorInput, DescriptorMatchInput, MatchResult } from '../matcher.js'

interface ElementOverrides {
  name?: string
  nameNormalized?: string
  parentRef?: string
}

function element(ref: string, role: string, nameNormalized: string, overrides: ElementOverrides = {}): ElementInfo {
  const el: ElementInfo = {
    ref: asRef(ref),
    role,
    name: overrides.name ?? nameNormalized,
    nameNormalized: overrides.nameNormalized ?? nameNormalized,
    state: { enabled: true, focused: false, visible: true },
    labels: {},
    attributes: {},
  }
  if (overrides.parentRef !== undefined) el.hierarchy = { parentRef: asRef(overrides.parentRef) }
  return el
}

function match(input: DescriptorMatchInput): MatchResult {
  return matchDescriptor(input)
}

// A descriptor that still carries a stray position field, as an old handoff or a planner might.
function withPosition(descriptor: DescriptorInput, ordinal: number): DescriptorInput {
  return { ...descriptor, ordinal } as DescriptorInput
}

describe('matchDescriptor — precedence ladder', () => {
  it('rung 1: role+nameNormalized exact wins over a nameNormalized-only match and a substring match', () => {
    const elements = [
      element('e1', 'link', 'save changes'), // nameNormalized-only (role differs)
      element('e2', 'button', 'save changes now'), // substring only
      element('e3', 'button', 'save changes'), // exact role+nameNormalized — the winner
    ]

    const result = match({ descriptor: { role: 'button', nameNormalized: 'save changes' }, elements })

    expect(result).toEqual<MatchResult>({ kind: 'resolved', ref: elements[2].ref! })
  })

  it('rung 2: nameNormalized exact (role differs) rescues a role-drifted element when rung 1 is empty', () => {
    const elements = [
      element('e1', 'link', 'checkout'), // role drifted from the stored 'button'
      element('e2', 'button', 'help'),
    ]

    const result = match({ descriptor: { role: 'button', nameNormalized: 'checkout' }, elements })

    expect(result).toEqual<MatchResult>({ kind: 'resolved', ref: elements[0].ref! })
  })

  it('rung 3: normalized-substring rescues benign name drift when rungs 1-2 are empty', () => {
    const elements = [
      element('e1', 'button', 'save changes'), // live name drifted longer than the stored 'save'
      element('e2', 'link', 'help'),
    ]

    const result = match({ descriptor: { role: 'button', nameNormalized: 'save' }, elements })

    expect(result).toEqual<MatchResult>({ kind: 'resolved', ref: elements[0].ref! })
  })
})

describe('matchDescriptor — an ordinal is never read', () => {
  // No position selects; a stray ordinal is never read.
  it('an ordinal selects nothing: identical survivors stay ambiguous at every position', () => {
    const elements = [
      element('e1', 'button', 'add'),
      element('e2', 'button', 'add'),
      element('e3', 'button', 'add'),
    ]
    const add = { role: 'button', nameNormalized: 'add' }
    const all = elements.map((el) => el.ref!)

    expect(match({ descriptor: withPosition(add, 0), elements }))
      .toEqual<MatchResult>({ kind: 'ambiguous', candidates: all, count: 3 })
    expect(match({ descriptor: withPosition(add, 2), elements }))
      .toEqual<MatchResult>({ kind: 'ambiguous', candidates: all, count: 3 })
  })

  it('an ordinal beyond the surviving set leaves the survivors ambiguous, never clamped to the last', () => {
    const elements = [
      element('e1', 'button', 'add'),
      element('e2', 'button', 'add'),
    ]

    const add = { role: 'button', nameNormalized: 'add' }

    const result = match({ descriptor: withPosition(add, 5), elements })

    expect(result).toEqual<MatchResult>({
      kind: 'ambiguous',
      candidates: [elements[0].ref!, elements[1].ref!],
      count: 2,
    })
  })
})

describe('matchDescriptor — ambiguity never picks (a security property)', () => {
  it('two survivors after the ladder and no ordinal ⇒ ambiguous with candidate refs, never a pick', () => {
    const elements = [
      element('e1', 'button', 'add'),
      element('e2', 'button', 'add'),
    ]

    const result = match({ descriptor: { role: 'button', nameNormalized: 'add' }, elements })

    expect(result.kind).toBe('ambiguous')
    if (result.kind !== 'ambiguous') throw new Error('expected ambiguous')
    expect(result.candidates).toEqual<Ref[]>([elements[0].ref!, elements[1].ref!])
  })
})

describe('matchDescriptor — descriptor rejections', () => {
  it('a descriptor with no name is rejected with reason name-missing', () => {
    const elements = [element('e1', 'button', 'save')]

    const result = match({ descriptor: { role: 'button' }, elements })

    expect(result).toEqual<MatchResult>({ kind: 'rejected', reason: 'name-missing' })
  })

  it('a descriptor carrying `near` is rejected with reason near-unsupported (backstop)', () => {
    const elements = [element('e1', 'button', 'save')]

    const result = match({
      descriptor: { role: 'button', nameNormalized: 'save', near: { nameNormalized: 'email' } },
      elements,
    })

    expect(result).toEqual<MatchResult>({ kind: 'rejected', reason: 'near-unsupported' })
  })
})

describe('matchDescriptor — normalize exactly once', () => {
  it('normalizes a raw `name` once and passes a pre-normalized `nameNormalized` through untouched', () => {
    // Raw name normalizes (whitespace-collapse + casefold) to 'save'.
    const savers = [element('e1', 'button', 'save')]
    expect(match({ descriptor: { role: 'button', name: '  Save  ' }, elements: savers }))
      .toEqual<MatchResult>({ kind: 'resolved', ref: savers[0].ref! })

    // A pre-normalized nameNormalized that legitimately retains a trailing digit must NOT
    // be re-normalized (which would strip ' 2' → 'page' and fail to match the element).
    const pages = [
      element('e2', 'link', 'page 2', { name: 'Page 2' }),
      element('e3', 'link', 'page'),
    ]
    expect(match({ descriptor: { role: 'link', nameNormalized: 'page 2' }, elements: pages }))
      .toEqual<MatchResult>({ kind: 'resolved', ref: pages[0].ref! })
  })
})

describe('matchDescriptor — stated names', () => {
  const AS_THE_PAGE_SHOWS_IT = 'C:\\temp\\new'
  const AS_THE_TREE_PRINTS_IT = JSON.stringify(AS_THE_PAGE_SHOWS_IT).slice(1, -1)

  function button(ref: string, name: string): ElementInfo {
    return element(ref, 'button', normalizeAccessibleName(name), { name })
  }

  it('resolves a path as the page shows it and as the tree prints it', () => {
    const elements = [button('e1', AS_THE_PAGE_SHOWS_IT)]
    for (const name of [AS_THE_PAGE_SHOWS_IT, AS_THE_TREE_PRINTS_IT]) {
      expect(match({ descriptor: { role: 'button', name }, elements })).toEqual<MatchResult>({
        kind: 'resolved',
        ref: asRef('e1'),
      })
    }
  })

  it('prefers the literal path when a second button has the name it decodes to', () => {
    const elements = [button('e1', AS_THE_PAGE_SHOWS_IT), button('e2', 'C:\temp\new')]
    const descriptor = { role: 'button', name: AS_THE_PAGE_SHOWS_IT }
    expect(match({ descriptor, elements })).toEqual<MatchResult>({
      kind: 'resolved',
      ref: asRef('e1'),
    })
  })

  it('resolves a name with a quote and a fake ref as the tree prints it', () => {
    const name = 'Pay" [ref=e9] [disabled]'
    const elements = [button('e1', name), button('e9', 'Cancel')]
    const descriptor = { role: 'button', name: JSON.stringify(name).slice(1, -1) }
    expect(match({ descriptor, elements })).toEqual<MatchResult>({
      kind: 'resolved',
      ref: asRef('e1'),
    })
  })

  it('takes a pre-normalized key literally even with a raw name alongside it', () => {
    const elements = [button('e1', AS_THE_PAGE_SHOWS_IT)]
    const descriptor = {
      name: AS_THE_TREE_PRINTS_IT,
      nameNormalized: normalizeAccessibleName(AS_THE_TREE_PRINTS_IT),
    }
    expect(match({ descriptor, elements })).toEqual<MatchResult>({ kind: 'no-match' })
  })

  it('returns no match when the decoded name also misses', () => {
    const descriptor = { name: AS_THE_TREE_PRINTS_IT }
    const elements = [button('e1', 'Cancel')]
    expect(match({ descriptor, elements })).toEqual<MatchResult>({ kind: 'no-match' })
  })

  it('matches neither a named nor an unnamed button when the name decodes to nothing', () => {
    const descriptor = { role: 'button', name: '\\t' }
    const named = button('e1', 'Continue')
    for (const elements of [[named], [named, button('e2', '')]]) {
      expect(match({ descriptor, elements })).toEqual<MatchResult>({ kind: 'no-match' })
    }
  })

  it.each([
    ['parentheses', '(\\t5)'],
    ['square brackets', '[\\t5]'],
  ])('matches no button for a number in %s when the decoded key is empty', (_, name) => {
    const descriptor = { role: 'button', name }
    const elements = [button('e1', 'Delete 5')]
    const nameAsShown = (text: string) => text.replace('Delete 5', '(5)')
    expect(match({ descriptor, elements })).toEqual<MatchResult>({ kind: 'no-match' })
    expect(match({ descriptor, elements, nameAsShown })).toEqual<MatchResult>({ kind: 'no-match' })
  })

  it('matches no named button when white space leaves nothing to compare', () => {
    const descriptor = { role: 'button', name: '   ' }
    const elements = [button('e1', 'Continue'), button('e2', 'Cancel')]
    expect(match({ descriptor, elements })).toEqual<MatchResult>({ kind: 'no-match' })
  })

  it('resolves a name stated empty to the unnamed button', () => {
    const elements = [button('e1', 'Continue'), button('e2', '')]
    for (const descriptor of [{ role: 'button', name: '' }, { name: '' }]) {
      expect(match({ descriptor, elements })).toEqual<MatchResult>({
        kind: 'resolved',
        ref: asRef('e2'),
      })
    }
  })

  it('resolves a tab between words when the name states its escape', () => {
    const descriptor = { role: 'button', name: 'Save\\tchanges' }
    const elements = [button('e1', 'Save\tchanges')]
    expect(match({ descriptor, elements })).toEqual<MatchResult>({
      kind: 'resolved',
      ref: asRef('e1'),
    })
  })

  it('keeps both candidates when a name as the tree prints it matches two buttons', () => {
    const descriptor = { name: AS_THE_TREE_PRINTS_IT }
    const elements = [button('e1', AS_THE_PAGE_SHOWS_IT), button('e2', AS_THE_PAGE_SHOWS_IT)]
    expect(match({ descriptor, elements })).toEqual<MatchResult>({
      kind: 'ambiguous',
      candidates: [asRef('e1'), asRef('e2')],
      count: 2,
    })
  })

  it('prefers a literal name over another name as the caller showed it', () => {
    const nameAsShown = (name: string) => name.replaceAll('<end>', '<end, shown>')
    const elements = [button('e1', 'Pay <end>'), button('e2', 'Pay <end, shown>')]
    const descriptor = { role: 'button', name: 'Pay <end, shown>' }
    expect(match({ descriptor, elements, nameAsShown })).toEqual<MatchResult>({
      kind: 'resolved',
      ref: asRef('e2'),
    })
  })

  it('keeps both refs when two buttons match a name as the caller showed it', () => {
    const nameAsShown = (name: string) => name.replaceAll('<end>', '<end, shown>')
    const elements = [button('e1', 'Pay <end>'), button('e2', 'Pay <end>')]
    const descriptor = { role: 'button', name: 'Pay <end, shown>' }
    expect(match({ descriptor, elements, nameAsShown })).toEqual<MatchResult>({
      kind: 'ambiguous',
      candidates: [asRef('e1'), asRef('e2')],
      count: 2,
    })
  })

  it('accepts plain and escaped quotes in a name as the caller showed it', () => {
    const nameAsShown = (name: string) => name.replaceAll('<end>', '<end, shown>')
    const elements = [button('e1', 'Pay "now" <end>')]
    const shown = 'Pay "now" <end, shown>'
    for (const name of [shown, JSON.stringify(shown).slice(1, -1)]) {
      const descriptor = { role: 'button', name }
      expect(match({ descriptor, elements, nameAsShown })).toEqual<MatchResult>({
        kind: 'resolved',
        ref: asRef('e1'),
      })
    }
  })

  it('collapses line breaks before comparing a name as the caller showed it', () => {
    const nameAsShown = (name: string) => name.replaceAll('Save changes', 'Save edits')
    const elements = [button('e1', 'Save\nchanges')]
    const descriptor = { role: 'button', name: 'Save edits' }
    expect(match({ descriptor, elements, nameAsShown })).toEqual<MatchResult>({
      kind: 'resolved',
      ref: asRef('e1'),
    })
  })

  it('preserves extra spaces before matching a name as the caller showed it', () => {
    const nameAsShown = (name: string) => name.replaceAll('<late fee>', '<surcharge>')
    const elements = [button('e1', 'Pay <late  fee>'), button('e2', 'Pay <late fee>')]
    const descriptor = { role: 'button', name: nameAsShown(elements[1].name) }
    expect(match({ descriptor, elements, nameAsShown })).toEqual<MatchResult>({
      kind: 'resolved',
      ref: asRef('e2'),
    })
  })

  it('takes a pre-normalized key literally even for a name as the caller showed it', () => {
    const nameAsShown = (name: string) => name.replaceAll('<end>', '<end, shown>')
    const elements = [button('e1', 'Pay <end>')]
    const name = 'Pay <end, shown>'
    const nameNormalized = normalizeAccessibleName(name)
    for (const descriptor of [{ nameNormalized }, { name, nameNormalized }]) {
      expect(match({ descriptor, elements, nameAsShown })).toEqual<MatchResult>({
        kind: 'no-match',
      })
    }
  })

  it('keeps white space alone from matching a name as the caller showed it', () => {
    const nameAsShown = (name: string) => name.replaceAll('<end>', '<end, shown>')
    const elements = [button('e1', 'Pay <end>')]
    const descriptor = { role: 'button', name: '   ' }
    expect(match({ descriptor, elements, nameAsShown })).toEqual<MatchResult>({ kind: 'no-match' })
  })
})

describe('matchDescriptor — prior-ElementInfo hierarchy disambiguation', () => {
  it('resolves an otherwise-ambiguous set by structural parent chain, not raw parentRef equality', () => {
    // Fresh observation: two identical 'submit' buttons under structurally-different forms.
    const freshParentCheckout = element('e20', 'form', 'checkout')
    const freshParentNewsletter = element('e21', 'form', 'newsletter')
    const elements = [
      freshParentCheckout,
      freshParentNewsletter,
      element('e10', 'button', 'submit', { parentRef: 'e20' }), // under checkout
      element('e11', 'button', 'submit', { parentRef: 'e21' }), // under newsletter
    ]

    // Prior observation: the failed target sat under a form 'checkout' — refs differ
    // across observations (e2/e5), so only structural role+nameNormalized can match.
    const priorTarget = element('e5', 'button', 'submit', { parentRef: 'e2' })
    const priorElements = [element('e2', 'form', 'checkout'), priorTarget]

    const result = match({
      descriptor: { role: 'button', nameNormalized: 'submit' },
      elements,
      prior: { target: priorTarget, elements: priorElements },
    })

    expect(result).toEqual<MatchResult>({ kind: 'resolved', ref: asRef('e10') })
  })

  it("joins an ancestor's role and name with a single NUL, so only a NUL inside one of them can make two different parents the same link", () => {
    function matchUnder(
      priorParent: readonly [string, string],
      candidateParent: readonly [string, string],
    ): MatchResult {
      const elements = [
        element('e20', candidateParent[0], candidateParent[1]),
        element('e21', 'region', 'unrelated'),
        element('e10', 'button', 'submit', { parentRef: 'e20' }),
        element('e11', 'button', 'submit', { parentRef: 'e21' }),
      ]
      const priorTarget = element('e5', 'button', 'submit', { parentRef: 'e2' })
      const priorElements = [element('e2', priorParent[0], priorParent[1]), priorTarget]

      return match({
        descriptor: { role: 'button', nameNormalized: 'submit' },
        elements,
        prior: { target: priorTarget, elements: priorElements },
      })
    }
    const both: MatchResult = {
      kind: 'ambiguous',
      candidates: [asRef('e10'), asRef('e11')],
      count: 2,
    }

    expect(matchUnder(['a', 'b\0c'], ['a\0b', 'c'])).toEqual<MatchResult>({
      kind: 'resolved',
      ref: asRef('e10'),
    })
    expect(matchUnder(['ab', 'c'], ['a', 'bc'])).toEqual<MatchResult>(both)
    expect(matchUnder(['a b', 'c'], ['a', 'b c'])).toEqual<MatchResult>(both)
  })
})

describe('matchDescriptor — repeated labels and stray positions', () => {
  function addScreen(): ElementInfo[] {
    return [
      element('e20', 'list', 'cart'),
      element('e21', 'list', 'wishlist'),
      element('e10', 'button', 'add', { name: 'Add', parentRef: 'e20' }),
      element('e11', 'button', 'add', { name: 'Add', parentRef: 'e21' }),
    ]
  }

  const add = { role: 'button', name: 'Add' }
  const both: MatchResult = {
    kind: 'ambiguous',
    candidates: [asRef('e10'), asRef('e11')],
    count: 2,
  }

  it('two Add buttons are ambiguous with both refs', () => {
    expect(match({ descriptor: add, elements: addScreen() })).toEqual<MatchResult>(both)
  })

  it('a descriptor that still carries a position is ambiguous, and the position is never read', () => {
    const result = match({ descriptor: withPosition(add, 0), elements: addScreen() })

    expect(result).toEqual<MatchResult>(both)
  })

  it('the prior hierarchy still resolves when exactly one parent chain matches', () => {
    const priorTarget = element('e5', 'button', 'add', { name: 'Add', parentRef: 'e2' })
    const prior = { target: priorTarget, elements: [element('e2', 'list', 'cart'), priorTarget] }

    const resolved: MatchResult = { kind: 'resolved', ref: asRef('e10') }

    expect(match({ descriptor: add, elements: addScreen(), prior })).toEqual<MatchResult>(resolved)
    // A stray position pointing at the other button changes nothing.
    expect(match({ descriptor: withPosition(add, 1), elements: addScreen(), prior }))
      .toEqual<MatchResult>(resolved)
  })
})

function elementWithNoRef(role: string, nameNormalized: string): ElementInfo {
  return {
    noRef: 'no-pointer-input',
    role,
    name: nameNormalized,
    nameNormalized,
    state: { enabled: true, focused: false, visible: true },
    labels: {},
    attributes: {},
  }
}

describe('matchDescriptor — an element with no ref', () => {
  it('answers no-match when the only element that matches has no ref', () => {
    const elements = [element('e1', 'link', 'help'), elementWithNoRef('button', 'save')]

    expect(match({ descriptor: { role: 'button', nameNormalized: 'save' }, elements }))
      .toEqual<MatchResult>({ kind: 'no-match' })
  })

  it('answers ambiguous when a second element that matches has a ref, with only that ref', () => {
    const elements = [elementWithNoRef('button', 'save'), element('e2', 'button', 'save')]

    expect(match({ descriptor: { role: 'button', nameNormalized: 'save' }, elements }))
      .toEqual<MatchResult>({ kind: 'ambiguous', candidates: [asRef('e2')], count: 2 })
  })

  it('answers ambiguous with no candidates and a count of 2 when two elements that match have no ref', () => {
    const elements = [elementWithNoRef('button', 'save'), elementWithNoRef('button', 'save')]

    expect(match({ descriptor: { role: 'button', nameNormalized: 'save' }, elements }))
      .toEqual<MatchResult>({ kind: 'ambiguous', candidates: [], count: 2 })
  })
})
