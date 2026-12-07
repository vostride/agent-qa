import { describe, it, expect, vi } from 'vitest'
import { captureWebScroll } from '../observation.js'

describe('captureWebScroll', () => {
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
