// @vitest-environment jsdom
import type * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'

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
  [...document.querySelectorAll('[data-slot="tooltip-content"]')].map((el) => el.textContent ?? '').join('|')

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

  it.each(['passed', 'failed', 'running'])('draws %s as its plain word, unfocusable and alone', (status) => {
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
