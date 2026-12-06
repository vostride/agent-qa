// @vitest-environment jsdom
// `data-*` attributes carry raw words, not labels, because DOM cells address the built bundle.

import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { LIVE_STEP_GLYPHS } from '@/components/live-step-row'
import {
  AttemptPicker,
  type AttemptPickerAttempt,
  type AttemptPickerProps,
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

function press(target: HTMLElement, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  act(() => {
    target.focus()
    target.dispatchEvent(event)
  })
  return event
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
