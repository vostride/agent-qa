import type { Page, Request, Response } from 'playwright-core'
import { paints } from './page/settled.ts'

export function activity(page: Page, javaScript: boolean, signal: AbortSignal) {
  const requests = new Map<Request, { status?: number, failed?: boolean }>()
  const pending = new Set<Request>()
  let repeated = false
  function started(request: Request) {
    if (request.frame() !== page.mainFrame() || !['document', 'fetch', 'xhr'].includes(request.resourceType())) return
    if (request.method() === 'GET' && pending.values().some(r => r.url() === request.url())) repeated = true
    requests.set(request, {})
    pending.add(request)
  }
  function answered(response: Response) {
    const entry = requests.get(response.request())
    if (entry) entry.status = response.status()
  }
  function finished(request: Request) {
    pending.delete(request)
  }
  function failed(request: Request) {
    const entry = requests.get(request)
    if (entry && request.failure()?.errorText !== 'net::ERR_ABORTED') entry.failed = true
    finished(request)
  }
  page.on('request', started).on('response', answered).on('requestfinished', finished).on('requestfailed', failed)
  return {
    requests,
    async settle() {
      // A script may use a write's status without ever reading the body. Chromium need not
      // report requestfinished then, even after the page has shown the answer.
      const polling = AbortSignal.timeout(750)
      const limit = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
      do {
        await page.waitForLoadState('load', { signal: limit })
        if (!javaScript) return
        const count = requests.size
        await (await page.waitForFunction(paints, undefined, { signal: limit })).dispose()
        if (!pending.size && count === requests.size) return
      } while ((!repeated && !polling.aborted) || pending.values().some(r =>
        r.isNavigationRequest() || (r.method() !== 'GET' && !requests.get(r)?.status)))
    },
    [Symbol.dispose]() {
      page.off('request', started).off('response', answered).off('requestfinished', finished).off('requestfailed', failed)
    },
  }
}
