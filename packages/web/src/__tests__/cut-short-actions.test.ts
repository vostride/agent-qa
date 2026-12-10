// An action is given no more than what is left of its step, and an aborted one stops, on real
// Chromium. Each cell holds only what the test controls: the step time it hands in, the order in
// which it aborts and changes the page, and what the page received.
import { afterEach, describe, expect, it } from 'vitest'
import { createCtrlSession, createTimeoutAbortReason } from '@vostride/agent-qa-ctrl'
import type { CtrlDispatchResult } from '@vostride/agent-qa-ctrl'
import type { ExecuteOptions, PlannerConfig } from '@vostride/agent-qa-runner'
import { readCutShortMeta } from '@vostride/agent-qa-schema'
import type { Action, ActionResult, Ref } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import { MOVING_PAGE } from './fixtures/check-pages.js'
import type { MovingPage } from './fixtures/check-pages.js'
import {
  act,
  refFor,
  runScriptedStep,
  scriptedPlanner,
  scriptedVerifier,
} from './fixtures/scripted-loop.js'

const LIMITS: PlannerConfig = { maxActions: 30, maxPlanningTurns: 30, previousStepCount: 0 }

const cancelled = (verb: string) =>
  `cancelled-before-input: the ${verb} was cut short before any input reached the page`
const unknown = (verb: string) =>
  `outcome-unknown: the ${verb} was cut short after input may have reached the page; whether it took effect is not known`

interface FramedPage {
  requestAnimationFrame: (callback: () => void) => number
}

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
  return web.getPage()!.evaluate(() => [...(globalThis as unknown as MovingPage).__events])
}

async function observeGo(): Promise<{ web: WebPlatformAdapter; go: Ref }> {
  const web = await open(MOVING_PAGE)
  return { web, go: refFor(await web.observe(), 'button', 'Go') }
}

async function startMoving(web: WebPlatformAdapter): Promise<void> {
  await web.getPage()!.evaluate(() => { (globalThis as unknown as MovingPage).startMoving() })
}

// Stops the page moving the button, then waits two animation frames in the page, so a click that
// was still pending once the button stood still has had its frames to land.
async function stillTheButton(web: WebPlatformAdapter): Promise<void> {
  await web.getPage()!.evaluate(() => { (globalThis as unknown as MovingPage).stopMoving() })
  await web.getPage()!.evaluate(() => new Promise<void>((resolve) => {
    const page = globalThis as unknown as FramedPage
    page.requestAnimationFrame(() => { page.requestAnimationFrame(() => { resolve() }) })
  }))
}

// The window's own keys that a loop over it would list, symbols included.
async function enumerableWindowKeys(web: WebPlatformAdapter): Promise<string[]> {
  return web.getPage()!.evaluate(() => Reflect.ownKeys(globalThis)
    .filter((key) => Object.getOwnPropertyDescriptor(globalThis, key)?.enumerable === true)
    .map(String))
}

// Whether input reached the page before the abort turns on the witness's read against its own
// bound, which the test does not control: either answer is cut short by the abort, never sent.
function expectAbortedBeforeAnyInput(result: ActionResult, verb: string): void {
  expect(result.success).toBe(false)
  const cutShort = readCutShortMeta(result)
  expect([{ by: 'abort', input: 'none' }, { by: 'abort', input: 'unknown' }]).toContainEqual(cutShort)
  expect(result.error).toBe(cutShort?.input === 'none' ? cancelled(verb) : unknown(verb))
}

// The adapter with an `execute` that calls through, then aborts: the action has reached the adapter
// when the signal aborts.
function abortingOnceExecuted(web: WebPlatformAdapter, controller: AbortController): WebPlatformAdapter {
  return new Proxy(web, {
    get(target, property) {
      if (property === 'execute') {
        return (action: Action, options?: ExecuteOptions) => {
          const pending = target.execute(action as never, options)
          controller.abort()
          return pending
        }
      }
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value
    },
  })
}

function answerOf(result: CtrlDispatchResult): string {
  return result.status === 'refused' ? `refused ${result.reason}` : result.status
}

describe('an action bounded by what is left of its step', () => {
  it('a click on a button the page keeps moving, given a step time of its own, fails and the page records no click', async () => {
    const { web, go } = await observeGo()
    await startMoving(web)

    const result = await web.execute({ type: 'click', ref: go }, { remainingStepMs: 3_000 })
    await web.getPage()!.evaluate(() => { (globalThis as unknown as MovingPage).stopMoving() })

    expect(result.success).toBe(false)
    expect(await pageEvents(web)).toEqual([])
  })

  it('a click given no time left makes no call: it is cut short before input and the page records nothing', async () => {
    const { web, go } = await observeGo()

    const result = await web.execute({ type: 'click', ref: go }, { remainingStepMs: 0 })

    expect(result.success).toBe(false)
    expect(readCutShortMeta(result)).toEqual({ by: 'step-budget', input: 'none' })
    expect(await pageEvents(web)).toEqual([])
  })

  it('a click on a still button with no step time given is sent', async () => {
    const { web, go } = await observeGo()

    const result = await web.execute({ type: 'click', ref: go })

    expect(result.success).toBe(true)
    expect(await pageEvents(web)).toEqual(['pointerdown', 'mousedown', 'mouseup', 'click'])
  })
})

describe('an aborted click on a button the page keeps moving', () => {
  it('sends nothing and cannot land after the page stops moving the button', async () => {
    const { web, go } = await observeGo()
    await startMoving(web)
    const controller = new AbortController()

    const pending = web.execute({ type: 'click', ref: go }, { abortSignal: controller.signal })
    controller.abort()
    const result = await pending

    expectAbortedBeforeAnyInput(result, 'click')
    await stillTheButton(web)
    expect(await pageEvents(web)).toEqual([])
  })

  it("aborted with the loop's own timeout reason, gives one of the adapter's two cut-short sentences whole", async () => {
    const { web, go } = await observeGo()
    await startMoving(web)
    const controller = new AbortController()

    const pending = web.execute({ type: 'click', ref: go }, { abortSignal: controller.signal })
    controller.abort(createTimeoutAbortReason('step', 5_000))
    const result = await pending

    expect([cancelled('click'), unknown('click')]).toContain(result.error)
    await stillTheButton(web)
    expect(await pageEvents(web)).toEqual([])
  })

  it('leaves the next click, on the button now still, to land once', async () => {
    const { web, go } = await observeGo()
    await startMoving(web)
    const controller = new AbortController()
    const pending = web.execute({ type: 'click', ref: go }, { abortSignal: controller.signal })
    controller.abort()
    await pending
    await stillTheButton(web)

    const next = await web.execute({ type: 'click', ref: go })

    expect(next.success).toBe(true)
    expect(await pageEvents(web)).toEqual(['pointerdown', 'mousedown', 'mouseup', 'click'])
  })

  it('through the session comes back refused as cancelled before input, or as an unknown outcome, and the page records no click', async () => {
    const web = await open(MOVING_PAGE)
    const controller = new AbortController()
    const session = createCtrlSession(abortingOnceExecuted(web, controller))
    const first = await session.observe()
    const go = refFor(first.state, 'button', 'Go')
    await startMoving(web)

    const result = await session.dispatch({ type: 'click', ref: go } as Action, {
      decidedBy: 'caller',
      screen: first.state,
      signal: controller.signal,
    })

    expect(['refused cancelled-before-input', 'outcome-unknown']).toContain(answerOf(result))
    await stillTheButton(web)
    expect(await pageEvents(web)).toEqual([])
  })

  it('through the loop ends the step as cancelled, with the click and a result that is no success in its sub-action record, and the page records no click', async () => {
    const web = await open(MOVING_PAGE)
    const controller = new AbortController()
    let go: Ref | undefined
    const scripted = scriptedPlanner([
      (screen) => {
        go = refFor(screen, 'button', 'Go')
        return act({ type: 'click', ref: go }, true, 'Click Go')
      },
    ])

    const run = await runScriptedStep({
      adapter: abortingOnceExecuted(web, controller),
      instruction: 'Click Go',
      planner: {
        async plan(step, screen, context) {
          await startMoving(web)
          return scripted.plan(step, screen, context)
        },
      },
      verifier: scriptedVerifier(() => ({ pass: true, reason: 'clicked' })),
      plannerConfig: LIMITS,
      abortSignal: controller.signal,
    })

    expect(run.result.status).toBe('cancelled')
    expect(run.result.error).toBe('The run was cancelled before this step finished.')
    const subActions = run.result.evidence?.subActions ?? []
    expect(subActions).toHaveLength(1)
    expect(subActions[0]).toMatchObject({
      plannedAction: { type: 'click', ref: go },
      result: { success: false },
    })
    await stillTheButton(web)
    expect(await pageEvents(web)).toEqual([])
  })
})

describe('the input witness on a real page', () => {
  it("leaves every event of a click to the page's own listeners, none of them prevented, and adds no enumerable key to the window", async () => {
    const { web, go } = await observeGo()
    const keysBefore = await enumerableWindowKeys(web)

    const result = await web.execute({ type: 'click', ref: go })

    expect(result.success).toBe(true)
    expect(await web.getPage()!.evaluate(
      () => [...(globalThis as unknown as MovingPage).__buttonEvents],
    )).toEqual([
      'pointerdown false',
      'mousedown false',
      'pointerup false',
      'mouseup false',
      'click false',
    ])
    expect(await enumerableWindowKeys(web)).toEqual(keysBefore)
  })
})
