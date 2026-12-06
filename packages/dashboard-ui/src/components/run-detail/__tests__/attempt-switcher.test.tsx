// @vitest-environment jsdom
// `data-*` attributes carry raw words, not labels, because DOM cells address the built bundle.

import { act, createElement, useState, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { LIVE_STEP_GLYPHS } from '@/components/live-step-row'
import {
  AttemptsBlock,
  AttemptSwitcher,
  type AttemptsBlockProps,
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

const scrolled = vi.fn()
const slid = vi.fn()

// jsdom loads no Tailwind: this is the one rule of the block's scroller the switcher reads.
const scrollerRule = document.createElement('style')
scrollerRule.textContent = '.overflow-x-auto { overflow-x: auto }'
document.head.appendChild(scrollerRule)

beforeEach(() => {
  scrolled.mockClear()
  slid.mockClear()
  Element.prototype.scrollIntoView = scrolled
  Element.prototype.scrollBy = slid
})

// jsdom lays nothing out: the scroller spans 100 to 300, and attempt n spans (n-1)*120 to n*120.
function stubBoxes() {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element,
  ) {
    const number = Number(this.getAttribute('data-attempt'))
    const [left, right] =
      number > 0
        ? [(number - 1) * 120, number * 120]
        : this.classList.contains('overflow-x-auto')
          ? [100, 300]
          : [0, 0]
    const width = right - left
    return { left, right, width, x: left, top: 0, bottom: 32, height: 32, y: 0 } as DOMRect
  })
}

afterEach(() => {
  vi.restoreAllMocks()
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
      expect(item.className).toContain('data-[state=on]:inset-ring-1')
      expect(item.className).toContain('data-[state=on]:inset-ring-primary/30')
      for (const word of ['focus-visible:ring-[3px]', 'focus-visible:ring-ring/50']) {
        expect(item.classList.contains(word)).toBe(true)
      }
      const selectedRing = [...item.classList].filter((word) =>
        word.startsWith('data-[state=on]:ring'),
      )
      expect(selectedRing).toEqual([])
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

function Page(props: Partial<AttemptsBlockProps>) {
  const [selected, setSelected] = useState(props.selected ?? 1)
  return (
    <AttemptsBlock
      handle={0}
      attempts={attempts('failed', 'passed')}
      variant="pane"
      {...props}
      selected={selected}
      onPick={(attempt) => {
        setSelected(attempt)
        props.onPick?.(attempt)
      }}
    />
  )
}

function block(view: HTMLElement): HTMLElement {
  return view.querySelector<HTMLElement>('[data-attempts-block]')!
}

function liveRegion(view: HTMLElement): HTMLElement {
  return view.querySelector<HTMLElement>('[role="status"]')!
}

async function press(target: HTMLElement, key: string): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  act(() => {
    target.dispatchEvent(event)
  })
  // Radix moves focus on the next task.
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
  return event
}

describe('the attempts block', () => {
  it('is one column container with one 8px gap, and no line sets its own top margin', () => {
    const view = mount(<Page summary="This attempt: 41s" earlierNote="Earlier" liveNote="Live" />)
    const outer = block(view)
    for (const word of ['@container/attempts', 'flex', 'flex-col', 'gap-2', 'px-3', 'py-2']) {
      expect(outer.classList.contains(word)).toBe(true)
    }
    expect(outer.classList.contains('shrink-0')).toBe(true)
    for (const line of outer.querySelectorAll('*')) {
      expect([...line.classList].filter((word) => /^-?mt-/.test(word))).toEqual([])
    }
  })

  it('takes the pane chrome or the tree chrome from its variant', () => {
    const view = mount(<Page variant="pane" />)
    expect(block(view).classList.contains('border-b')).toBe(true)
    act(() => {
      root?.render(<Page variant="tree" />)
    })
    for (const word of ['mt-3', 'border-y', 'border-border/60', 'bg-muted/15']) {
      expect(block(view).classList.contains(word)).toBe(true)
    }
    expect(block(view).classList.contains('border-b')).toBe(false)
  })

  it('wraps a first row: the unit name, the switcher and the summary line at the end', () => {
    const view = mount(<Page unitName="checkout suite" summary="This attempt: 41s" />)
    const row = block(view).firstElementChild as HTMLElement
    for (const word of ['flex', 'flex-wrap', 'items-center', 'gap-x-4', 'gap-y-2']) {
      expect(row.classList.contains(word)).toBe(true)
    }
    const [name, scroller, summary] = [...row.children] as HTMLElement[]
    expect(name?.textContent).toBe('checkout suite')
    expect(name?.classList.contains('truncate')).toBe(true)
    expect(scroller?.querySelector('[data-attempt-switcher]')).not.toBeNull()
    expect(summary?.hasAttribute('data-attempt-summary')).toBe(true)
    expect(summary?.textContent).toBe('This attempt: 41s')
    for (const word of ['ml-auto', 'text-xs', 'text-muted-foreground', 'tabular-nums']) {
      expect(summary?.classList.contains(word)).toBe(true)
    }
  })

  it('scrolls the switcher sideways with room for its focus ring, never wrapping it', () => {
    const view = mount(<Page attempts={attempts('failed', 'failed', 'failed', 'passed')} />)
    const group = view.querySelector<HTMLElement>('[data-attempt-switcher]')!
    const scroller = group.parentElement!
    for (const word of ['min-w-0', 'overflow-x-auto', 'p-1']) {
      expect(scroller.classList.contains(word)).toBe(true)
    }
    expect(group.classList.contains('flex-nowrap')).toBe(true)
  })

  it('hides the status word below 22rem of the block, keeping the glyph and the name', () => {
    const view = mount(<Page />)
    const item = items(view)[0]!
    const status = item.querySelectorAll('span')[1]!
    expect(status.classList.contains('@max-[22rem]/attempts:hidden')).toBe(true)
    expect(item.querySelector('svg')?.getAttribute('class')).not.toContain('hidden')
    expect(item.getAttribute('aria-label')).toBe('Attempt 1, failed')
  })

  it('brings the selected item into view by moving only its own sideways scroller', () => {
    stubBoxes()
    const view = mount(<Page attempts={attempts('failed', 'failed', 'passed')} selected={2} />)
    const scroller = view.querySelector<HTMLElement>('[data-attempt-switcher]')!.parentElement
    expect(slid.mock.calls).toEqual([[{ left: 60, behavior: 'smooth' }]])
    expect(slid.mock.contexts).toEqual([scroller])
    act(() => {
      items(view)[0]!.click()
    })
    expect(slid).toHaveBeenLastCalledWith({ left: -100, behavior: 'smooth' })
    expect(slid.mock.contexts.at(-1)).toBe(scroller)
    act(() => {
      items(view)[1]!.click()
    })
    expect(slid).toHaveBeenCalledTimes(2)
    expect(scrolled).not.toHaveBeenCalled()
  })

  it('moves its sideways scroller without animation when the user asks for reduced motion', () => {
    stubBoxes()
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList)
    mount(<Page attempts={attempts('failed', 'failed', 'passed')} selected={2} />)
    expect(slid).toHaveBeenLastCalledWith({ left: 60, behavior: 'auto' })
  })

  it('moves nothing when no sideways scroller holds the switcher', () => {
    stubBoxes()
    mount(switcher({ attempts: attempts('failed', 'failed', 'passed'), selected: 2 }))
    expect(slid).not.toHaveBeenCalled()
    expect(scrolled).not.toHaveBeenCalled()
  })

  it('has a polite live region from first render, empty until a pick', () => {
    const view = mount(<Page />)
    const region = liveRegion(view)
    expect(region.getAttribute('aria-live')).toBe('polite')
    expect(region.classList.contains('sr-only')).toBe(true)
    expect(region.textContent).toBe('')
    act(() => {
      items(view)[0]!.click()
    })
    expect(liveRegion(view).textContent).toBe('Showing attempt 1')
  })

  it('names the suite in the announcement when a name is given', () => {
    const view = mount(<Page name="checkout suite" />)
    act(() => {
      items(view)[0]!.click()
    })
    expect(liveRegion(view).textContent).toBe('Showing attempt 1 of checkout suite')
  })

  it('is one tab stop that enters at the selected item', () => {
    const view = mount(<Page attempts={attempts('failed', 'passed', 'failed')} selected={1} />)
    const group = view.querySelector<HTMLElement>('[data-attempt-switcher]')!
    const stops = [...view.querySelectorAll<HTMLElement>('[tabindex]')].filter(
      (node) => node.tabIndex >= 0,
    )
    expect(stops).toEqual([group])
    act(() => {
      group.focus()
    })
    expect(document.activeElement).toBe(items(view)[1])
  })

  it('moves with Left and Right, wrapping, and goes to the ends with Home and End', async () => {
    const view = mount(<Page attempts={attempts('failed', 'failed', 'passed')} selected={2} />)
    const [first, middle, last] = items(view) as [HTMLElement, HTMLElement, HTMLElement]
    act(() => {
      last.focus()
    })
    await press(last, 'ArrowRight')
    expect(document.activeElement).toBe(first)
    await press(first, 'ArrowLeft')
    expect(document.activeElement).toBe(last)
    await press(last, 'Home')
    expect(document.activeElement).toBe(first)
    await press(first, 'ArrowRight')
    expect(document.activeElement).toBe(middle)
    await press(middle, 'End')
    expect(document.activeElement).toBe(last)
  })

  it('leaves Up and Down to the page', async () => {
    const view = mount(<Page attempts={attempts('failed', 'failed', 'passed')} selected={1} />)
    const middle = items(view)[1]!
    act(() => {
      middle.focus()
    })
    for (const key of ['ArrowUp', 'ArrowDown']) {
      const event = await press(middle, key)
      expect(event.defaultPrevented).toBe(false)
      expect(document.activeElement).toBe(middle)
    }
  })

  it('keeps focus on the picked item', () => {
    const view = mount(<Page />)
    const first = items(view)[0]!
    act(() => {
      first.focus()
      first.click()
    })
    expect(document.activeElement).toBe(first)
    expect(first.getAttribute('aria-checked')).toBe('true')
  })

  it('draws the earlier-attempt note and the live note only when given', () => {
    const bare = mount(<Page />)
    expect(bare.querySelector('[data-attempts-earlier-note]')).toBeNull()
    expect(bare.querySelector('[data-attempt-summary]')).toBeNull()
    act(() => {
      root?.render(<Page earlierNote="Earlier attempt, kept as evidence." liveNote="Preview" />)
    })
    const note = bare.querySelector<HTMLElement>('[data-attempts-earlier-note]')!
    expect(note.textContent).toBe('Earlier attempt, kept as evidence.')
    expect(note.classList.contains('text-muted-foreground')).toBe(true)
    expect(block(bare).textContent).toContain('Preview')
  })

  it('draws nothing for one attempt', () => {
    const view = mount(<Page attempts={attempts('passed')} selected={0} />)
    expect(view.innerHTML).toBe('')
  })
})
