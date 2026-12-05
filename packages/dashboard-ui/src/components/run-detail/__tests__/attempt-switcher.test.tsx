// @vitest-environment jsdom
// `data-*` attributes carry raw words, not labels, because DOM cells address the built bundle.

import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { LIVE_STEP_GLYPHS } from '@/components/live-step-row'
import {
  AttemptSwitcher,
  type AttemptSwitcherProps,
} from '@/components/run-detail/attempt-switcher'
import type { AttemptOutcome } from '@/lib/run-detail-view'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement | null = null
let root: Root | null = null

function mount(element: ReactElement): HTMLDivElement {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root?.render(element)
  })
  return container
}

afterEach(() => {
  act(() => {
    root?.unmount()
  })
  container?.remove()
  container = null
  root = null
})

function attempts(...outcomes: (AttemptOutcome | undefined)[]) {
  return outcomes.map((outcome, attempt) => (outcome ? { attempt, outcome } : { attempt }))
}

function switcher(props: Partial<AttemptSwitcherProps> = {}): ReactElement {
  return (
    <AttemptSwitcher
      handle={0}
      attempts={attempts('failed', 'passed')}
      selected={1}
      onPick={() => {}}
      {...props}
    />
  )
}

function items(view: HTMLElement): HTMLElement[] {
  return [...view.querySelectorAll<HTMLElement>('[data-attempt]')]
}

function glyphPaths(glyph: keyof typeof LIVE_STEP_GLYPHS): string {
  const holder = document.createElement('div')
  holder.innerHTML = renderToStaticMarkup(createElement(LIVE_STEP_GLYPHS[glyph]))
  return holder.querySelector('svg')?.innerHTML ?? ''
}

describe('the attempt switcher', () => {
  it('draws one item per kept attempt in order, addressed by the number shown', () => {
    const view = mount(switcher({ handle: 4 }))
    const group = view.querySelector<HTMLElement>('[data-attempt-switcher]')
    expect(group?.getAttribute('data-attempt-switcher')).toBe('4')
    expect(items(view).map((item) => item.getAttribute('data-attempt'))).toEqual(['1', '2'])
    expect(items(view).map((item) => item.getAttribute('data-attempt-outcome'))).toEqual([
      'failed',
      'passed',
    ])
  })

  it('is the outline segmented control, horizontal and joined', () => {
    const view = mount(switcher())
    const group = view.querySelector<HTMLElement>('[data-attempt-switcher]')
    expect(group?.getAttribute('data-slot')).toBe('toggle-group')
    expect(group?.getAttribute('data-variant')).toBe('outline')
    expect(group?.getAttribute('data-size')).toBe('sm')
    expect(group?.getAttribute('data-spacing')).toBe('0')
    expect(group?.getAttribute('data-orientation')).toBe('horizontal')
    for (const item of items(view)) {
      for (const word of ['h-8', 'gap-1', 'px-2', 'text-xs', 'shrink-0', 'focus-visible:z-10']) {
        expect(item.classList.contains(word)).toBe(true)
      }
      expect(item.className).toContain('data-[state=on]:bg-primary/10')
      expect(item.className).toContain('data-[state=on]:text-foreground')
      expect(item.className).toContain('data-[state=on]:ring-inset')
      expect(item.className).toContain('data-[state=on]:ring-primary/30')
    }
  })

  it.each([[[]], [attempts('passed')]])('draws nothing for fewer than two attempts', (kept) => {
    const view = mount(switcher({ attempts: kept, selected: 0 }))
    expect(view.innerHTML).toBe('')
  })

  it.each([
    ['passed', 'passed', 'text-emerald-500', 'passed'],
    ['failed', 'failed', 'text-red-500', 'failed'],
    ['timeout', 'failed', 'text-red-500', 'timed out'],
    ['healed', 'healed', 'text-amber-500', 'healed'],
    ['cancelled', 'cancelled', 'text-muted-foreground', 'cancelled'],
    ['skipped', 'skipped', 'text-muted-foreground', 'skipped'],
    ['running', 'running', 'text-blue-500', 'running'],
  ] as const)('an attempt ending %s draws its glyph, tone and word', (outcome, glyph, tone, w) => {
    const view = mount(switcher({ attempts: attempts(outcome, 'passed') }))
    const item = items(view)[0]!
    const svg = item.querySelector('svg')!
    expect(svg.innerHTML).toBe(glyphPaths(glyph))
    expect(svg.getAttribute('aria-hidden')).toBe('true')
    expect(svg.classList.contains(tone)).toBe(true)
    expect(svg.classList.contains('size-3.5')).toBe(true)
    const [label, status] = [...item.querySelectorAll('span')]
    expect(label?.textContent).toBe('Attempt 1')
    expect(status?.textContent).toBe(w)
    expect(status?.classList.contains('text-muted-foreground')).toBe(true)
    expect(item.getAttribute('aria-label')).toBe(`Attempt 1, ${w}`)
  })

  it('an attempt with no outcome has the dashed glyph, no word and the attempt as its name', () => {
    const view = mount(switcher({ attempts: attempts(undefined, 'passed') }))
    const item = items(view)[0]!
    const svg = item.querySelector('svg')!
    expect(svg.innerHTML).toBe(glyphPaths('pending'))
    expect(svg.classList.contains('text-muted-foreground')).toBe(true)
    expect(item.hasAttribute('data-attempt-outcome')).toBe(false)
    expect([...item.querySelectorAll('span')].map((span) => span.textContent)).toEqual([
      'Attempt 1',
    ])
    expect(item.getAttribute('aria-label')).toBe('Attempt 1')
  })

  it('draws the attempt still running as running whatever its outcome says', () => {
    const view = mount(switcher({ attempts: attempts('failed', undefined), runningAttempt: 1 }))
    const item = items(view)[1]!
    expect(item.getAttribute('data-attempt-outcome')).toBe('running')
    expect(item.getAttribute('aria-label')).toBe('Attempt 2, running')
  })

  it('names the group by the attempts, or by the suite when a name is given', () => {
    const one = mount(switcher())
    const group = () => one.querySelector('[data-attempt-switcher]')
    expect(group()?.getAttribute('aria-label')).toBe('Attempts')
    act(() => {
      root?.render(switcher({ name: 'checkout suite' }))
    })
    expect(group()?.getAttribute('aria-label')).toBe('Attempts of checkout suite')
  })

  it('checks exactly the selected item, and pressing it again picks nothing', () => {
    const onPick = vi.fn()
    const view = mount(switcher({ onPick }))
    expect(items(view).map((item) => item.getAttribute('aria-checked'))).toEqual(['false', 'true'])
    act(() => {
      items(view)[1]!.click()
    })
    expect(onPick).not.toHaveBeenCalled()
    expect(items(view).map((item) => item.getAttribute('aria-checked'))).toEqual(['false', 'true'])
  })

  it('pressing another item picks its zero-based attempt once', () => {
    const onPick = vi.fn()
    const view = mount(
      switcher({ attempts: attempts('failed', 'failed', 'passed'), selected: 2, onPick }),
    )
    act(() => {
      items(view)[0]!.click()
    })
    expect(onPick).toHaveBeenCalledTimes(1)
    expect(onPick).toHaveBeenCalledWith(0)
  })

  it('selects the last attempt when the selection names no kept attempt', () => {
    const view = mount(switcher({ selected: 7 }))
    expect(items(view).map((item) => item.getAttribute('aria-checked'))).toEqual(['false', 'true'])
  })
})
