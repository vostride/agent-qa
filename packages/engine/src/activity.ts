import type { Page, Request, Response } from 'playwright-core'
import { paints } from './page/settled.ts'

export function isWrite(request: Request) {
  return !['GET', 'HEAD', 'OPTIONS'].includes(request.method())
}

export function activity(page: Page, javaScript: boolean, signal: AbortSignal) {
  const requests = new Map<Request, { status?: number, failed?: boolean }>()
  const pending = new Set<Request>()
  const repeating = new Set<string>()
  function started(request: Request) {
    if (!['document', 'fetch', 'xhr'].includes(request.resourceType()) || request.frame() !== page.mainFrame()) return
    if (request.method() === 'GET' && pending.values().some(r => r.method() === 'GET' && r.url() === request.url())) {
      repeating.add(request.url())
    }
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
    // Aborting a fetch cannot undo a write that has already reached the app.
    const unansweredWrite = isWrite(request) && !entry?.status
    if (entry && (unansweredWrite || request.failure()?.errorText !== 'net::ERR_ABORTED')) entry.failed = true
    finished(request)
  }
  function waiting(request: Request) {
    if (request.isNavigationRequest()) return true
    // A poll on one path says nothing about a sign-in or a page load on another.
    if (request.method() === 'GET' && repeating.has(request.url())) return false
    return !requests.get(request)?.status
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
      } while ((!repeating.size && !polling.aborted) || pending.values().some(waiting))
    },
    [Symbol.dispose]() {
      page.off('request', started).off('response', answered).off('requestfinished', finished).off('requestfailed', failed)
    },
  }
}
