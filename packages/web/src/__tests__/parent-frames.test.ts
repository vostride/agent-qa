// A pointer target inside an iframe is asked about in its parent frame; a read there that cannot
// answer refuses nothing. On a stub of the page's `getByRef`, with no browser.
import { describe, expect, it, vi } from 'vitest'
import type { Page } from 'playwright-core'
import { readFrameHit } from '../page/target-state.js'
import { PAGE_TEXT_BOUND, checkParentFrames } from '../target-check.js'
import type { TargetCheck } from '../target-check.js'
import type { RefEntry } from '../types.js'

const ENTRY: RefEntry = {
  page: 1,
  attempt: 0,
  frame: 'e4',
  generation: 1_000,
  observation: 1,
  nativeRef: 'f1e7',
  role: 'button',
  name: 'Pay',
}

const CLEAR: TargetCheck = { outcome: 'clear', point: { x: 30, y: 40 }, scrolled: false }

function pageAnswering(evaluate: (...args: unknown[]) => Promise<unknown>) {
  const read = vi.fn(evaluate)
  const getByRef = vi.fn(() => ({ evaluate: read }))
  return { page: { getByRef } as unknown as Page, getByRef, read }
}

function timedOut(): Error {
  const error = new Error('locator.evaluate: Timeout 2000ms exceeded.')
  error.name = 'TimeoutError'
  return error
}

describe('a pointer target tested in its parent frame', () => {
  it('a parent-frame read that throws returns the check it was handed, after asking the parent with the point and the page text bound', async () => {
    const { page, getByRef, read } = pageAnswering(async () => {
      throw new Error('Execution context was destroyed')
    })

    const check = await checkParentFrames(page, ENTRY, 'pointer', CLEAR, 2_000)

    expect(check).toBe(CLEAR)
    expect(getByRef).toHaveBeenCalledWith('e4')
    expect(read).toHaveBeenCalledWith(
      readFrameHit,
      { point: { x: 30, y: 40 }, textBound: PAGE_TEXT_BOUND },
      { timeout: 2_000 },
    )
  })

  it('a parent-frame read that runs out of its bound returns the check it was handed', async () => {
    const { page } = pageAnswering(async () => {
      throw timedOut()
    })

    expect(await checkParentFrames(page, ENTRY, 'hover', CLEAR, 2_000)).toBe(CLEAR)
  })

  it('a parent-frame read that answers something that is no object returns the check it was handed', async () => {
    const { page } = pageAnswering(async () => 'covered')

    expect(await checkParentFrames(page, ENTRY, 'pointer', CLEAR, 2_000)).toBe(CLEAR)
  })

  it('a check with no point is returned as it is, and no parent frame is read', async () => {
    const { page, getByRef, read } = pageAnswering(async () => ({ hit: false }))
    const noPoint: TargetCheck = { outcome: 'clear', scrolled: true }

    expect(await checkParentFrames(page, ENTRY, 'pointer', noPoint, 2_000)).toBe(noPoint)
    expect(getByRef).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })
})
