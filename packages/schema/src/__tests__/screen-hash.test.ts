import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { asRef } from '../primitives/ref'
import type { CompletedRunHandoff } from '../handoff/completed-run-handoff'
import type {
  ElementHierarchy,
  ElementInfo,
  ElementState,
  NoRefReason,
} from '../screen/element-info'
import type { ScreenState, ScreenTab, ScreenTextRun } from '../screen/screen-state'
import { screenIdentityHash, screenStateHash } from '../determinism/screen-hash'
import { sha256hex } from '../determinism/sha256'

vi.mock('../determinism/sha256', async importOriginal => {
  const actual = await importOriginal<typeof import('../determinism/sha256')>()
  return { sha256hex: vi.fn(actual.sha256hex) }
})

const buttonRef = asRef('ref-button')
const linkRef = asRef('ref-link')
const FIELD = '\x1f'

type ButtonFacts =
  & Partial<Pick<ElementInfo, 'value' | 'valueStatus' | 'holdsValue' | 'selectedOptions'>>
  & { state?: Partial<ElementState> }

function makeState(options: {
  scrollOffsetY?: number
  attributes?: Record<string, string>
  refMapOrder?: 'button-first' | 'link-first'
  button?: ButtonFacts
  hierarchies?: [ElementHierarchy | undefined, ElementHierarchy | undefined]
  page?: Pick<ScreenState, 'textRuns' | 'tabs'>
} = {}): ScreenState {
  const scrollOffsetY = options.scrollOffsetY ?? 0
  const attributes = options.attributes ?? { id: 'checkout', class: 'primary' }
  const { state: buttonState, ...buttonFacts } = options.button ?? {}
  const [buttonHierarchy, linkHierarchy] = options.hierarchies ?? [undefined, undefined]
  const buttonBounds = { x: 10, y: 10, width: 80, height: 20 }
  const linkBounds = { x: 10, y: 140, width: 80, height: 20 }
  const buttonElementBounds = { bounds: buttonBounds, center: { x: 50, y: 20 } }
  const linkElementBounds = { bounds: linkBounds, center: { x: 50, y: 150 } }
  const refMap = options.refMapOrder === 'link-first'
    ? { [linkRef]: linkElementBounds, [buttonRef]: buttonElementBounds }
    : { [buttonRef]: buttonElementBounds, [linkRef]: linkElementBounds }

  return {
    platform: 'web',
    tree: 'button Checkout\nlink Terms',
    elements: [
      {
        ref: buttonRef,
        role: 'button',
        name: 'Checkout',
        nameNormalized: 'checkout',
        bounds: buttonBounds,
        center: { x: 50, y: 20 },
        state: { enabled: true, focused: false, visible: true, ...buttonState },
        labels: { ariaLabel: 'Checkout' },
        attributes,
        ...buttonFacts,
        ...(buttonHierarchy === undefined ? {} : { hierarchy: buttonHierarchy }),
      },
      {
        ref: linkRef,
        role: 'link',
        name: 'Terms',
        nameNormalized: 'terms',
        bounds: linkBounds,
        center: { x: 50, y: 150 },
        state: { enabled: true, focused: false, visible: true },
        labels: { title: 'Terms' },
        attributes: { href: '/terms' },
        ...(linkHierarchy === undefined ? {} : { hierarchy: linkHierarchy }),
      },
    ],
    refMap,
    url: 'https://example.test/checkout',
    ...options.page,
    timestamp: 1700000000000,
    metadata: {
      captureMode: 'textOnly',
      coordSpace: 'viewport',
      viewportWidth: 390,
      viewportHeight: 100,
      scroll: { offsetX: 0, offsetY: scrollOffsetY, contentWidth: 390, contentHeight: 320 },
    },
  }
}

describe('screen fingerprints', () => {
  it('changes screenIdentityHash when scroll changes visibility', () => {
    const before = makeState({ scrollOffsetY: 0 })
    const after = makeState({ scrollOffsetY: 90 })

    expect(screenIdentityHash(before)).not.toBe(screenIdentityHash(after))
  })

  it('returns distinct purpose-split hashes for the same state', () => {
    const state = makeState()

    expect(screenIdentityHash(state)).toMatch(/^[0-9a-f]{64}$/)
    expect(screenStateHash(state)).toMatch(/^[0-9a-f]{64}$/)
    expect(screenIdentityHash(state)).not.toBe(screenStateHash(state))
  })

  it('is independent of refMap and attribute insertion order', () => {
    const first = makeState({
      attributes: { id: 'checkout', class: 'primary' },
      refMapOrder: 'button-first',
    })
    const second = makeState({
      attributes: { class: 'primary', id: 'checkout' },
      refMapOrder: 'link-first',
    })

    expect(screenStateHash(first)).toBe(screenStateHash(second))
    expect(screenIdentityHash(first)).toBe(screenIdentityHash(second))
  })

  it('is idempotent for both fingerprint functions', () => {
    const state = makeState()

    expect(screenIdentityHash(state)).toBe(screenIdentityHash(state))
    expect(screenStateHash(state)).toBe(screenStateHash(state))
  })
})

const newerFacts: [string, ButtonFacts][] = [
  ['expanded', { state: { expanded: true } }],
  ['collapsed', { state: { expanded: false } }],
  ['pressed', { state: { pressed: true } }],
  ['unpressed', { state: { pressed: false } }],
  ['a mixed checked marker', { state: { checkedMixed: true } }],
  ['a mixed pressed marker', { state: { pressedMixed: true } }],
  ['a value not read', { valueStatus: 'not-read' }],
  ['a value withheld', { valueStatus: 'withheld' }],
  ['a withheld field that holds a value', { valueStatus: 'withheld', holdsValue: true }],
  ['a withheld field that holds none', { valueStatus: 'withheld', holdsValue: false }],
  ['one chosen option', { selectedOptions: [{ label: 'Red', value: 'r' }] }],
  ['another chosen option', { selectedOptions: [{ label: 'Red', value: 'red' }] }],
  ['no chosen option', { selectedOptions: [] }],
]

function canonicalOf(state: ScreenState): string {
  screenStateHash(state)
  return vi.mocked(sha256hex).mock.calls.at(-1)?.[0] as string
}

describe('the newer facts of an element', () => {
  it('a state recorded before them hashes as it did when its stored handoff was written', () => {
    const url = new URL('../../../../test-fixtures/retried-test-run/handoff.json', import.meta.url)
    const handoff = JSON.parse(readFileSync(url, 'utf8')) as CompletedRunHandoff
    const decisions = handoff.tests.flatMap(test => test.rerunOrigin?.decisions ?? [])
    const pairs = decisions.map(decision => ({
      recorded: decision.screenStateHash,
      recomputed: screenStateHash(
        decision.evidence.subActions[decision.decisionOrdinal].stateBefore,
      ),
    }))

    expect(pairs).not.toHaveLength(0)
    for (const { recorded, recomputed } of pairs) expect(recomputed).toBe(recorded)
  })

  it.each(newerFacts)('two states that differ only in %s hash differently', (_, facts) => {
    expect(screenStateHash(makeState({ button: facts }))).not.toBe(screenStateHash(makeState()))
  })

  it('no two of the newer facts hash alike', () => {
    const hashes = newerFacts.map(([, facts]) => screenStateHash(makeState({ button: facts })))

    expect(new Set(hashes).size).toBe(hashes.length)
  })

  it('a state with none of them serializes with no trailing record on its elements', () => {
    const plain = canonicalOf(makeState())
    const expanded = canonicalOf(makeState({ button: { state: { expanded: true } } }))
    const start = expanded.indexOf(`${FIELD}facts${FIELD}`)
    const end = expanded.indexOf(`${FIELD}element${FIELD}`, start)

    expect(start).toBeGreaterThan(0)
    expect(expanded.slice(0, start) + expanded.slice(end)).toBe(plain)
  })

  const identityVariants: [string, ButtonFacts][] = [
    ...newerFacts,
    ['a value', { value: 'typed' }],
    ['a ticked box', { state: { checked: true } }],
    ['a selected tab', { state: { selected: true } }],
  ]

  it.each(identityVariants)(
    'keeps the identity hash of a state that differs only in %s',
    (_, facts) => {
      expect(screenIdentityHash(makeState({ button: facts }))).toBe(screenIdentityHash(makeState()))
    },
  )
})

describe('the page text and the tabs of a state', () => {
  const textRuns: ScreenTextRun[] = [
    { text: 'Your order ships today', before: 0 },
    { text: 'Read before you pay', owner: 1, before: 2 },
  ]
  const otherTextRuns: ScreenTextRun[] = [
    { text: 'Your order ships later', before: 0 },
  ]
  const tabs: ScreenTab[] = [
    { index: 0, title: 'Checkout', url: 'https://example.test/checkout', acting: true },
    { index: 1, url: 'https://example.test/terms', acting: false },
  ]

  it('keeps the identity hash of a state that differs only in its text runs', () => {
    const base = screenIdentityHash(makeState())

    expect(screenIdentityHash(makeState({ page: { textRuns } }))).toBe(base)
    expect(screenIdentityHash(makeState({ page: { textRuns: otherTextRuns } }))).toBe(base)
  })

  it('keeps the identity hash of a state that differs only in its tabs', () => {
    const base = screenIdentityHash(makeState())

    expect(screenIdentityHash(makeState({ page: { tabs } }))).toBe(base)
    expect(screenIdentityHash(makeState({ page: { tabs: tabs.slice(0, 1) } }))).toBe(base)
  })

  it('a state with text runs and tabs and the same tree has the same state hash', () => {
    expect(screenStateHash(makeState({ page: { textRuns, tabs } })))
      .toBe(screenStateHash(makeState()))
  })

  it('a state with text runs and tabs serializes to the bytes of the same state without them', () => {
    const plain = canonicalOf(makeState())
    const withPage = canonicalOf(makeState({ page: { textRuns, tabs } }))

    expect(withPage).toBe(plain)
    expect(plain).not.toContain('Your order ships today')
    expect(plain).not.toContain('https://example.test/terms')
  })
})

describe('the index links of an element', () => {
  const refLinks: [ElementHierarchy, ElementHierarchy] = [
    { childRefs: [linkRef] },
    { parentRef: buttonRef },
  ]
  const bothLinks: [ElementHierarchy, ElementHierarchy] = [
    { childRefs: [linkRef], childIndices: [1] },
    { parentRef: buttonRef, parentIndex: 0 },
  ]
  const indexLinksOnly: [ElementHierarchy, ElementHierarchy] = [
    { childIndices: [1] },
    { parentIndex: 0 },
  ]

  it('a state whose elements carry index links hashes as the same state without them', () => {
    expect(screenStateHash(makeState({ hierarchies: bothLinks })))
      .toBe(screenStateHash(makeState({ hierarchies: refLinks })))
  })

  it('a hierarchy that holds index links and no ref link hashes as an absent hierarchy', () => {
    expect(screenStateHash(makeState({ hierarchies: indexLinksOnly })))
      .toBe(screenStateHash(makeState()))
  })

  it('a hierarchy with ref links serializes as before, whether or not it also holds index links', () => {
    const plain = canonicalOf(makeState())
    const withRefLinks = canonicalOf(makeState({ hierarchies: refLinks }))
    const withEmpty = canonicalOf(makeState({ hierarchies: [{}, undefined] }))

    expect(withRefLinks).not.toBe(plain)
    expect(withRefLinks).toContain(`${FIELD}1${FIELD}hierarchy${FIELD}`)
    expect(canonicalOf(makeState({ hierarchies: bothLinks }))).toBe(withRefLinks)
    expect(withEmpty).not.toBe(plain)
  })

  it('keeps the identity hash of a state when index links are added', () => {
    expect(screenIdentityHash(makeState({ hierarchies: bothLinks })))
      .toBe(screenIdentityHash(makeState({ hierarchies: refLinks })))
    expect(screenIdentityHash(makeState({ hierarchies: indexLinksOnly })))
      .toBe(screenIdentityHash(makeState()))
  })
})

describe('an element with no ref', () => {
  type Identity = { ref: ElementInfo['ref'] } | { noRef: NoRefReason }

  function withButton(identity: Identity): ScreenState {
    const state = makeState()
    const [button, link] = state.elements
    const { ref: _ref, ...rest } = button
    void _ref
    return {
      ...state,
      elements: [{ ...rest, ...identity }, link],
      refMap: { [linkRef]: state.refMap[linkRef] },
    }
  }

  it('a state whose element has no ref hashes, and differs from the same state with any ref on it', () => {
    const noRef = screenStateHash(withButton({ noRef: 'zero-size' }))
    const refs = [buttonRef, asRef(''), asRef('zero-size'), asRef(`noRef${FIELD}9:zero-size`)]

    expect(noRef).toMatch(/^[0-9a-f]{64}$/)
    for (const ref of refs) expect(screenStateHash(withButton({ ref }))).not.toBe(noRef)
  })

  it('two states that differ only in why an element has no ref hash differently', () => {
    const reasons: NoRefReason[] = ['zero-size', 'no-pointer-input', 'unknown']
    const hashes = reasons.map(noRef => screenStateHash(withButton({ noRef })))

    expect(new Set(hashes).size).toBe(reasons.length)
  })

  it('a state whose every element has a ref writes each ref as length-prefixed text, as before', () => {
    const plain = canonicalOf(makeState())
    const written = (ref: string) => `${FIELD}element${FIELD}${ref.length}:${ref}${FIELD}`

    expect(plain).toContain(written(buttonRef))
    expect(plain).toContain(written(linkRef))
    expect(plain).not.toContain('noRef')

    const absent = canonicalOf(withButton({ noRef: 'unknown' }))
    const present = canonicalOf(withButton({ ref: buttonRef }))
    const swapped = absent.replace(`noRef${FIELD}7:unknown`, `${buttonRef.length}:${buttonRef}`)

    expect(swapped).toBe(present)
  })

  it('keeps the identity hash of a state whose element has no ref', () => {
    expect(screenIdentityHash(withButton({ noRef: 'zero-size' })))
      .toBe(screenIdentityHash(makeState()))
  })
})
