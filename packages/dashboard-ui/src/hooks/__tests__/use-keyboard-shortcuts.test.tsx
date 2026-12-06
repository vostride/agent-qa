// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useKeyboardShortcuts } from '../use-keyboard-shortcuts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('HOOK-DECLINED-KEY-NOT-PREVENTED preserves defaults for simple and compound refusals', () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const declined = vi.fn(() => false)
  const accepted = vi.fn(() => {})
  function Shortcuts() {
    useKeyboardShortcuts({ a: declined, 'shift+a': declined, b: accepted, 'shift+b': accepted })
    return null
  }
  try {
    act(() => root.render(<Shortcuts />))
    for (const shiftKey of [false, true]) {
      for (const key of ['a', 'b']) {
        const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })
        act(() => host.dispatchEvent(event))
        expect(event.defaultPrevented, `${shiftKey}:${key}`).toBe(key === 'b')
      }
    }
    expect(declined).toHaveBeenCalledTimes(2)
    expect(accepted).toHaveBeenCalledTimes(2)
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

it('leaves every key pressed inside a list to the list', () => {
  const host = document.createElement('div')
  host.dataset.where = 'page'
  const list = document.createElement('div')
  list.setAttribute('role', 'listbox')
  const row = document.createElement('div')
  row.setAttribute('role', 'option')
  row.dataset.where = 'row'
  list.appendChild(row)
  document.body.append(host, list)
  const root = createRoot(host)
  const seen: string[] = []
  const record = (event: KeyboardEvent) => {
    seen.push(`${(event.target as HTMLElement).dataset.where ?? ''}:${event.key}`)
  }
  function Shortcuts() {
    useKeyboardShortcuts({ '2': record, r: record, ' ': record, escape: record, 'shift+?': record })
    return null
  }
  try {
    act(() => root.render(<Shortcuts />))
    const keys = [['2', false], ['r', false], [' ', false], ['Escape', false], ['?', true]] as const
    for (const target of [row, host]) {
      for (const [key, shiftKey] of keys) {
        const event = new KeyboardEvent('keydown', {
          key, shiftKey, bubbles: true, cancelable: true,
        })
        act(() => target.dispatchEvent(event))
        expect(event.defaultPrevented, `${target.dataset.where ?? ''}:${key}`).toBe(target === host)
      }
    }
    expect(seen).toEqual(['page:2', 'page:r', 'page: ', 'page:Escape', 'page:?'])
  } finally {
    act(() => root.unmount())
    host.remove()
    list.remove()
  }
})
