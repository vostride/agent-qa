// @vitest-environment jsdom
// `data-*` attributes carry raw words, not labels, because DOM cells address the built bundle.

import { act, createElement, useState, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { LIVE_STEP_GLYPHS } from '@/components/live-step-row'
import {
  AttemptPicker,
  AttemptsBlock,
  type AttemptPickerAttempt,
  type AttemptPickerProps,
  type AttemptsBlockProps,
} from '@/components/run-detail/attempt-picker'
import { formatDuration } from '@/lib/utils'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {}
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}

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

const THREE: readonly AttemptPickerAttempt[] = [
  { attempt: 0, outcome: 'timeout', durationMs: 120_000 },
  { attempt: 1, outcome: 'failed', durationMs: 38_000 },
  { attempt: 2, outcome: 'passed', durationMs: 41_000 },
]

const LATER: AttemptPickerAttempt = { attempt: 1, outcome: 'passed', durationMs: 41_000 }

function picker(props: Partial<AttemptPickerProps> = {}): ReactElement {
  return (
    <AttemptPicker
      handle={0}
      attempts={THREE}
      selected={2}
      onPick={() => {}}
      {...props}
    />
  )
}

function triggerOf(view: HTMLElement): HTMLElement {
  const trigger = view.querySelector<HTMLElement>('[data-attempt-switcher]')
  expect(trigger, 'the picker trigger').not.toBeNull()
  return trigger!
}

function glyphPaths(glyph: keyof typeof LIVE_STEP_GLYPHS): string {
  const holder = document.createElement('div')
  holder.innerHTML = renderToStaticMarkup(createElement(LIVE_STEP_GLYPHS[glyph]))
  return holder.querySelector('svg')?.innerHTML ?? ''
}

// A row starts with the check of the selected row; its own glyph is in its text.
function glyphOf(holder: Element): SVGElement {
  const text =
    holder.getAttribute('role') === 'option'
      ? holder.querySelector(':scope > span:last-child')
      : holder
  const glyph = text?.querySelector<SVGElement>('svg')
  expect(glyph, 'the outcome glyph').not.toBeNull()
  return glyph!
}

// The trigger's value in order: the glyph, the label, the hidden word, "Latest".
function valueParts(trigger: HTMLElement): string[] {
  const value = trigger.querySelector('[data-slot="select-value"]')
  expect(value, 'the trigger value').not.toBeNull()
  return [...value!.children].map((child) =>
    child.tagName.toLowerCase() === 'svg' ? 'glyph' : (child.textContent ?? ''),
  )
}

// A row's text in order; the row's end is its outcome word and its duration cell.
function rowParts(option: HTMLElement): (string | string[])[] {
  const text = option.querySelector(':scope > span:last-child')
  expect(text, 'the row text').not.toBeNull()
  return [...text!.children].map((child) =>
    child.tagName.toLowerCase() === 'svg'
      ? 'glyph'
      : child.classList.contains('ml-auto')
        ? [...child.children].map((part) => part.textContent ?? '')
        : (child.textContent ?? ''),
  )
}

function attemptAttributes(element: Element): string[] {
  return element.getAttributeNames().filter((name) => name.startsWith('data-attempt'))
}

function press(target: HTMLElement, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  act(() => {
    target.focus()
    target.dispatchEvent(event)
  })
  return event
}

// Radix moves focus into the open list and back to the trigger on a later task.
async function nextTask() {
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
}

function openList(view: HTMLElement): HTMLElement[] {
  press(triggerOf(view), 'Enter')
  return [...document.body.querySelectorAll<HTMLElement>('[role="option"]')]
}

function choose(option: HTMLElement) {
  act(() => {
    option.focus()
    option.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    )
  })
}

describe('the attempt picker', () => {
  it('shows the latest attempt on its trigger: glyph, label, hidden word and Latest', () => {
    const view = mount(picker({ handle: 4 }))
    const trigger = triggerOf(view)
    expect(trigger.getAttribute('role')).toBe('combobox')
    expect(trigger.getAttribute('data-attempt-switcher')).toBe('4')
    expect(trigger.getAttribute('data-attempt-selected')).toBe('3')
    expect(trigger.getAttribute('data-attempt-outcome')).toBe('passed')
    expect(trigger.hasAttribute('data-attempt-earlier')).toBe(false)
    expect(valueParts(trigger)).toEqual(['glyph', 'Attempt 3', 'passed', 'Latest'])
    const value = trigger.querySelector('[data-slot="select-value"]')!
    expect(value.children[2]!.classList.contains('sr-only')).toBe(true)
    expect(value.children[3]!.classList.contains('text-muted-foreground')).toBe(true)
    const glyph = glyphOf(value)
    expect(glyph.innerHTML).toBe(glyphPaths('passed'))
    expect(glyph.getAttribute('aria-hidden')).toBe('true')
    expect(glyph.classList.contains('size-3.5')).toBe(true)
    expect(glyph.classList.contains('text-emerald-500')).toBe(true)
  })

  it('is a small trigger of one size whose label never wraps', () => {
    const trigger = triggerOf(mount(picker()))
    expect(trigger.getAttribute('data-size')).toBe('sm')
    const size = ['h-8', 'w-fit', 'shrink-0', 'gap-2', 'px-2', 'text-xs', 'whitespace-nowrap']
    for (const word of size) {
      expect(trigger.classList.contains(word), word).toBe(true)
    }
    for (const word of ['focus-visible:ring-[3px]', 'focus-visible:ring-ring/50']) {
      expect(trigger.classList.contains(word), word).toBe(true)
    }
  })

  it('marks an earlier attempt by the trigger alone: the attribute, the tint and no Latest', () => {
    const trigger = triggerOf(mount(picker({ selected: 0 })))
    expect(trigger.getAttribute('data-attempt-selected')).toBe('1')
    expect(trigger.getAttribute('data-attempt-outcome')).toBe('timeout')
    expect(trigger.getAttribute('data-attempt-earlier')).toBe('')
    expect(valueParts(trigger)).toEqual(['glyph', 'Attempt 1', 'timed out'])
    const earlierLook = [...trigger.classList].filter((word) =>
      word.includes('data-[attempt-earlier]:'),
    )
    expect(earlierLook.sort()).toEqual([
      'dark:data-[attempt-earlier]:bg-primary/10',
      'dark:data-[attempt-earlier]:hover:bg-primary/10',
      'data-[attempt-earlier]:bg-primary/10',
      'data-[attempt-earlier]:inset-ring-1',
      'data-[attempt-earlier]:inset-ring-primary/30',
    ])
  })

  it('reads a selection that names no kept attempt as the last', () => {
    const trigger = triggerOf(mount(picker({ selected: 7 })))
    expect(trigger.getAttribute('data-attempt-selected')).toBe('3')
    expect(valueParts(trigger)).toEqual(['glyph', 'Attempt 3', 'passed', 'Latest'])
  })

  it.each([[[]], [[LATER]]])('draws nothing for fewer than two attempts', (kept) => {
    const view = mount(picker({ attempts: kept, selected: 0 }))
    expect(view.innerHTML).toBe('')
  })

  it('lists one row per attempt, newest first, the first marked Latest', () => {
    const rows = openList(mount(picker()))
    expect(rows.map((row) => row.getAttribute('data-attempt'))).toEqual(['3', '2', '1'])
    expect(rows.map((row) => row.getAttribute('data-attempt-outcome'))).toEqual([
      'passed',
      'failed',
      'timeout',
    ])
    expect(rows[0]!.getAttribute('data-attempt-latest')).toBe('')
    expect(rows.map(rowParts)).toEqual([
      ['glyph', 'Attempt 3', 'Latest', ['passed', formatDuration(41_000)]],
      ['glyph', 'Attempt 2', ['failed', formatDuration(38_000)]],
      ['glyph', 'Attempt 1', ['timed out', formatDuration(120_000)]],
    ])
    expect(rows[0]!.getAttribute('data-state')).toBe('checked')
  })

  it('draws a timed-out attempt with the failed glyph in the failed tone', () => {
    const rows = openList(mount(picker()))
    const glyph = glyphOf(rows[2]!)
    expect(glyph.innerHTML).toBe(glyphPaths('failed'))
    expect(glyph.classList.contains('text-red-500')).toBe(true)
  })

  it.each([
    ['passed', 'passed', 'text-emerald-500', 'passed'],
    ['failed', 'failed', 'text-red-500', 'failed'],
    ['timeout', 'failed', 'text-red-500', 'timed out'],
    ['healed', 'healed', 'text-amber-500', 'healed'],
    ['cancelled', 'cancelled', 'text-muted-foreground', 'cancelled'],
    ['skipped', 'skipped', 'text-muted-foreground', 'skipped'],
    ['running', 'running', 'text-blue-500', 'running'],
  ] as const)(
    'draws an attempt ending %s with its glyph, tone and word',
    (outcome, shape, tone, word) => {
      const view = mount(picker({ attempts: [{ attempt: 0, outcome }, LATER], selected: 0 }))
      const trigger = triggerOf(view)
      expect(trigger.getAttribute('data-attempt-outcome')).toBe(outcome)
      expect(valueParts(trigger)).toEqual(['glyph', 'Attempt 1', word])
      const row = openList(view)[1]!
      expect(row.getAttribute('data-attempt-outcome')).toBe(outcome)
      expect(rowParts(row)).toEqual(['glyph', 'Attempt 1', [word, '']])
      for (const glyph of [glyphOf(trigger), glyphOf(row)]) {
        expect(glyph.innerHTML).toBe(glyphPaths(shape))
        expect(glyph.classList.contains(tone), tone).toBe(true)
      }
    },
  )

  it('opens its list in a popper on the trigger’s start, at least 224px wide', () => {
    openList(mount(picker()))
    const list = document.body.querySelector<HTMLElement>('[data-slot="select-content"]')
    expect(list, 'the open list').not.toBeNull()
    expect(list!.classList.contains('min-w-56')).toBe(true)
    expect(list!.getAttribute('data-align')).toBe('start')
  })

  it('ends each row with its outcome word and its duration in a fixed cell', () => {
    const rows = openList(mount(picker()))
    const end = rows[1]!.querySelector<HTMLElement>('.ml-auto')!
    for (const word of ['flex', 'items-center', 'gap-2', 'pl-4', 'text-muted-foreground']) {
      expect(end.classList.contains(word), word).toBe(true)
    }
    const cell = end.lastElementChild!
    for (const word of ['min-w-12', 'text-right', 'tabular-nums']) {
      expect(cell.classList.contains(word), word).toBe(true)
    }
    expect(rows[1]!.classList.contains('text-xs')).toBe(true)
    expect(rows[1]!.classList.contains('*:[span]:last:flex-1')).toBe(true)
  })

  it('leaves the duration cell empty for an attempt with no duration', () => {
    const rows = openList(
      mount(picker({ attempts: [{ attempt: 0, outcome: 'failed' }, LATER], selected: 1 })),
    )
    expect(rows.map(rowParts)).toEqual([
      ['glyph', 'Attempt 2', 'Latest', ['passed', formatDuration(41_000)]],
      ['glyph', 'Attempt 1', ['failed', '']],
    ])
  })

  it('draws an attempt with no outcome with the dashed glyph and its duration alone', () => {
    const view = mount(
      picker({ attempts: [{ attempt: 0, durationMs: 5_000 }, LATER], selected: 0 }),
    )
    const trigger = triggerOf(view)
    expect(valueParts(trigger)).toEqual(['glyph', 'Attempt 1'])
    expect(glyphOf(trigger).innerHTML).toBe(glyphPaths('pending'))
    expect(glyphOf(trigger).classList.contains('text-muted-foreground')).toBe(true)
    const rows = openList(view)
    expect(rowParts(rows[1]!)).toEqual(['glyph', 'Attempt 1', [formatDuration(5_000)]])
    expect(glyphOf(rows[1]!).innerHTML).toBe(glyphPaths('pending'))
    expect(attemptAttributes(trigger)).toEqual([
      'data-attempt-switcher',
      'data-attempt-selected',
      'data-attempt-earlier',
    ])
    expect(attemptAttributes(rows[1]!)).toEqual(['data-attempt'])
  })

  it('ends each row with the outcome word alone when durations are switched off', () => {
    const rows = openList(mount(picker({ showDuration: false })))
    expect(rows.map(rowParts)).toEqual([
      ['glyph', 'Attempt 3', 'Latest', ['passed']],
      ['glyph', 'Attempt 2', ['failed']],
      ['glyph', 'Attempt 1', ['timed out']],
    ])
  })

  it('draws the attempt that is running as running on the trigger and its row', () => {
    const view = mount(
      picker({
        attempts: [{ attempt: 0, outcome: 'failed' }, { attempt: 1 }],
        selected: 1,
        runningAttempt: 1,
      }),
    )
    const trigger = triggerOf(view)
    expect(trigger.getAttribute('data-attempt-outcome')).toBe('running')
    expect(valueParts(trigger)).toEqual(['glyph', 'Attempt 2', 'running', 'Latest'])
    expect(glyphOf(trigger).innerHTML).toBe(glyphPaths('running'))
    expect(glyphOf(trigger).classList.contains('text-blue-500')).toBe(true)
    const rows = openList(view)
    expect(rows[0]!.getAttribute('data-attempt-outcome')).toBe('running')
    expect(rowParts(rows[0]!)).toEqual(['glyph', 'Attempt 2', 'Latest', ['running', '']])
    expect(glyphOf(rows[0]!).innerHTML).toBe(glyphPaths('running'))
  })

  it('names the trigger by the attempts, or by the suite when a name is given', () => {
    expect(triggerOf(mount(picker())).getAttribute('aria-label')).toBe('Attempts')
    act(() => {
      root?.render(picker({ name: 'checkout suite' }))
    })
    expect(triggerOf(container!).getAttribute('aria-label')).toBe('Attempts of checkout suite')
  })

  it('picking another attempt from the list calls the pick handler once, zero-based', () => {
    const onPick = vi.fn()
    const rows = openList(mount(picker({ onPick })))
    choose(rows[2]!)
    expect(onPick).toHaveBeenCalledTimes(1)
    expect(onPick).toHaveBeenCalledWith(0)
  })

  it('picking the attempt that is already selected calls nothing', () => {
    const onPick = vi.fn()
    const rows = openList(mount(picker({ onPick })))
    choose(rows[0]!)
    expect(onPick).not.toHaveBeenCalled()
    expect(triggerOf(container!).getAttribute('data-attempt-selected')).toBe('3')
  })

  it('stops a character key on the closed trigger from picking an attempt', () => {
    const onPick = vi.fn()
    const view = mount(picker({ onPick }))
    const event = press(triggerOf(view), 'a')
    expect(event.defaultPrevented).toBe(true)
    expect(onPick).not.toHaveBeenCalled()
    expect(triggerOf(view).getAttribute('data-attempt-selected')).toBe('3')
    expect(triggerOf(view).getAttribute('aria-expanded')).toBe('false')
  })

  it.each([' ', 'Enter', 'ArrowDown', 'ArrowUp'])('opens the list on %j', (key) => {
    const view = mount(picker())
    press(triggerOf(view), key)
    expect(triggerOf(view).getAttribute('aria-expanded')).toBe('true')
  })

  it('is one tab stop that opens on the selected row and has focus back after a pick', async () => {
    const view = mount(picker({ selected: 1 }))
    const trigger = triggerOf(view)
    const stops = [...view.querySelectorAll<HTMLElement>('button, [tabindex]')].filter(
      (element) => element.tabIndex >= 0,
    )
    expect(stops).toEqual([trigger])
    const rows = openList(view)
    await nextTask()
    expect(document.activeElement?.getAttribute('data-attempt')).toBe('2')
    choose(rows[2]!)
    await nextTask()
    expect(document.activeElement).toBe(trigger)
  })

  it.each([
    ['the selected row', [], '2'],
    ['an earlier row', ['ArrowDown'], '1'],
  ] as const)(
    'keeps focus on %s when a newer attempt starts and is followed while the list is open',
    async (_row, keys, focused) => {
      const running = (count: number): AttemptPickerAttempt[] =>
        Array.from({ length: count }, (_, attempt) =>
          attempt < count - 1 ? { attempt, outcome: 'failed' } : { attempt },
        )
      const view = mount(picker({ attempts: running(2), selected: 1, runningAttempt: 1 }))
      openList(view)
      await nextTask()
      for (const key of keys) press(document.activeElement as HTMLElement, key)
      await nextTask()
      expect(document.activeElement?.getAttribute('data-attempt')).toBe(focused)

      act(() => {
        root?.render(picker({ attempts: running(3), selected: 2, runningAttempt: 2 }))
      })
      await nextTask()
      await nextTask()

      const rows = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')]
      expect(rows.map((row) => row.getAttribute('data-attempt'))).toEqual(['3', '2', '1'])
      expect(triggerOf(view).getAttribute('data-attempt-selected')).toBe('3')
      expect(document.activeElement?.getAttribute('data-attempt')).toBe(focused)
    },
  )

  it('opens on the selected row after a newer attempt starts as the list opens again', async () => {
    const two: AttemptPickerAttempt[] = [{ attempt: 0, outcome: 'failed' }, { attempt: 1 }]
    const three: AttemptPickerAttempt[] = [
      { attempt: 0, outcome: 'failed' },
      { attempt: 1, outcome: 'failed' },
      { attempt: 2 },
    ]
    const view = mount(picker({ attempts: two, selected: 1, runningAttempt: 1 }))
    openList(view)
    await nextTask()
    press(document.activeElement as HTMLElement, 'ArrowDown')
    await nextTask()
    expect(document.activeElement?.getAttribute('data-attempt')).toBe('1')
    press(document.activeElement as HTMLElement, 'Escape')
    await nextTask()
    expect(document.activeElement).toBe(triggerOf(view))

    openList(view)
    act(() => {
      root?.render(picker({ attempts: three, selected: 2, runningAttempt: 2 }))
    })
    await nextTask()
    await nextTask()

    expect(triggerOf(view).getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement?.getAttribute('data-attempt')).toBe('3')
  })

  it.each([
    ['ArrowLeft', {}],
    ['ArrowRight', {}],
    ['r', { metaKey: true }],
    ['f', { ctrlKey: true }],
  ] as const)('leaves %j with %o on the closed trigger to the browser', (key, init) => {
    const onPick = vi.fn()
    const view = mount(picker({ onPick }))
    const event = press(triggerOf(view), key, init)
    expect(event.defaultPrevented).toBe(false)
    expect(onPick).not.toHaveBeenCalled()
  })
})

function Block(props: Partial<AttemptsBlockProps>) {
  const [selected, setSelected] = useState(2)
  return (
    <AttemptsBlock
      variant="pane"
      handle={0}
      attempts={THREE}
      selected={selected}
      onPick={setSelected}
      {...props}
    />
  )
}

const RUNNING_SECOND: readonly AttemptPickerAttempt[] = [
  { attempt: 0, outcome: 'failed' },
  { attempt: 1 },
]
const RUNNING_THIRD: readonly AttemptPickerAttempt[] = [
  { attempt: 0, outcome: 'failed' },
  { attempt: 1, outcome: 'failed' },
  { attempt: 2 },
]

// As the live page: the selection follows the newest attempt until an earlier one is picked.
function Following({ attempts }: { readonly attempts: readonly AttemptPickerAttempt[] }) {
  const [picked, setPicked] = useState<number>()
  const last = attempts.at(-1)!.attempt
  return (
    <AttemptsBlock
      variant="pane"
      handle={0}
      attempts={attempts}
      runningAttempt={last}
      selected={picked ?? last}
      onPick={(attempt) => {
        setPicked(attempt === last ? undefined : attempt)
      }}
    />
  )
}

function blockOf(view: HTMLElement): HTMLElement {
  const block = view.querySelector<HTMLElement>('[data-attempts-block]')
  expect(block, 'the attempts block').not.toBeNull()
  return block!
}

function liveRegion(block: HTMLElement): HTMLElement {
  const region = block.querySelector<HTMLElement>('[role="status"]')
  expect(region, 'the live region').not.toBeNull()
  return region!
}

describe('the attempts block', () => {
  it('is one row: the unit name, the trigger, the trailing content and the live region', () => {
    const view = mount(
      <Block unitName="checkout suite" trailing={<span data-member-filter="">filter</span>} />,
    )
    const block = blockOf(view)
    for (const word of ['flex', 'shrink-0', 'items-center', 'gap-2', 'px-3', 'py-2']) {
      expect(block.classList.contains(word), word).toBe(true)
    }
    const parts = [...block.children]
    expect(
      parts.map((part) =>
        part.hasAttribute('data-attempt-switcher')
          ? 'trigger'
          : part.hasAttribute('data-member-filter')
            ? 'trailing'
            : part.getAttribute('role') === 'status'
              ? 'live region'
              : 'name',
      ),
    ).toEqual(['name', 'trigger', 'trailing', 'live region'])
    const name = parts[0]!
    expect(name.textContent).toBe('checkout suite')
    expect(name.getAttribute('title')).toBe('checkout suite')
    for (const word of ['min-w-0', 'truncate', 'text-xs', 'font-medium', 'text-foreground']) {
      expect(name.classList.contains(word), word).toBe(true)
    }
  })

  it('has a polite live region from first render, empty until the shown attempt changes', () => {
    const region = liveRegion(blockOf(mount(<Block />)))
    expect(region.getAttribute('aria-live')).toBe('polite')
    expect(region.classList.contains('sr-only')).toBe(true)
    expect(region.textContent).toBe('')
    act(() => {
      root?.unmount()
    })
    container?.remove()
    expect(liveRegion(blockOf(mount(<Block selected={0} />))).textContent).toBe('')
  })

  it('announces an attempt selected without a pick', () => {
    const shown = (selected: number) => (
      <AttemptsBlock
        variant="pane"
        handle={0}
        attempts={THREE}
        selected={selected}
        onPick={() => {}}
      />
    )
    const view = mount(shown(2))
    act(() => {
      root?.render(shown(0))
    })
    expect(liveRegion(blockOf(view)).textContent).toBe('Showing attempt 1')
    act(() => {
      root?.render(shown(1))
    })
    expect(liveRegion(blockOf(view)).textContent).toBe('Showing attempt 2')
  })

  it('says nothing when the page follows a newer attempt, and announces a later pick of an attempt it announced before', () => {
    const view = mount(<Following attempts={RUNNING_SECOND} />)
    choose(openList(view)[1]!)
    expect(liveRegion(blockOf(view)).textContent).toBe('Showing attempt 1')
    choose(openList(view)[0]!)
    expect(liveRegion(blockOf(view)).textContent).toBe('Showing attempt 2')

    act(() => {
      root?.render(<Following attempts={RUNNING_THIRD} />)
    })
    expect(triggerOf(view).getAttribute('data-attempt-selected')).toBe('3')
    expect(liveRegion(blockOf(view)).textContent).toBe('')

    choose(openList(view)[1]!)
    expect(triggerOf(view).getAttribute('data-attempt-selected')).toBe('2')
    expect(liveRegion(blockOf(view)).textContent).toBe('Showing attempt 2')
  })

  it('keeps its sentence while a newer attempt starts under a picked earlier attempt', () => {
    const view = mount(<Following attempts={RUNNING_SECOND} />)
    choose(openList(view)[1]!)
    expect(liveRegion(blockOf(view)).textContent).toBe('Showing attempt 1')

    act(() => {
      root?.render(<Following attempts={RUNNING_THIRD} />)
    })
    expect(triggerOf(view).getAttribute('data-attempt-selected')).toBe('1')
    expect(liveRegion(blockOf(view)).textContent).toBe('Showing attempt 1')
  })

  it('announces a pick of another attempt', () => {
    const view = mount(<Block />)
    choose(openList(view)[2]!)
    expect(liveRegion(blockOf(view)).textContent).toBe('Showing attempt 1')
    expect(triggerOf(view).getAttribute('data-attempt-selected')).toBe('1')
  })

  it('names the suite in the announcement when the picker has a name', () => {
    const view = mount(<Block name="checkout suite" />)
    choose(openList(view)[2]!)
    expect(liveRegion(blockOf(view)).textContent).toBe('Showing attempt 1 of checkout suite')
  })

  it('announces nothing for a pick of the selected attempt', () => {
    const onPick = vi.fn()
    const view = mount(<Block onPick={onPick} />)
    choose(openList(view)[0]!)
    expect(liveRegion(blockOf(view)).textContent).toBe('')
    expect(onPick).not.toHaveBeenCalled()
  })

  it('takes the pane chrome, which may wrap, or the tree chrome, which does not', () => {
    const pane = blockOf(mount(<Block variant="pane" />))
    for (const word of ['border-b', 'flex-wrap']) {
      expect(pane.classList.contains(word), word).toBe(true)
    }
    act(() => {
      root?.render(<Block variant="tree" />)
    })
    const tree = blockOf(container!)
    for (const word of ['mt-3', 'border-y', 'border-border/60', 'bg-muted/15', 'flex-nowrap']) {
      expect(tree.classList.contains(word), word).toBe(true)
    }
  })

  it('draws the trailing content alone for a unit with one attempt, and nothing without it', () => {
    const one = [THREE[2]!]
    const view = mount(
      <Block attempts={one} trailing={<span data-member-filter="">filter</span>} />,
    )
    expect(view.innerHTML).toBe('<span data-member-filter="">filter</span>')
    act(() => {
      root?.render(<Block attempts={one} />)
    })
    expect(container!.innerHTML).toBe('')
  })
})
