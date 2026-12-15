import type { Page } from 'playwright-core'
import { describe, it, expect, vi } from 'vitest'
import { captureWebScroll } from '../observation.js'

describe('captureWebScroll', () => {
  it('keeps each number the page read gave and no number it did not', async () => {
    const reading = { width: 500, height: 400, offsetX: 0, offsetY: 1 }
    const page = {
      viewportSize: () => ({ width: 800, height: 600 }),
      evaluate: vi
        .fn()
        .mockResolvedValueOnce(reading)
        .mockResolvedValueOnce({ ...reading, offsetY: Infinity })
        .mockResolvedValueOnce({ offsetY: 0, width: '500', height: NaN })
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error('evaluate failed')),
    } as unknown as Page

    expect((await captureWebScroll(page)).measured).toStrictEqual({
      scrollX: 0,
      scrollY: 1,
      viewportWidth: 500,
      viewportHeight: 400,
    })
    const partial = await captureWebScroll(page)
    expect(partial.measured).toStrictEqual({ scrollX: 0, viewportWidth: 500, viewportHeight: 400 })
    expect(partial.scroll.offsetY).toBe(0)
    const zero = await captureWebScroll(page)
    expect(zero.measured).toStrictEqual({ scrollY: 0 })
    expect(zero.viewport).toStrictEqual({ width: 800, height: 600 })
    const noObject = await captureWebScroll(page)
    const failed = await captureWebScroll(page)
    expect(noObject.measured).toStrictEqual({})
    expect(failed.measured).toStrictEqual({})
  })

  it('returns exact window scroll + viewport from the page evaluate', async () => {
    const mockPage = {
      viewportSize: vi.fn().mockReturnValue({ width: 1280, height: 720 }),
      evaluate: vi.fn().mockResolvedValue({
        width: 1280, height: 720,
        offsetX: 40, offsetY: 200,
        contentWidth: 1280, contentHeight: 4000,
      }),
    }

    const result = await captureWebScroll(mockPage as any)

    expect(result.viewport).toEqual({ width: 1280, height: 720 })
    expect(result.scroll).toEqual({
      offsetX: 40, offsetY: 200, contentWidth: 1280, contentHeight: 4000,
    })
  })

  it('degrades to viewport size + zero scroll when evaluate fails', async () => {
    const mockPage = {
      viewportSize: vi.fn().mockReturnValue({ width: 800, height: 600 }),
      evaluate: vi.fn().mockRejectedValue(new Error('evaluate failed')),
    }

    const result = await captureWebScroll(mockPage as any)

    expect(result.viewport).toEqual({ width: 800, height: 600 })
    expect(result.scroll).toEqual({ offsetX: 0, offsetY: 0, contentWidth: 0, contentHeight: 0 })
  })
})
