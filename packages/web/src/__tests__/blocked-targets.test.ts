// A target that cannot take the action when the action arrives is refused before any input, on
// real Chromium: what the adapter returns, what the page received and what the planner reads next.
import { afterEach, describe, expect, it } from 'vitest'
import type { Planner, PlannerConfig, StepContext } from '@vostride/agent-qa-runner'
import { readBlockedTargetMeta } from '@vostride/agent-qa-schema'
import type { Ref } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import { PAY_PAGE } from './fixtures/check-pages.js'
import type { PayPage } from './fixtures/check-pages.js'
import {
  act,
  changingBeforeDispatch,
  refFor,
  runScriptedStep,
  scriptedPlanner,
  scriptedVerifier,
} from './fixtures/scripted-loop.js'

const LIMITS: PlannerConfig = { maxActions: 30, maxPlanningTurns: 30, previousStepCount: 0 }

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

async function open(html: string): Promise<WebPlatformAdapter> {
  const created = new WebPlatformAdapter()
  try {
    await created.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  adapter = created
  await created.getPage()!.setContent(html)
  return created
}

async function pageEvents(web: WebPlatformAdapter): Promise<string[]> {
  return web.getPage()!.evaluate(() => [...(globalThis as unknown as PayPage).__events])
}

describe('a target blocked after the observation', () => {
  it('a click on a button disabled before the dispatch sends nothing, and the next turn reads the reason only', async () => {
    const web = await open(PAY_PAGE)
    const changing = changingBeforeDispatch(
      web,
      async (page) => {
        await page.evaluate(() => { (globalThis as unknown as PayPage).disablePay() })
      },
      pageEvents,
    )
    const contexts: StepContext[] = []
    let pay: Ref | undefined
    const scripted = scriptedPlanner([
      (screen, context) => {
        contexts.push({ ...context })
        pay = refFor(screen, 'button', 'Pay')
        return act({ type: 'click', ref: pay }, true, 'Pay')
      },
      (_screen, context) => {
        contexts.push({ ...context })
        return act({ type: 'click', ref: pay! }, true, 'Pay once the button takes it')
      },
    ])
    const planner: Planner = {
      async plan(step, screen, context) {
        if (scripted.calls === 1) {
          await web.getPage()!.evaluate(() => { (globalThis as unknown as PayPage).enablePay() })
        }
        return scripted.plan(step, screen, context)
      },
    }

    const run = await runScriptedStep({
      adapter: changing.adapter,
      instruction: 'Pay',
      planner,
      verifier: scriptedVerifier(() => ({ pass: true, reason: 'paid' })),
      plannerConfig: LIMITS,
    })

    const refused = changing.firstResult()!
    expect(refused.success).toBe(false)
    expect(refused.error).toMatch(/^target-disabled:/)
    expect(readBlockedTargetMeta(refused)).toEqual({
      reason: 'disabled',
      ref: pay,
      inputSent: false,
    })
    expect(changing.logAfterFirst()).toEqual([])

    const [first, second] = run.result.evidence!.subActions
    expect(first.result.success).toBe(false)
    expect(readBlockedTargetMeta(first.result)).toEqual({
      reason: 'disabled',
      ref: pay,
      inputSent: false,
    })
    expect(contexts[1]!.actionNotice).toBe(
      'THE TARGET COULD NOT TAKE THE ACTION. Nothing was sent.\n'
        + `Sub-action 1 named ref ${pay!}. That element is disabled.`,
    )
    expect(contexts[1]!.failureContext).toBeUndefined()
    expect(contexts[1]!.staleBinding).toBeUndefined()
    expect(second.result.success).toBe(true)
    expect(run.result.status).toBe('passed')
    expect(scripted.calls).toBe(2)
    expect(await pageEvents(web)).toEqual(['pointerdown', 'mousedown', 'mouseup', 'click'])
  }, 90_000)
})

describe('a caller that goes around the session', () => {
  it('a direct execute of a click on a button disabled after the observation is refused, and the page receives nothing', async () => {
    const web = await open(PAY_PAGE)
    const pay = refFor(await web.observe(), 'button', 'Pay')
    await web.getPage()!.evaluate(() => { (globalThis as unknown as PayPage).disablePay() })

    const result = await web.execute({ type: 'click', ref: pay })

    expect(result.success).toBe(false)
    expect(result.error).toBe(
      `target-disabled: ref ${pay} — the element is disabled; nothing was sent`,
    )
    expect(readBlockedTargetMeta(result)).toStrictEqual({
      reason: 'disabled',
      ref: pay,
      inputSent: false,
    })
    expect(await pageEvents(web)).toEqual([])
  }, 90_000)
})
