import { addAbortListener } from 'node:events'
import { AxeBuilder } from '@axe-core/playwright'
import type { Scan, Violation } from '@vostride/protocol/facts'
import type { Page } from 'playwright-core'
import { tabFor, type Person } from './context.ts'
import { describeTargets, usesScriptStyles } from './page/accessibility.ts'
import { pageDetails, privateFields } from './page/fields.ts'

type Visit = Pick<Scan, 'as' | 'path' | 'step' | 'id'> & { tab?: string, signal: AbortSignal }
type Evidence = { scan: Scan, picture?: Buffer }

async function check(page: Page, signal: AbortSignal): Promise<Violation[]> {
  // Axe opens another page to put the results of several frames together. That takes longer than the check itself.
  const { violations } = await new AxeBuilder({ page }).options({ resultTypes: ['violations'], ancestry: true })
    .setLegacyMode(page.frames().length === 1).analyze()
  signal.throwIfAborted()
  const nodes = violations.flatMap(rule => rule.nodes.map(node => ({ rule, node })))
  if (!nodes.length) return []
  const targets = nodes.map(({ node }) => node.target)
  const labels = await page.evaluate(describeTargets, { targets, privateFields })
  return nodes.map(({ rule, node }, index) => {
    // An attribute selector can contain a form value. Keep the structural path instead.
    const selector = node.target.flat().some(part => part.includes('[')) ? node.ancestry! : node.target
    const target = selector.map(part => typeof part === 'string' ? part : part.join(' >>> '))
    const data = node.any.find(check => check.id === 'color-contrast')?.data
    const actual = data?.contrastRatio
    const required = Number.parseFloat(data?.expectedContrastRatio)
    return {
      rule: rule.id, target, ...labels[index]!, reason: node.failureSummary ?? rule.help,
      ...(Number.isFinite(actual) && Number.isFinite(required) && { actual, required }),
    }
  })
}

// The worker saves the PNG in the attempt directory and adds its name to scan.kept.
export async function scan(person: Person, { as, path, tab, step, id, signal }: Visit): Promise<Evidence> {
  const here = { as, path, ...(step && { step }), ...(id && { id }) }
  const failed = (reason: string): Evidence => ({ scan: { ...here, state: 'failed', reason } })
  const limit = AbortSignal.any([signal, AbortSignal.timeout(5000)])
  const { promise, reject } = Promise.withResolvers<never>()
  signal.throwIfAborted()
  using _ = addAbortListener(limit, () => reject(limit.reason))
  const during = <T>(work: Promise<T>) => Promise.race([work, promise])

  try {
    const { page, visits, state, javaScript, session } = await during(tabFor(person, tab))
    const current = visits()
    const url = new URL(page.url())
    here.path = url.pathname + url.search + url.hash
    const { status, scriptErrors } = state()
    if (status && status >= 500) return failed(`The page returned HTTP ${status}.`)
    if (scriptErrors.length && (await during(page.locator(privateFields).evaluateAll(pageDetails))).empty) {
      return failed('A script error left the page empty.')
    }

    if (!javaScript) {
      // Enabling timers also changes which CSS rules apply in Chromium.
      const affected = await during(Promise.all(page.frames().map(frame =>
        frame.locator('style, link[rel~="stylesheet"], [style]').evaluateAll(usesScriptStyles))))
      if (affected.some(Boolean)) return failed('The page uses different styles with scripts off.')
    }
    const disableScripts = (value: boolean) => during(session.send('Emulation.setScriptExecutionDisabled', { value }))
    let violations: Violation[]
    try {
      if (!javaScript) {
        // Axe needs timers. Chromium ignores false until this session has set true.
        await disableScripts(true)
        await disableScripts(false)
      }
      violations = await during(check(page, limit))
    } finally {
      // Detaching this session would re-enable scripts on the current document.
      if (!javaScript) await disableScripts(true)
    }
    const picture = violations.length ? await during(person.picture(tab)) : undefined
    if (visits() !== current) return failed('The page changed during the accessibility check.')
    return { scan: { ...here, state: 'complete', status, violations }, ...(picture && { picture }) }
  } catch {
    signal.throwIfAborted()
    return failed(limit.aborted ? 'The accessibility check timed out.' : 'The accessibility check failed.')
  }
}
