import { setTimeout } from 'node:timers/promises'
import type { ElementHandle, Page, Request } from 'playwright-core'
import { watchPresses } from './page/input.ts'

type Options = { signal: AbortSignal, timeout: number | undefined }
type Tab = { page: Page, javaScript: boolean, documentId(): string, submissions(): number }
type Questions = { readonly asked: boolean, again(): void }

// Two quick clicks at one point, as with a mouse. The second one lands on whatever is there by then.
export function doubleClick(tab: Tab, requests: ReadonlyMap<Request, unknown>, questions: Questions) {
  const { page, javaScript } = tab
  const initial = tab.documentId()
  const submissions = tab.submissions()
  const earlier = requests.size
  const presses: number[] = []
  let over = false
  let left = false
  const submitted = () => tab.submissions() - submissions
  const forms = () => requests.keys().drop(earlier).filter(request => request.isNavigationRequest() &&
    request.frame() === page.mainFrame() && !request.redirectedFrom()).toArray().length
  return {
    // Whether the second click was made, or something else took its place
    get over() { return over },
    // Why the two clicks don't show what happens to two requests
    get unproven() {
      // Without scripts nothing tells the time, but then a click can’t send two requests that would pass for both.
      if (left || presses[1]! - presses[0]! >= 500) return 'too slow'
      if (submitted() > forms()) return 'one form'
    },
    async click(element: ElementHandle<Element>, used: () => Promise<boolean | undefined>, handles: AsyncDisposableStack, options: Options) {
      const { promise: pressed, resolve } = Promise.withResolvers<void>()
      if (javaScript) {
        const watcher = handles.use(await element.evaluateHandle(watchPresses, (time: number) => {
          presses.push(time)
          resolve()
        }, { exposeFunctions: true }))
        handles.defer(async () => {
          try {
            await watcher.evaluate(state => state.stop())
          } catch {
            // Another page has taken its place.
          }
        })
      }
      // Without scripts nothing hears the press, and waiting for the next page would mean waiting for the answer.
      const first = element.click({ ...options, noWaitAfter: !javaScript })
      await Promise.race([pressed, first])
      // The page changed right before the click and never got it.
      if (javaScript && !presses.length && await used() === false) return first
      const limit = AbortSignal.timeout(350)
      await setTimeout(200, undefined, options)
      // Chromium sends just one form for both clicks if the first has not left yet.
      while (requests.size === earlier && !questions.asked && !limit.aborted) await setTimeout(20, undefined, options)
      over = true
      // Chromium drops all input while a question is open. Once it has been answered, nobody clicks again.
      if (questions.asked) return first
      left = tab.documentId() !== initial
      if (left) return first
      questions.again()
      await Promise.all([first, page.mouse.down({ clickCount: 2 }), page.mouse.up({ clickCount: 2 })])
      // The second form leaves only after Chromium has given up the first one. Without scripts there always is one,
      // even if a busy computer has not heard of it yet.
      const patience = AbortSignal.timeout(1000)
      while (forms() < (javaScript ? submitted() : 2) && !patience.aborted) await setTimeout(20, undefined, options)
    },
  }
}
