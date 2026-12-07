// @vitest-environment jsdom
import type * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { OutcomeBadge } from '@/components/outcome-badge'
import { RunStatusBadge } from '@/components/run-status-badge'
import { TooltipProvider } from '@/components/ui/tooltip'
import { statusBadgeLook } from '@/lib/status'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const HEALED_HINT = 'Healed: a cached or recorded path failed, and agent-qa repaired it'

let root: Root | null = null
let container: HTMLDivElement | null = null

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  root = null
  container = null
})

function mount(node: React.ReactNode): HTMLDivElement {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  act(() => root!.render(<TooltipProvider delayDuration={0}>{node}</TooltipProvider>))
  return container
}

const badgeIn = (view: HTMLElement) => view.querySelector<HTMLElement>('[data-slot="badge"]')!

const tooltipText = () =>
  [...document.querySelectorAll('[data-slot="tooltip-content"]')]
    .map((el) => el.textContent ?? '')
    .join('|')

describe('the shared status badge draws a healed run as a pass with the healed icon', () => {
  it('reads Passed in the Passed fill, with the shield first and the healed qualifier', () => {
    const badge = badgeIn(mount(<RunStatusBadge status="healed" />))
    expect(badge.textContent, "the badge's own text").toBe('Passed')
    for (const name of statusBadgeLook('passed').className!.split(' ')) {
      expect(badge.classList.contains(name), `the badge's class ${name}`).toBe(true)
    }
    expect(badge.getAttribute('data-outcome-qualifier')).toBe('healed')
    const icon = badge.firstElementChild
    expect(icon?.tagName.toLowerCase(), "the badge's first child").toBe('svg')
    expect(icon?.classList.contains('lucide-shield-check'), 'the shield icon').toBe(true)
    expect(icon?.getAttribute('aria-hidden')).toBe('true')
  })

  it('stands the healed sentence in a hidden element directly after the badge', () => {
    const badge = badgeIn(mount(<RunStatusBadge status="healed" />))
    const hidden = badge.nextElementSibling as HTMLElement | null
    expect(hidden?.classList.contains('sr-only'), 'the next sibling is visually hidden').toBe(true)
    const lines = [...(hidden?.children ?? [])] as HTMLElement[]
    expect(lines.map((line) => line.textContent)).toEqual([HEALED_HINT])
    expect(lines[0]!.classList.contains('block'), 'the sentence is a block element').toBe(true)
  })

  it('takes focus and opens its hint in a tooltip at most 256px wide', async () => {
    const badge = badgeIn(mount(<RunStatusBadge status="healed" />))
    expect(badge.getAttribute('tabindex')).toBe('0')
    await act(async () => {
      badge.focus()
    })
    expect(tooltipText()).toContain(HEALED_HINT)
    const content = document.querySelector<HTMLElement>('[data-slot="tooltip-content"]')!
    expect(content.classList.contains('max-w-64'), 'the tooltip is at most 256px wide').toBe(true)
    expect(content.classList.contains('text-left'), 'the tooltip is set left').toBe(true)
  })

  it('is no tab stop inside a link when told so, and keeps its hidden hint', () => {
    const view = mount(
      <a href="/runs/r_healed">
        <RunStatusBadge status="healed" focusable={false} />
      </a>,
    )
    const stops = [...view.querySelectorAll<HTMLElement>('a, button, input, [tabindex]')].filter(
      (element) => element.tabIndex >= 0,
    )
    expect(stops, 'the tab stops in the link').toEqual([view.querySelector('a')])
    const badge = badgeIn(view)
    expect(badge.textContent, "the badge's own text").toBe('Passed')
    expect(badge.getAttribute('data-outcome-qualifier')).toBe('healed')
    expect(hiddenLines(badge).map((line) => line.textContent)).toEqual([HEALED_HINT])
  })

  it('hands its class on to the badge', () => {
    const badge = badgeIn(mount(<RunStatusBadge status="healed" className="relative z-10" />))
    for (const name of [...statusBadgeLook('passed').className!.split(' '), 'relative', 'z-10']) {
      expect(badge.classList.contains(name), `the badge's class ${name}`).toBe(true)
    }
  })

  it.each(['passed', 'failed', 'running'])('draws %s as its plain word, alone', (status) => {
    const view = mount(<RunStatusBadge status={status} />)
    const badge = badgeIn(view)
    expect([...badge.childNodes].map((node) => node.nodeType), "the badge's content").toEqual([
      Node.TEXT_NODE,
    ])
    expect(badge.textContent).toBe(statusBadgeLook(status).label)
    expect(badge.getAttributeNames().sort(), "the badge's attributes").toEqual([
      'class',
      'data-slot',
      'data-variant',
    ])
    expect(badge.tabIndex, "the badge's tab order").toBe(-1)
    expect([view.firstElementChild, view.lastElementChild], 'what the badge draws').toEqual([
      badge,
      badge,
    ])
  })
})

const FLAKY_HINT = 'Flaky: failed in attempt 1, then passed'
const SECOND_SENTENCE = 'A second sentence of the same hint'

const hiddenLines = (badge: HTMLElement) =>
  [...((badge.nextElementSibling as HTMLElement | null)?.children ?? [])] as HTMLElement[]

async function openHint(badge: HTMLElement): Promise<HTMLElement> {
  await act(async () => {
    badge.focus()
  })
  return document.querySelector<HTMLElement>('[data-slot="tooltip-content"]')!
}

describe('the outcome badge draws its icon and its hint', () => {
  it('reads its own word alone, the hint standing outside it', () => {
    const badge = badgeIn(mount(<OutcomeBadge status="passed" flaky hint={[FLAKY_HINT]} />))
    expect(badge.textContent).toBe('Passed')
    expect(badge.getAttribute('data-outcome-qualifier')).toBe('flaky')
    expect(badge.firstElementChild?.classList.contains('lucide-refresh-cw'), 'the flaky icon').toBe(
      true,
    )
    expect(hiddenLines(badge).map((line) => line.textContent)).toEqual([FLAKY_HINT])
  })

  it('draws the infrastructure icon on a failure the infrastructure ended', () => {
    const badge = badgeIn(
      mount(
        <OutcomeBadge
          status="failed"
          infrastructure
          hint={['Infrastructure: the session dropped.']}
        />,
      ),
    )
    expect(badge.textContent).toBe('Failed')
    expect(badge.getAttribute('data-outcome-qualifier')).toBe('infrastructure')
    const icon = badge.firstElementChild
    expect(icon?.classList.contains('lucide-unplug'), 'the infrastructure icon').toBe(true)
  })

  it('draws two sentences as two hidden blocks and two tooltip lines, in order', async () => {
    const badge = badgeIn(
      mount(<OutcomeBadge status="passed" flaky hint={[FLAKY_HINT, SECOND_SENTENCE]} />),
    )
    const lines = hiddenLines(badge)
    expect(lines.map((line) => line.textContent)).toEqual([FLAKY_HINT, SECOND_SENTENCE])
    expect(lines.map((line) => line.classList.contains('block'))).toEqual([true, true])
    const content = await openHint(badge)
    for (const name of ['flex', 'flex-col', 'gap-1', 'max-w-64', 'text-left']) {
      expect(content.classList.contains(name), `the tooltip's class ${name}`).toBe(true)
    }
    const shown = [...content.children].map((child) => child.textContent).filter(Boolean)
    expect(shown, "the tooltip's lines of text").toEqual([FLAKY_HINT, SECOND_SENTENCE])
  })

  it('draws a healed, flaky pass with the flaky icon, the flaky sentence then the healed', () => {
    const badge = badgeIn(mount(<OutcomeBadge status="healed" flaky hint={[FLAKY_HINT]} />))
    expect(badge.textContent).toBe('Passed')
    expect(badge.getAttribute('data-outcome-qualifier')).toBe('flaky')
    expect(badge.firstElementChild?.classList.contains('lucide-refresh-cw'), 'the flaky icon').toBe(
      true,
    )
    expect(hiddenLines(badge).map((line) => line.textContent)).toEqual([FLAKY_HINT, HEALED_HINT])
  })

  it("hands the attributes it is given to the badge, the caller's tab order winning", () => {
    const onKeyDown = vi.fn()
    const badge = badgeIn(
      mount(
        <OutcomeBadge
          status="healed"
          data-verdict-badge="healed"
          data-member-outcome="healed"
          className="text-sm"
          tabIndex={-1}
          onKeyDown={onKeyDown}
        />,
      ),
    )
    expect(badge.getAttribute('data-verdict-badge')).toBe('healed')
    expect(badge.getAttribute('data-member-outcome')).toBe('healed')
    expect(badge.classList.contains('text-sm'), "the caller's class").toBe(true)
    expect(badge.getAttribute('tabindex')).toBe('-1')
    act(() => {
      badge.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(onKeyDown).toHaveBeenCalledTimes(1)
  })

  it('opens its tooltip on the side and with the alignment it is given', async () => {
    const badge = badgeIn(mount(<OutcomeBadge status="healed" side="top" align="end" />))
    const content = await openHint(badge)
    expect(content.getAttribute('data-side')).toBe('top')
    expect(content.getAttribute('data-align')).toBe('end')
  })
})
