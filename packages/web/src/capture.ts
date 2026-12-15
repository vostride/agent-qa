import type { Page } from 'playwright-core'
import {
  imageSizeOf,
  wholePixelBound,
  type ShotCapture,
  type ShotCaptureRequest,
} from '@vostride/agent-qa-ctrl/adapter'
import type { Viewport } from '@vostride/agent-qa-schema'
import { finiteNumber } from './coerce.js'
import { generationCandidate } from './generation-candidate.js'
import { readCaptureFacts } from './page/capture-facts.js'

async function captureFacts(page: Page): Promise<ShotCapture['after']> {
  try {
    const raw: unknown = await page.evaluate(readCaptureFacts, generationCandidate())
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const facts: NonNullable<ShotCapture['after']> = {}
    const keys = [
      'generation',
      'scrollX',
      'scrollY',
      'viewportWidth',
      'viewportHeight',
      'contentWidth',
      'contentHeight',
    ] as const
    for (const key of keys) {
      const value = finiteNumber(Reflect.get(raw, key))
      if (value !== undefined) facts[key] = value
    }
    return facts
  } catch {
    return undefined
  }
}

// Playwright compares the full document with the viewport before applying the clip.
function largerThanViewport(facts: ShotCapture['after'], emulated: Viewport | null) {
  const { contentWidth, contentHeight } = facts ?? {}
  const width = emulated?.width ?? facts?.viewportWidth
  const height = emulated?.height ?? facts?.viewportHeight
  if (contentWidth === undefined || contentHeight === undefined) return undefined
  if (width === undefined || height === undefined) return undefined
  return contentWidth > width || contentHeight > height
}

function bounded(size: Viewport | null, maxSide: number) {
  if (!size) return { width: maxSide, height: maxSide }
  return { width: Math.min(size.width, maxSide), height: Math.min(size.height, maxSide) }
}

function pixelArea(x: number, y: number, { width, height }: Viewport) {
  const origin = { x: Math.floor(x), y: Math.floor(y) }
  const whole = {
    width: Math.ceil(x + width) - origin.x,
    height: Math.ceil(y + height) - origin.y,
  }
  return { origin, whole }
}

function captureArea(request: ShotCaptureRequest, pageViewport: Viewport | null) {
  const { maxSide } = request
  if (request.target === 'element') {
    const { box, frameOffsets, scroll, viewport } = request
    let { x, y } = box
    for (const frame of frameOffsets) {
      x += frame.x
      y += frame.y
    }
    const placed = pixelArea(x, y, box)
    const fullPage =
      placed.origin.x < 0 ||
      placed.origin.y < 0 ||
      placed.origin.x + placed.whole.width > viewport.width ||
      placed.origin.y + placed.whole.height > viewport.height
    // A document clip includes the observation's scroll before either edge is rounded.
    const { origin, whole } = fullPage ? pixelArea(x + scroll.x, y + scroll.y, box) : placed
    const clip = { ...origin, ...bounded(whole, maxSide) }
    return { fullPage, origin, whole, clip }
  }

  const fullPage = request.target === 'full-page'
  const whole = fullPage ? null : pageViewport
  const origin = { x: 0, y: 0 }
  // Playwright trims the bound to the live document or native viewport at capture time.
  const clip =
    !whole || whole.width > maxSide || whole.height > maxSide
      ? { ...origin, ...bounded(whole, maxSide) }
      : undefined
  return { fullPage, origin, whole, clip }
}

function measuredSize(size: Viewport, request: ShotCaptureRequest, after: ShotCapture['after']) {
  const fullPage = request.target === 'full-page'
  const side = (pixels: number, measured?: number) => {
    if (pixels < request.maxSide) return pixels
    return measured === undefined ? undefined : Math.max(pixels, measured)
  }
  const width = side(size.width, fullPage ? after?.contentWidth : after?.viewportWidth)
  const height = side(size.height, fullPage ? after?.contentHeight : after?.viewportHeight)
  return width && height ? { width, height } : undefined
}

export async function captureWebShot(
  page: Page,
  input: ShotCaptureRequest,
  timeout: number,
  browserName: 'chromium' | 'firefox' | 'webkit',
): Promise<ShotCapture> {
  const maxSide = wholePixelBound(input.maxSide)
  if (maxSide === undefined) throw new Error('A screenshot needs at least one whole pixel')
  const request = { ...input, maxSide }
  const area = captureArea(request, request.target === 'viewport' ? page.viewportSize() : null)
  // Only Chromium's resize behaviour has been measured.
  const chromium = browserName === 'chromium'
  const checkSize = chromium && area.fullPage
  const beyondBefore = checkSize
    ? largerThanViewport(await captureFacts(page), page.viewportSize())
    : false
  const image = await page.screenshot({
    scale: 'css',
    timeout,
    ...(area.fullPage ? { fullPage: true } : {}),
    ...(area.clip ? { clip: area.clip } : {}),
  })
  const after = await captureFacts(page)
  const beyondAfter = checkSize ? largerThanViewport(after, page.viewportSize()) : false
  const resizeEventSent = chromium && beyondBefore === beyondAfter ? beyondBefore : undefined
  const size = imageSizeOf(image)
  const whole = area.whole ?? measuredSize(size, request, after)
  const { width, height } = size.width && size.height ? size : area.clip ?? area.whole ?? size
  const { x, y } = area.origin
  const origin = area.fullPage
    ? { x: Math.max(0, x), y: Math.max(0, y) }
    : after?.scrollX !== undefined && after.scrollY !== undefined
      ? { x: x + after.scrollX, y: y + after.scrollY }
      : undefined
  return {
    image,
    ...(origin ? { covers: { ...origin, width, height } } : {}),
    ...(whole ? { whole } : {}),
    ...(resizeEventSent !== undefined ? { resizeEventSent } : {}),
    ...(after ? { after } : {}),
  }
}
