import { afterEach, describe, expect, it } from 'vitest'
import { createCtrlSession } from '@vostride/agent-qa-ctrl'
import { rowTextOf } from '@vostride/agent-qa-runner'
import type { Action, ExecuteOptions, Planner, PlannerConfig } from '@vostride/agent-qa-runner'
import { readBindingOutcomeMeta, type Ref, type ScreenState } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import {
  DRAFT_ROWS_PAGE,
  INVOICE_ROWS_PAGE,
  LAP_ROWS_PAGE,
  TIMER_ROWS_PAGE,
  type DraftRowsPage,
  type InvoiceRowsPage,
  type TimerRowsPage,
} from './fixtures/check-pages.js'
import {
  act,
  changingBeforeDispatch,
  giveUp,
  memoryCache,
  refFor,
  runScriptedStep,
  scriptedPlanner,
  scriptedVerifier,
  type PageChange,
} from './fixtures/scripted-loop.js'

const LIMITS: PlannerConfig = { maxActions: 30, maxPlanningTurns: 30, previousStepCount: 0 }

const ROWS_PAGE = `<!doctype html><html><head><script>window.__clicks = []</script></head><body>
  <ul id="addresses">
    <li id="elm">
      <p><strong>Work</strong></p>
      <p>7 Elm Street, Springfield</p>
      <button type="button" onclick="window.__clicks.push('7 Elm Street, Springfield')">Edit label</button>
    </li>
    <li>
      <p><strong>Home</strong></p>
      <p>1 Home Street, Springfield</p>
      <button type="button" onclick="window.__clicks.push('1 Home Street, Springfield')">Edit label</button>
    </li>
    <li>
      <p><strong>Old</strong></p>
      <p>9 Oak Road, Springfield</p>
      <button type="button" onclick="window.__clicks.push('9 Oak Road, Springfield')">Edit label</button>
    </li>
  </ul>
</body></html>`

const ELM_TARGET = { role: 'button', name: 'Edit label', row: '7 Elm Street' }

const opened: WebPlatformAdapter[] = []

afterEach(async () => {
  for (const web of opened.splice(0)) await web.cleanup()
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
  opened.push(created)
  await created.getPage()!.setContent(html)
  return created
}

async function pageClicks(web: WebPlatformAdapter): Promise<string[]> {
  return web.getPage()!.evaluate(() => (globalThis as unknown as { __clicks: string[] }).__clicks)
}

interface Navigating {
  adapter: WebPlatformAdapter
  /** The new document's `__clicks`, read right after the first dispatch returned. */
  clicksAfterFirst: () => string[] | undefined
}

// Loads a new document holding `html` once, right before the first dispatch reaches the adapter.
// `page.goto` is a real navigation; `page.setContent` would keep the document.
function navigatingBeforeDispatch(web: WebPlatformAdapter, html: string): Navigating {
  let navigated = false
  let clicksAfterFirst: string[] | undefined
  const proxy = new Proxy(web, {
    get(target, property) {
      if (property === 'execute') {
        return async (action: Action, options?: ExecuteOptions) => {
          if (navigated) return target.execute(action as never, options)
          navigated = true
          await target.getPage()!.goto('data:text/html,' + encodeURIComponent(html))
          const result = await target.execute(action as never, options)
          clicksAfterFirst = await pageClicks(target)
          return result
        }
      }
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value
    },
  })
  return { adapter: proxy, clicksAfterFirst: () => clicksAfterFirst }
}

const passes = scriptedVerifier(() => ({ pass: true, reason: 'the click landed' }))

const ELM = { label: 'Work', street: '7 Elm Street, Springfield' }
const HOME = { label: 'Home', street: '1 Home Street, Springfield' }
const OAK = { label: 'Old', street: '9 Oak Road, Springfield' }

// Each button logs the street its row shows when it is clicked, so a click follows the row's
// current content, not the content it had when the planner looked.
function rowsMarkup(rows: readonly { label: string; street: string }[]): string {
  return rows.map((row) => `<li>
      <p><strong>${row.label}</strong></p>
      <p class="street">${row.street}</p>
      <button type="button" onclick="window.__clicks.push(this.parentElement.querySelector('.street').textContent)">Edit label</button>
    </li>`).join('\n')
}

const LIVE_ROWS_PAGE = `<!doctype html><html><head><script>window.__clicks = []</script></head><body>
  <ul id="addresses">
    ${rowsMarkup([ELM, HOME, OAK])}
  </ul>
</body></html>`

function replaceRows(rows: readonly { label: string; street: string }[]): PageChange {
  const markup = rowsMarkup(rows)
  return (page) => page.evaluate((html) => {
    const doc = (globalThis as unknown as { document: { getElementById(id: string): { innerHTML: string } } }).document
    doc.getElementById('addresses').innerHTML = html
  }, markup)
}

// The first and third rows exchange their label and street text; every node stays where it was.
const swapElmAndOak: PageChange = (page) => page.evaluate(() => {
  type Node = { textContent: string; querySelector(selector: string): Node }
  const doc = (globalThis as unknown as { document: { querySelectorAll(s: string): Node[] } }).document
  const rows = doc.querySelectorAll('#addresses > li')
  for (const selector of ['strong', '.street']) {
    const first = rows[0].querySelector(selector)
    const third = rows[2].querySelector(selector)
    const text = first.textContent
    first.textContent = third.textContent
    third.textContent = text
  }
})

// The Elm row moves to the bottom of the list; every node is kept, so a binding follows it.
const moveElmToBottom: PageChange = (page) => page.evaluate(() => {
  type Node = { parentElement: { appendChild(node: Node): void } }
  const doc = (globalThis as unknown as { document: { querySelector(s: string): Node } }).document
  const elm = doc.querySelector('#addresses > li')
  elm.parentElement.appendChild(elm)
})

interface Leg {
  change: PageChange
  /** The street the row at Elm's observed position shows after the change. */
  streetAtOldIndex: string
}

const LEGS = {
  replacedProvable: { change: replaceRows([HOME, OAK, ELM]), streetAtOldIndex: HOME.street },
  replacedGone: { change: replaceRows([HOME, OAK]), streetAtOldIndex: HOME.street },
  replacedTwice: { change: replaceRows([HOME, ELM, ELM]), streetAtOldIndex: HOME.street },
  recycled: { change: swapElmAndOak, streetAtOldIndex: OAK.street },
} satisfies Record<string, Leg>

// The Elm row's buttons on the screen the planner is handed, found by their row's content.
function elmButtons(screen: ScreenState): string[] {
  return screen.elements
    .filter((element) => element.role === 'button' && element.name === 'Edit label')
    .filter((element) => rowTextOf(element, screen.elements)?.includes('7 Elm Street') === true)
    .map((element) => element.ref!)
}

async function runLeg(leg: Leg) {
  const web = await open(LIVE_ROWS_PAGE)
  const changing = changingBeforeDispatch(web, leg.change, pageClicks)
  const replans: { staleBinding?: string; failureContext?: string; clicks: string[] }[] = []
  // The second turn re-issues on the one Elm row it can see, and gives up otherwise.
  const planner = scriptedPlanner([
    (screen) => act(
      { type: 'click', ref: refFor(screen, 'button', 'Edit label', 0), target: ELM_TARGET },
      true,
      'Edit the Elm Street label',
    ),
    (screen) => {
      const [only, ...more] = elmButtons(screen)
      return only !== undefined && more.length === 0
        ? act({ type: 'click', ref: only, target: ELM_TARGET }, true, 'Edit the Elm Street label')
        : giveUp('the Elm Street label could not be edited')
    },
  ])
  const reading: Planner = {
    async plan(step, screen, context) {
      if (planner.calls > 0) {
        replans.push({
          staleBinding: context.staleBinding,
          failureContext: context.failureContext,
          clicks: await pageClicks(web),
        })
      }
      return planner.plan(step, screen, context)
    },
  }
  const run = await runScriptedStep({
    adapter: changing.adapter,
    instruction: "Edit the label of the address '7 Elm Street'",
    planner: reading,
    verifier: passes,
    plannerConfig: LIMITS,
  })
  return {
    run,
    planner,
    replans,
    firstOutcome: readBindingOutcomeMeta(changing.firstResult())?.outcome,
    clicksAfterFirst: changing.logAfterFirst(),
    clicks: await pageClicks(web),
  }
}

describe('rows that change between observation and dispatch', () => {
  it('navigated: refused as a new document, and one planning turn clicks the proposed Elm row', async () => {
    const web = await open(ROWS_PAGE)
    const navigating = navigatingBeforeDispatch(web, ROWS_PAGE)
    let handedElm: string[] = []
    const planner = scriptedPlanner([
      (screen) => act(
        { type: 'click', ref: refFor(screen, 'button', 'Edit label', 0), target: ELM_TARGET },
        true,
        'Edit the Elm Street label',
      ),
      (screen) => {
        handedElm = elmButtons(screen)
        const [only, ...more] = handedElm
        return only !== undefined && more.length === 0
          ? act({ type: 'click', ref: only, target: ELM_TARGET }, true, 'Edit the Elm Street label')
          : giveUp('the Elm Street label could not be edited')
      },
    ])
    const run = await runScriptedStep({
      adapter: navigating.adapter,
      instruction: "Edit the label of the address '7 Elm Street'",
      planner,
      verifier: passes,
      plannerConfig: LIMITS,
    })

    const [first, second] = run.result.evidence!.subActions
    expect(first.result.success).toBe(false)
    expect(first.result.error).toMatch(/^stale-observation:/)
    expect(handedElm).toHaveLength(1)
    expect(readBindingOutcomeMeta(first.result)).toEqual({
      outcome: 'stale-observation',
      ref: (first.plannedAction as { ref?: string }).ref,
      inputSent: false,
      proposal: { ref: handedElm[0] },
    })
    expect(navigating.clicksAfterFirst()).toEqual([])

    expect(second.result.success).toBe(true)
    expect((second.plannedAction as { ref?: string }).ref).toBe(handedElm[0])
    expect(await pageClicks(web)).toEqual(['7 Elm Street, Springfield'])
    expect(planner.calls).toBe(2)
    expect(run.executed).toHaveLength(2)
    expect(run.result.status).toBe('passed')
  }, 90_000)

  it('replaced and provable: proposed, and clicked when the planner re-issues', async () => {
    const { run, planner, replans, firstOutcome, clicksAfterFirst, clicks } = await runLeg(
      LEGS.replacedProvable,
    )

    expect(firstOutcome).toBe('binding-lost')
    expect(clicksAfterFirst).toEqual([])
    expect(replans[0]?.clicks).toEqual([])
    expect(replans[0]?.failureContext).toBeUndefined()
    expect(clicks).toEqual(['7 Elm Street, Springfield'])
    expect(planner.calls).toBe(2)
    expect(run.executed).toHaveLength(2)
    expect(run.result.evidence?.limitUsage?.actionsUsed).toBe(2)
    expect(run.result.status).toBe('passed')
    const [refused, reissued] = run.result.evidence!.subActions
    expect(run.result.evidence!.subActions).toHaveLength(2)
    expect(refused.result.success).toBe(false)
    expect(readBindingOutcomeMeta(refused.result)).toEqual({
      outcome: 'binding-lost',
      ref: (refused.plannedAction as { ref?: string }).ref,
      inputSent: false,
      proposal: { ref: (reissued.plannedAction as { ref?: string }).ref },
    })
    expect(reissued.result.success).toBe(true)
    expect(reissued.grounding?.usedProposedRef).toBe(true)
  }, 90_000)

  it('replaced and gone: nothing proposed, nothing clicked', async () => {
    const { run, planner, replans, clicks } = await runLeg(LEGS.replacedGone)

    expect(clicks).toEqual([])
    expect(run.executed).toHaveLength(1)
    const [first] = run.result.evidence!.subActions
    expect(first.result.success).toBe(false)
    expect(readBindingOutcomeMeta(first.result)).toEqual({
      outcome: 'binding-lost',
      ref: (first.plannedAction as { ref?: string }).ref,
      inputSent: false,
      heal: 'absent',
    })
    expect(planner.calls).toBe(2)
    expect(replans[0]?.staleBinding).toContain(
      'On the current screen no element has the same role, exact name and row.',
    )
    expect(replans[0]?.failureContext).toBeUndefined()
    expect(run.result.evidence?.limitUsage?.actionsUsed).toBe(1)
    expect(run.result.status).toBe('failed')
  }, 90_000)

  it('replaced into two identical rows: nothing proposed, nothing clicked', async () => {
    const { run, planner, replans, clicks } = await runLeg(LEGS.replacedTwice)

    expect(clicks).toEqual([])
    expect(run.executed).toHaveLength(1)
    const [first] = run.result.evidence!.subActions
    expect(readBindingOutcomeMeta(first.result)).toMatchObject({
      outcome: 'binding-lost',
      inputSent: false,
      heal: 'not-unique',
    })
    expect(planner.calls).toBe(2)
    expect(replans[0]?.staleBinding).toContain(
      'On the current screen more than one element has the same role, exact name and row, '
        + 'so none is proposed.',
    )
    expect(replans[0]?.failureContext).toBeUndefined()
    expect(run.result.status).toBe('failed')
  }, 90_000)

  it('recycled: the content is proposed in its new row, and clicked when the planner re-issues', async () => {
    const { run, planner, replans, firstOutcome, clicksAfterFirst, clicks } = await runLeg(
      LEGS.recycled,
    )

    expect(firstOutcome).toBe('binding-changed')
    expect(clicksAfterFirst).toEqual([])
    expect(replans[0]?.clicks).toEqual([])
    expect(replans[0]?.failureContext).toBeUndefined()
    expect(clicks).toEqual(['7 Elm Street, Springfield'])
    expect(planner.calls).toBe(2)
    expect(run.executed).toHaveLength(2)
    expect(run.result.status).toBe('passed')
    const [refused, reissued] = run.result.evidence!.subActions
    expect(run.result.evidence!.subActions).toHaveLength(2)
    expect(readBindingOutcomeMeta(refused.result)).toEqual({
      outcome: 'binding-changed',
      ref: (refused.plannedAction as { ref?: string }).ref,
      inputSent: false,
      proposal: { ref: (reissued.plannedAction as { ref?: string }).ref },
      rowText: {
        observed: 'Work 7 Elm Street, Springfield Edit label',
        current: 'Old 9 Oak Road, Springfield Edit label',
      },
    })
    expect(reissued.grounding?.usedProposedRef).toBe(true)
  }, 90_000)

  it('never the row at the old position', async () => {
    for (const leg of Object.values(LEGS)) {
      const { clicks } = await runLeg(leg)
      expect(clicks).not.toContain(leg.streetAtOldIndex)
    }
  }, 240_000)

  it('cached: a real hit through the row words lands on Elm\'s row', async () => {
    const cache = memoryCache()
    const instruction = "Edit the label of the address '7 Elm Street'"

    const live = await open(LIVE_ROWS_PAGE)
    const livePlanner = scriptedPlanner([
      (screen) => act(
        { type: 'click', ref: refFor(screen, 'button', 'Edit label', 0), target: ELM_TARGET },
        true,
        'Edit the Elm Street label',
      ),
    ])
    const first = await runScriptedStep({
      adapter: live,
      instruction,
      planner: livePlanner,
      verifier: passes,
      cache,
      plannerConfig: LIMITS,
    })
    expect(first.result.status).toBe('passed')
    expect(await pageClicks(live)).toEqual(['7 Elm Street, Springfield'])
    expect(cache.sets).toHaveLength(1)
    expect(cache.store.get(cache.sets[0])?.groundedLocator).toEqual([
      { role: 'button', name: 'Edit label', row: '7 Elm Street' },
    ])

    const web = await open(LIVE_ROWS_PAGE)
    const changing = changingBeforeDispatch(web, moveElmToBottom, pageClicks)
    const planner = scriptedPlanner([() => giveUp('the cached Elm Street label did not replay')])
    const run = await runScriptedStep({
      adapter: changing.adapter,
      instruction,
      planner,
      verifier: passes,
      cache,
      plannerConfig: LIMITS,
    })

    expect(cache.gets.at(-1)).toEqual({ key: cache.sets[0], hit: true })
    expect(run.result.evidence?.cacheStatus).toBe('hit')
    expect(planner.calls).toBe(0)
    expect(changing.logAfterFirst()).toEqual(['7 Elm Street, Springfield'])
    expect(await pageClicks(web)).toEqual(['7 Elm Street, Springfield'])
    expect(run.executed).toHaveLength(1)
    expect(run.result.status).toBe('passed')
  }, 90_000)

  it('cached: a saved path is kept when the page loads a new document before the cached click', async () => {
    const cache = memoryCache()
    const instruction = "Edit the label of the address '7 Elm Street'"

    const live = await open(ROWS_PAGE)
    const livePlanner = scriptedPlanner([
      (screen) => act(
        { type: 'click', ref: refFor(screen, 'button', 'Edit label', 0), target: ELM_TARGET },
        true,
        'Edit the Elm Street label',
      ),
    ])
    const first = await runScriptedStep({
      adapter: live,
      instruction,
      planner: livePlanner,
      verifier: passes,
      cache,
      plannerConfig: LIMITS,
    })
    expect(first.result.status).toBe('passed')
    expect(cache.sets).toHaveLength(1)
    const key = cache.sets[0]
    const saved = cache.store.get(key)

    const readsBefore = cache.gets.length
    const web = await open(ROWS_PAGE)
    const navigating = navigatingBeforeDispatch(web, ROWS_PAGE)
    const planner = scriptedPlanner([
      (screen) => {
        const [only, ...more] = elmButtons(screen)
        return only !== undefined && more.length === 0
          ? act({ type: 'click', ref: only, target: ELM_TARGET }, true, 'Edit the Elm Street label')
          : giveUp('the Elm Street label could not be edited')
      },
    ])
    const run = await runScriptedStep({
      adapter: navigating.adapter,
      instruction,
      planner,
      verifier: passes,
      cache,
      plannerConfig: LIMITS,
    })

    expect(cache.gets[readsBefore]).toEqual({ key, hit: true })
    const [refused, reissued] = run.result.evidence!.subActions
    expect(readBindingOutcomeMeta(refused.result)).toEqual({
      outcome: 'stale-observation',
      ref: (refused.plannedAction as { ref?: string }).ref,
      inputSent: false,
      proposal: { ref: (reissued.plannedAction as { ref?: string }).ref },
    })
    expect(navigating.clicksAfterFirst()).toEqual([])
    expect(planner.calls).toBe(1)
    expect(run.executed).toHaveLength(2)
    expect(await pageClicks(web)).toEqual(['7 Elm Street, Springfield'])
    expect(run.result.status).toBe('passed')
    expect(run.result.evidence?.selfHeal).toBeUndefined()
    expect(cache.store.get(key)).toEqual(saved)
  }, 90_000)

  it('cached without row words: the repeated label is a miss', async () => {
    const cache = memoryCache()
    const instruction = "Edit the label of the address '7 Elm Street'"

    const live = await open(LIVE_ROWS_PAGE)
    const livePlanner = scriptedPlanner([
      (screen) => act(
        {
          type: 'click',
          ref: refFor(screen, 'button', 'Edit label', 0),
          target: { role: 'button', name: 'Edit label' },
        },
        true,
        'Edit the first address label',
      ),
    ])
    const first = await runScriptedStep({
      adapter: live,
      instruction,
      planner: livePlanner,
      verifier: passes,
      cache,
      plannerConfig: LIMITS,
    })
    expect(first.result.status).toBe('passed')
    expect(cache.sets).toHaveLength(1)
    expect(cache.store.get(cache.sets[0])?.groundedLocator).toEqual([
      { role: 'button', name: 'Edit label' },
    ])

    const web = await open(LIVE_ROWS_PAGE)
    const planner = scriptedPlanner([() => giveUp('the cached label did not replay')])
    const run = await runScriptedStep({
      adapter: web,
      instruction,
      planner,
      verifier: passes,
      cache,
      plannerConfig: LIMITS,
    })

    expect(cache.gets.at(-1)).toEqual({ key: cache.sets[0], hit: true })
    expect(run.result.evidence?.cacheStatus).toBe('miss')
    expect(run.result.evidence?.cacheMiss).toEqual({ reason: 'strict-not-unique' })
    expect(planner.calls).toBe(1)
    expect(run.executed).toEqual([])
    expect(await pageClicks(web)).toEqual([])
    expect(cache.store.size).toBe(0)
  }, 90_000)
})

// The one button with this name whose row holds `row`, or a thrown error.
function refInRow(screen: ScreenState, name: string, row: string): Ref {
  const [only, ...more] = screen.elements.filter((element) =>
    element.role === 'button'
    && element.name === name
    && rowTextOf(element, screen.elements)?.includes(row) === true)
  if (only?.ref === undefined || more.length > 0) {
    throw new Error(`No one button "${name}" in the row "${row}"`)
  }
  return only.ref
}

const tickTimers: PageChange = (page) =>
  page.evaluate(() => { (globalThis as unknown as TimerRowsPage).tick() })

const BUILD_WEB_STOP = { role: 'button', name: 'Stop', row: 'Build web' }

describe('rows under stated row words', () => {
  it('a row whose timer ticked after the observation is clicked on its stated words', async () => {
    const web = await open(TIMER_ROWS_PAGE)
    const stop = refInRow(await web.observe(), 'Stop', 'Build web')
    await tickTimers(web.getPage()!)

    const result = await web.execute(
      { type: 'click', ref: stop },
      { statedRowWords: { ref: 'Build web' } },
    )

    expect(result.success).toBe(true)
    expect(await pageClicks(web)).toEqual(['Build web 00:00:02'])
  }, 60_000)

  it('through the loop, a timer row named by its stated words is clicked on the first try', async () => {
    const web = await open(TIMER_ROWS_PAGE)
    const changing = changingBeforeDispatch(web, tickTimers, pageClicks)
    const planner = scriptedPlanner([
      (screen) => act(
        { type: 'click', ref: refInRow(screen, 'Stop', 'Build web'), target: BUILD_WEB_STOP },
        true,
        'Stop the Build web timer',
      ),
    ])
    const run = await runScriptedStep({
      adapter: changing.adapter,
      instruction: "Stop the timer of 'Build web'",
      planner,
      verifier: passes,
      plannerConfig: LIMITS,
    })

    expect(changing.firstResult()?.success).toBe(true)
    expect(changing.logAfterFirst()).toEqual(['Build web 00:00:02'])
    expect(await pageClicks(web)).toEqual(['Build web 00:00:02'])
    expect(planner.calls).toBe(1)
    expect(run.executed).toHaveLength(1)
    expect(run.result.status).toBe('passed')
  }, 90_000)

  it('stated words that fit two timer rows leave the whole row compared, so the ticked row is refused', async () => {
    const web = await open(TIMER_ROWS_PAGE)
    const session = createCtrlSession(web)
    const observation = await session.observe()
    const stop = refInRow(observation.state, 'Stop', 'Build web')
    await tickTimers(web.getPage()!)

    const dispatched = await session.dispatch({ type: 'click', ref: stop } as Action, {
      decidedBy: 'caller',
      screen: observation.state,
      statedTargets: { ref: { role: 'button', name: 'Stop', row: 'Build' } },
    })

    expect(dispatched.status).toBe('refused')
    expect(readBindingOutcomeMeta(dispatched.result)).toEqual({
      outcome: 'binding-changed',
      ref: stop,
      inputSent: false,
      heal: 'absent',
      rowText: { observed: 'Build web 00:00:01 Stop', current: 'Build web 00:00:02 Stop' },
    })
    expect(await pageClicks(web)).toEqual([])
  }, 60_000)

  // Playwright issues a new native ref for an element whose name changed, so the observed one is
  // gone.
  it('a button whose own name ticked is refused as a stale ref though its row still holds the stated words', async () => {
    const web = await open(LAP_ROWS_PAGE)
    const lap = refInRow(await web.observe(), 'Lap 00:00:01', 'Build web')
    await tickTimers(web.getPage()!)

    const result = await web.execute(
      { type: 'click', ref: lap },
      { statedRowWords: { ref: 'Build web' } },
    )

    expect(result.success).toBe(false)
    expect(readBindingOutcomeMeta(result)).toEqual({
      outcome: 'binding-lost',
      ref: lap,
      inputSent: false,
    })
    expect(await pageClicks(web)).toEqual([])
  }, 60_000)

  it('a recycled row whose stated words changed is refused with the old and the new row text, and nothing is clicked', async () => {
    const web = await open(INVOICE_ROWS_PAGE)
    const pay = refInRow(await web.observe(), 'Pay', 'Invoice 947')
    await web.getPage()!.evaluate(() => { (globalThis as unknown as InvoiceRowsPage).recycle() })

    const result = await web.execute(
      { type: 'click', ref: pay },
      { statedRowWords: { ref: 'Invoice 947' } },
    )

    expect(result.success).toBe(false)
    expect(readBindingOutcomeMeta(result)).toEqual({
      outcome: 'binding-changed',
      ref: pay,
      inputSent: false,
      rowText: { observed: 'Invoice 947 due Pay', current: 'Invoice 946 due Pay' },
    })
    expect(await pageClicks(web)).toEqual([])
  }, 60_000)

  it('a recycled row is refused for a direct caller whose stated row words have no word in them, with the old and the new row text, and nothing is clicked', async () => {
    const web = await open(INVOICE_ROWS_PAGE)
    const pay = refInRow(await web.observe(), 'Pay', 'Invoice 947')
    await web.getPage()!.evaluate(() => { (globalThis as unknown as InvoiceRowsPage).recycle() })

    const result = await web.execute(
      { type: 'click', ref: pay },
      { statedRowWords: { ref: ' -- , . ' } },
    )

    expect(result.success).toBe(false)
    expect(readBindingOutcomeMeta(result)).toEqual({
      outcome: 'binding-changed',
      ref: pay,
      inputSent: false,
      rowText: { observed: 'Invoice 947 due Pay', current: 'Invoice 946 due Pay' },
    })
    expect(await pageClicks(web)).toEqual([])
  }, 60_000)

  it('through the session, a recycled row is a stale ref with its fresh observation and the stored row texts', async () => {
    const web = await open(INVOICE_ROWS_PAGE)
    const session = createCtrlSession(web)
    const observation = await session.observe()
    const pay = refInRow(observation.state, 'Pay', 'Invoice 947')
    await web.getPage()!.evaluate(() => { (globalThis as unknown as InvoiceRowsPage).recycle() })

    const dispatched = await session.dispatch({ type: 'click', ref: pay } as Action, {
      decidedBy: 'caller',
      screen: observation.state,
      statedTargets: { ref: { role: 'button', name: 'Pay', row: 'Invoice 947' } },
    })

    expect(dispatched).toMatchObject({
      status: 'refused',
      reason: 'stale-ref',
      cause: 'binding-changed',
    })
    expect(readBindingOutcomeMeta(dispatched.result)).toEqual({
      outcome: 'binding-changed',
      ref: pay,
      inputSent: false,
      heal: 'absent',
      rowText: { observed: 'Invoice 947 due Pay', current: 'Invoice 946 due Pay' },
    })
    const stale = 'staleBinding' in dispatched ? dispatched.staleBinding : undefined
    expect(stale?.observation.id).not.toBe(observation.id)
    const fresh = stale!.observation.state
    expect(
      fresh.elements
        .filter((element) => element.role === 'button' && element.name === 'Pay')
        .map((element) => rowTextOf(element, fresh.elements)),
    ).toEqual(['Invoice 946 due Pay', 'Invoice 948 due Pay'])
    expect(stale?.proposal).toEqual({ kind: 'none', why: 'absent' })
    expect(await pageClicks(web)).toEqual([])
  }, 60_000)

  it('a saved step in a list with timers is replayed on its row words after the timers ticked', async () => {
    const cache = memoryCache()
    const instruction = "Stop the timer of 'Build web'"

    const live = await open(TIMER_ROWS_PAGE)
    const livePlanner = scriptedPlanner([
      (screen) => act(
        { type: 'click', ref: refInRow(screen, 'Stop', 'Build web'), target: BUILD_WEB_STOP },
        true,
        'Stop the Build web timer',
      ),
    ])
    const first = await runScriptedStep({
      adapter: live,
      instruction,
      planner: livePlanner,
      verifier: passes,
      cache,
      plannerConfig: LIMITS,
    })
    expect(first.result.status).toBe('passed')
    expect(cache.sets).toHaveLength(1)
    const key = cache.sets[0]
    expect(cache.store.get(key)?.groundedLocator).toEqual([BUILD_WEB_STOP])

    const web = await open(TIMER_ROWS_PAGE)
    const changing = changingBeforeDispatch(web, tickTimers, pageClicks)
    const silent = scriptedPlanner([() => giveUp('the saved Build web step did not replay')])
    const run = await runScriptedStep({
      adapter: changing.adapter,
      instruction,
      planner: silent,
      verifier: passes,
      cache,
      plannerConfig: LIMITS,
    })

    expect(cache.gets.at(-1)).toEqual({ key, hit: true })
    expect(changing.logAfterFirst()).toEqual(['Build web 00:00:02'])
    expect(await pageClicks(web)).toEqual(['Build web 00:00:02'])
    const [replayed, ...more] = run.result.evidence!.subActions
    expect(more).toEqual([])
    expect(replayed.plan).toBe('Replayed from cache')
    expect(replayed.result.success).toBe(true)
    expect(run.result.evidence?.cacheStatus).toBe('hit')
    expect(silent.calls).toBe(0)
    expect(run.executed).toHaveLength(1)
    expect(run.result.status).toBe('passed')
  }, 90_000)

  it('a saved step whose row was recycled to other words before the replay is refused and planned live', async () => {
    const cache = memoryCache()
    const instruction = "Pay invoice 'Invoice 947'"
    const invoice947 = { role: 'button', name: 'Pay', row: 'Invoice 947' }

    const live = await open(INVOICE_ROWS_PAGE)
    const livePlanner = scriptedPlanner([
      (screen) => act(
        { type: 'click', ref: refInRow(screen, 'Pay', 'Invoice 947'), target: invoice947 },
        true,
        'Pay invoice 947',
      ),
    ])
    const first = await runScriptedStep({
      adapter: live,
      instruction,
      planner: livePlanner,
      verifier: passes,
      cache,
      plannerConfig: LIMITS,
    })
    expect(first.result.status).toBe('passed')
    expect(cache.sets).toHaveLength(1)
    const key = cache.sets[0]
    expect(cache.store.get(key)?.groundedLocator).toEqual([invoice947])

    const web = await open(INVOICE_ROWS_PAGE)
    const recycle: PageChange = (page) =>
      page.evaluate(() => { (globalThis as unknown as InvoiceRowsPage).recycle() })
    const changing = changingBeforeDispatch(web, recycle, pageClicks)
    const staleBindings: (string | undefined)[] = []
    const planner = scriptedPlanner([(_screen, context) => {
      staleBindings.push(context.staleBinding)
      return giveUp('invoice 947 is no longer listed')
    }])
    const run = await runScriptedStep({
      adapter: changing.adapter,
      instruction,
      planner,
      verifier: passes,
      cache,
      plannerConfig: LIMITS,
    })

    expect(cache.gets.at(-1)).toEqual({ key, hit: true })
    expect(readBindingOutcomeMeta(changing.firstResult())).toEqual({
      outcome: 'binding-changed',
      ref: (run.executed[0] as { ref?: string }).ref,
      inputSent: false,
      rowText: { observed: 'Invoice 947 due Pay', current: 'Invoice 946 due Pay' },
    })
    expect(changing.logAfterFirst()).toEqual([])
    expect(run.result.evidence!.subActions[0].plan).toBe('Replayed from cache')
    expect(planner.calls).toBe(1)
    expect(staleBindings).toEqual([expect.any(String)])
    expect(run.executed).toHaveLength(1)
    expect(await pageClicks(web)).toEqual([])
  }, 90_000)

  it('identical rows whose node only moved: the click follows the ref to that node', async () => {
    const web = await open(DRAFT_ROWS_PAGE)
    const session = createCtrlSession(web)
    const observation = await session.observe()
    const edit = refFor(observation.state, 'button', 'Edit', 0)
    await web.getPage()!.evaluate(() => { (globalThis as unknown as DraftRowsPage).reorder() })

    const dispatched = await session.dispatch({ type: 'click', ref: edit } as Action, {
      decidedBy: 'caller',
      screen: observation.state,
      statedTargets: { ref: { role: 'button', name: 'Edit', row: 'Draft' } },
    })

    expect(dispatched.status).toBe('dispatched')
    expect(dispatched.result.success).toBe(true)
    expect(await pageClicks(web)).toEqual(['draft-1'])
  }, 60_000)

  it('identical rows rendered again in another order, so the ref\'s element is gone: refused, and nothing is clicked', async () => {
    const web = await open(DRAFT_ROWS_PAGE)
    const session = createCtrlSession(web)
    const observation = await session.observe()
    const edit = refFor(observation.state, 'button', 'Edit', 0)
    await web.getPage()!.evaluate(() => { (globalThis as unknown as DraftRowsPage).rerender() })

    const dispatched = await session.dispatch({ type: 'click', ref: edit } as Action, {
      decidedBy: 'caller',
      screen: observation.state,
      statedTargets: { ref: { role: 'button', name: 'Edit', row: 'Draft' } },
    })

    expect(dispatched).toMatchObject({ status: 'refused', reason: 'stale-ref', cause: 'binding-lost' })
    expect(readBindingOutcomeMeta(dispatched.result)).toEqual({
      outcome: 'binding-lost',
      ref: edit,
      inputSent: false,
      heal: 'not-unique',
    })
    expect(await pageClicks(web)).toEqual([])
  }, 60_000)
})
