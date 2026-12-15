export function scrollShotPage(y: number) {
  window.scrollTo(0, y)
}

export function setShotPageHeight(height: number) {
  document.getElementById('fill')!.style.height = `${height}px`
}

export function readLabelAt({ x, y }: { x: number; y: number }) {
  return document.elementFromPoint(x, y)?.getAttribute('aria-label') ?? null
}

export async function readShotPage() {
  // Allow two frames for scroll and resize events queued around the screenshot.
  await new Promise<void>((resolve) =>
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve())),
  )
  const { scrollX, scrollY, resizeEvents, scrollEvents } = window as typeof window & {
    resizeEvents: number
    scrollEvents: number
  }
  return { scrollX, scrollY, resizeEvents, scrollEvents }
}

export async function readCentreColour(bytes: string) {
  const img = document.createElement('img')
  img.src = 'data:image/png;base64,' + bytes
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = img.width
  canvas.height = img.height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('A 2D canvas is required to check the screenshot')
  context.drawImage(img, 0, 0)
  return [...context.getImageData(img.width / 2, img.height / 2, 1, 1).data]
}
