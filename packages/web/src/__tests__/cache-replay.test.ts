// `Invoice 947` and `Invoice 946` share a cache key, so the stored name decides the replay. Every
// password here is made up.

import { afterEach, describe, expect, it } from 'vitest'
import type { PlannerConfig } from '@vostride/agent-qa-runner'
import { screenIdentityHash } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import {
  act,
  giveUp,
  memoryCache,
  refFor,
  runScriptedStep,
  scriptedPlanner,
  scriptedVerifier,
} from './fixtures/scripted-loop.js'
import type { MemoryCache, ScriptedTurn } from './fixtures/scripted-loop.js'

const LIMITS: PlannerConfig = { maxActions: 30, maxPlanningTurns: 30, previousStepCount: 0 }

const INSTRUCTION = 'Open invoice 947'

function invoicesPage(numbers: readonly number[], extra = ''): string {
  const links = numbers
    .map((n) => `<div>
      <a href="#" onclick="window.__clicks.push(this.textContent); return false">Invoice ${String(n)}</a>
    </div>`)
    .join('\n    ')
  return `<!doctype html><html><head><script>window.__clicks = []</script></head><body>
    ${links}
    ${extra}
</body></html>`
}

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

const passes = scriptedVerifier(() => ({ pass: true, reason: 'the invoice opened' }))

// Run 1: a live planner clicks 'Invoice 947', stating the link it means, and the cache stores it.
async function storeInvoice947(cache: MemoryCache, numbers: readonly number[], extra = '') {
  const web = await open(invoicesPage(numbers, extra))
  const planner = scriptedPlanner([
    (screen) => act(
      {
        type: 'click',
        ref: refFor(screen, 'link', 'Invoice 947'),
        target: { role: 'link', name: 'Invoice 947' },
      },
      true,
      'Open invoice 947',
    ),
  ])
  const run = await runScriptedStep({
    adapter: web,
    instruction: INSTRUCTION,
    planner,
    verifier: passes,
    cache,
    plannerConfig: LIMITS,
  })
  return { run, planner, clicks: await pageClicks(web), web }
}

// Run 2: the same instruction on a page with the same cache key; the planner only gives up.
async function replay(cache: MemoryCache, numbers: readonly number[], extra = '') {
  const web = await open(invoicesPage(numbers, extra))
  const planner = scriptedPlanner([() => giveUp('invoice 947 is not on the page')])
  const run = await runScriptedStep({
    adapter: web,
    instruction: INSTRUCTION,
    planner,
    verifier: passes,
    cache,
    plannerConfig: LIMITS,
  })
  return { run, planner, clicks: await pageClicks(web), web }
}

// Run 2 with a second tab open in the context; the first tab stays the acting one.
async function replayWithSecondTab(cache: MemoryCache, numbers: readonly number[]) {
  const web = await open(invoicesPage(numbers))
  await web.getPage()!.context().newPage()
  const planner = scriptedPlanner([() => giveUp('invoice 947 is not on the page')])
  const run = await runScriptedStep({
    adapter: web,
    instruction: INSTRUCTION,
    planner,
    verifier: passes,
    cache,
    plannerConfig: LIMITS,
  })
  return { run, planner, clicks: await pageClicks(web), web }
}

describe('a cached target replays only onto one element with its role and exact name', () => {
  it('947 stored, replayed against 946 alone, is a miss', async () => {
    const cache = memoryCache()
    const first = await storeInvoice947(cache, [947])
    expect(first.clicks).toEqual(['Invoice 947'])
    expect(first.run.result.status).toBe('passed')
    expect(cache.sets).toHaveLength(1)
    expect(cache.store.get(cache.sets[0])?.groundedLocator).toEqual([
      { role: 'link', name: 'Invoice 947' },
    ])

    const second = await replay(cache, [946])
    expect(cache.gets).toEqual([
      { key: cache.sets[0], hit: false },
      { key: cache.sets[0], hit: true },
    ])
    expect(cache.gets.at(-1)!.hit).toBe(true)
    expect(second.run.executed).toEqual([])
    expect(second.planner.calls).toBe(1)
    expect(second.clicks).toEqual([])
    expect(second.clicks).not.toContain('Invoice 946')
    expect(cache.store.size).toBe(0)
    expect(second.run.result.status).toBe('failed')
  }, 90_000)

  it('947 stored, replayed against both, clicks 947 wherever it sits', async () => {
    const cache = memoryCache()
    const first = await storeInvoice947(cache, [947, 946])
    expect(first.clicks).toEqual(['Invoice 947'])
    expect(cache.store.get(cache.sets[0])?.groundedLocator).toEqual([
      { role: 'link', name: 'Invoice 947' },
    ])

    const second = await replay(cache, [946, 947])
    expect(cache.gets.at(-1)).toEqual({ key: cache.sets[0], hit: true })
    expect(second.planner.calls).toBe(0)
    expect(second.clicks).toEqual(['Invoice 947'])
    expect(second.run.result.evidence?.cacheStatus).toBe('hit')
    expect(second.run.result.status).toBe('passed')
  }, 90_000)

  it('the 946 miss is recorded with its reason', async () => {
    const missCache = memoryCache()
    await storeInvoice947(missCache, [947])
    const miss = await replay(missCache, [946])
    expect(missCache.gets.at(-1)).toEqual({ key: missCache.sets[0], hit: true })
    expect(miss.run.result.evidence?.cacheStatus).toBe('miss')
    expect(miss.run.result.evidence?.cacheMiss).toEqual({ reason: 'strict-absent' })

    const hitCache = memoryCache()
    await storeInvoice947(hitCache, [947, 946])
    const hit = await replay(hitCache, [946, 947])
    expect(hitCache.gets.at(-1)).toEqual({ key: hitCache.sets[0], hit: true })
    expect(hit.clicks).toEqual(['Invoice 947'])
    expect(hit.run.result.evidence?.cacheStatus).toBe('hit')
    expect(hit.run.result.evidence).not.toHaveProperty('cacheMiss')
  }, 120_000)
})

describe('a page whose only change is what a control holds keeps its identity and its cached step', () => {
  it("a page whose only change is a field's value keeps its identity hash and hits the cached step", async () => {
    const cache = memoryCache()
    const note = (value: string) => `<input aria-label="Note" value="${value}">`
    const first = await storeInvoice947(cache, [947], note('first draft'))
    const second = await replay(cache, [947], note('second draft'))

    const stored = await first.web.observe()
    const replayed = await second.web.observe()
    const valueOf = (state: typeof stored) => state.elements.find((e) => e.name === 'Note')?.value
    expect([valueOf(stored), valueOf(replayed)]).toEqual(['first draft', 'second draft'])
    expect(stored.tree).toContain('value: "first draft"')
    expect(replayed.tree).toContain('value: "second draft"')
    expect(screenIdentityHash(replayed)).toBe(screenIdentityHash(stored))
    expect(cache.gets.at(-1)).toEqual({ key: cache.sets[0], hit: true })
    expect(second.planner.calls).toBe(0)
    expect(second.clicks).toEqual(['Invoice 947'])
    expect(second.run.result.evidence?.cacheStatus).toBe('hit')
  }, 90_000)

  it('a page whose only change is a ticked box keeps its identity hash and hits the cached step', async () => {
    const cache = memoryCache()
    const paid = (ticked: string) => `<label><input type="checkbox" ${ticked}> Paid</label>`
    const first = await storeInvoice947(cache, [947], paid(''))
    const second = await replay(cache, [947], paid('checked'))

    const stored = await first.web.observe()
    const replayed = await second.web.observe()
    const ticked = (state: typeof stored) =>
      state.elements.find((e) => e.name === 'Paid')?.state.checked
    expect([ticked(stored), ticked(replayed)]).toEqual([false, true])
    expect(screenIdentityHash(replayed)).toBe(screenIdentityHash(stored))
    expect(cache.gets.at(-1)).toEqual({ key: cache.sets[0], hit: true })
    expect(second.planner.calls).toBe(0)
    expect(second.clicks).toEqual(['Invoice 947'])
    expect(second.run.result.evidence?.cacheStatus).toBe('hit')
  }, 90_000)
})

describe('a page whose only change is its text or its tabs keeps its identity and its cached step', () => {
  it('a page whose only change is a paragraph under no element keeps its identity hash and hits the cached step', async () => {
    const cache = memoryCache()
    const shipped = (day: string) => `<p>Shipped on ${day}</p>`
    expect(shipped('Monday')).toHaveLength(shipped('Friday').length)
    const first = await storeInvoice947(cache, [947], shipped('Monday'))
    const second = await replay(cache, [947], shipped('Friday'))

    const stored = await first.web.observe()
    const replayed = await second.web.observe()
    expect(stored.tree.split('\n')).toContain('- text "Shipped on Monday"')
    expect(replayed.tree.split('\n')).toContain('- text "Shipped on Friday"')
    expect(replayed.elements.map((e) => [e.role, e.name]))
      .toEqual(stored.elements.map((e) => [e.role, e.name]))
    expect(screenIdentityHash(replayed)).toBe(screenIdentityHash(stored))
    expect(cache.gets.at(-1)).toEqual({ key: cache.sets[0], hit: true })
    expect(second.planner.calls).toBe(0)
    expect(second.clicks).toEqual(['Invoice 947'])
    expect(second.run.result.evidence?.cacheStatus).toBe('hit')
  }, 90_000)

  it('a replay with a second tab open keeps the identity hash and hits the cached step', async () => {
    const cache = memoryCache()
    const first = await storeInvoice947(cache, [947])
    const second = await replayWithSecondTab(cache, [947])

    const stored = await first.web.observe()
    const replayed = await second.web.observe()
    expect(stored.tabs).toHaveLength(1)
    expect(replayed.tabs).toHaveLength(2)
    expect(replayed.tabs?.map((tab) => tab.acting)).toEqual([true, false])
    expect(screenIdentityHash(replayed)).toBe(screenIdentityHash(stored))
    expect(cache.gets.at(-1)).toEqual({ key: cache.sets[0], hit: true })
    expect(second.planner.calls).toBe(0)
    expect(second.clicks).toEqual(['Invoice 947'])
    expect(second.run.result.evidence?.cacheStatus).toBe('hit')
  }, 90_000)
})

const PASSWORDS = ['made-up-pw-first-61', 'made-up-pw-second-62'] as const

// An unnamed password input the page gave the button role, and a named button.
const PASSWORD_AS_BUTTON_PAGE = `<!doctype html><html><head><script>window.__clicks = []</script></head><body>
  <input id="pw" type="password" role="button" onclick="window.__clicks.push('field')">
  <button type="button" onclick="window.__clicks.push('Continue')">Continue</button>
</body></html>`

async function openWithPassword(
  password: string,
  html = PASSWORD_AS_BUTTON_PAGE,
): Promise<WebPlatformAdapter> {
  const web = await open(html)
  await web.getPage()!.fill('#pw', password)
  return web
}

const clicked = scriptedVerifier(() => ({ pass: true, reason: 'the click landed' }))

async function clickStep(
  cache: MemoryCache,
  password: string,
  instruction: string,
  turn: ScriptedTurn,
  html = PASSWORD_AS_BUTTON_PAGE,
) {
  const web = await openWithPassword(password, html)
  const planner = scriptedPlanner([turn])
  const run = await runScriptedStep({
    adapter: web,
    instruction,
    planner,
    verifier: clicked,
    cache,
    plannerConfig: LIMITS,
  })
  return { run, planner, clicks: await pageClicks(web) }
}

function storedHoldsAPassword(
  cache: MemoryCache,
  passwords: readonly string[] = PASSWORDS,
): boolean {
  const stored = JSON.stringify([...cache.store.values()])
  return passwords.some((password) => stored.includes(password))
}

describe('a native field that carries another role keeps its value out of the identity hash and the cached step', () => {
  it('two passwords in an unnamed password input with the button role give one identity hash, and the input is unnamed both times', async () => {
    const first = await (await openWithPassword(PASSWORDS[0])).observe()
    const second = await (await openWithPassword(PASSWORDS[1])).observe()

    const unnamed = (state: typeof first) =>
      state.elements.filter((e) => e.role === 'button' && e.name !== 'Continue').map((e) => e.name)
    expect(unnamed(first)).toEqual([''])
    expect(unnamed(second)).toEqual([''])
    expect(screenIdentityHash(second)).toBe(screenIdentityHash(first))
  }, 90_000)

  it('a click on the named button stored with one password is replayed from the cache with another, and the stored entry holds neither', async () => {
    const cache = memoryCache()
    const instruction = 'Continue'
    const stored = await clickStep(cache, PASSWORDS[0], instruction, (screen) => act(
      {
        type: 'click',
        ref: refFor(screen, 'button', 'Continue'),
        target: { role: 'button', name: 'Continue' },
      },
      true,
      'Continue',
    ))
    expect(stored.clicks).toEqual(['Continue'])
    expect(cache.sets).toHaveLength(1)

    const replayed = await clickStep(
      cache,
      PASSWORDS[1],
      instruction,
      () => giveUp('Continue is not on the page'),
    )
    expect(cache.gets.at(-1)).toEqual({ key: cache.sets[0], hit: true })
    expect(replayed.planner.calls).toBe(0)
    expect(replayed.clicks).toEqual(['Continue'])
    expect(replayed.run.result.evidence?.cacheStatus).toBe('hit')
    expect(storedHoldsAPassword(cache)).toBe(false)
  }, 120_000)

  it('a click on the password input itself is stored with the input unnamed, and the stored entry holds no password', async () => {
    const cache = memoryCache()
    // The input is the button not named Continue, so the step targets it whatever it is named.
    const field = (screen: Parameters<ScriptedTurn>[0]) =>
      screen.elements.find((e) => e.role === 'button' && e.name !== 'Continue')!.ref!
    const stored = await clickStep(cache, PASSWORDS[0], 'Click the password field', (screen) => act(
      { type: 'click', ref: field(screen) },
      true,
      'Click the password field',
    ))
    expect(stored.clicks).toEqual(['field'])
    expect(stored.run.result.status).toBe('passed')
    expect(cache.sets).toHaveLength(1)
    expect(cache.store.get(cache.sets[0])?.groundedLocator).toEqual([{ role: 'button', name: '' }])
    expect(storedHoldsAPassword(cache)).toBe(false)
  }, 90_000)
})

const NAMING_PASSWORDS = ['made-up-pw-first-63', 'made-up-pw-second-64'] as const

const passwordPage = (body: string): string =>
  `<!doctype html><html><head><script>window.__clicks = []</script></head><body>${body}</body></html>`

// A button labelled by a password field with aria-labelledby, which Playwright names with what the
// field holds.
const LABELLED_BY_PASSWORD_PAGE = passwordPage(`
  <input id="pw" type="password" aria-label="Password">
  <button type="button" aria-labelledby="pw" onclick="window.__clicks.push('Go')">Go</button>`)

// Pages on which Playwright writes what a password field holds into a name: the shape and its page.
const PASSWORD_IN_A_NAME_PAGES = [
  ['a button labelled by the field', LABELLED_BY_PASSWORD_PAGE],
  [
    'a checkbox whose label holds the field',
    passwordPage(`
      <label for="cb">I agree <input id="pw" type="password"> here</label>
      <input type="checkbox" id="cb">`),
  ],
  [
    'a gridcell-role password input drawn tightly inside a table cell',
    passwordPage(
      '<table role="presentation" style="border-collapse:collapse"><tr><td style="padding:0">' +
        '<input id="pw" type="password" role="gridcell" style="display:block"></td></tr></table>',
    ),
  ],
  [
    'a table that takes no pointer input with the field in a cell',
    passwordPage(`
      <table style="pointer-events: none"><tr>
        <td>Password</td><td><input id="pw" type="password"></td>
      </tr></table>`),
  ],
] as const

describe('a password field whose value reached a name keeps it out of the identity hash and the cached step', () => {
  for (const [shape, html] of PASSWORD_IN_A_NAME_PAGES) {
    it(`on a page with ${shape}, the field empty and two passwords give one identity hash`, async () => {
      const web = await open(html)
      const hashes: string[] = []
      for (const password of ['', ...NAMING_PASSWORDS]) {
        await web.getPage()!.setContent(html)
        if (password !== '') await web.getPage()!.fill('#pw', password)
        hashes.push(screenIdentityHash(await web.observe()))
      }

      expect(hashes).toEqual([hashes[0], hashes[0], hashes[0]])
    }, 90_000)
  }

  it('a click on a button labelled by a password field, stored with one password, is replayed from the cache with another, and the stored entry holds neither', async () => {
    const cache = memoryCache()
    const stored = await clickStep(
      cache,
      NAMING_PASSWORDS[0],
      'Go',
      (screen) => act(
        {
          type: 'click',
          ref: refFor(screen, 'button', 'Go'),
          target: { role: 'button', name: 'Go' },
        },
        true,
        'Go',
      ),
      LABELLED_BY_PASSWORD_PAGE,
    )
    expect(stored.clicks).toEqual(['Go'])
    expect(cache.sets).toHaveLength(1)
    expect(cache.store.get(cache.sets[0])?.groundedLocator).toEqual([
      { role: 'button', name: 'Go' },
    ])

    const replayed = await clickStep(
      cache,
      NAMING_PASSWORDS[1],
      'Go',
      () => giveUp('Go is not on the page'),
      LABELLED_BY_PASSWORD_PAGE,
    )
    expect(cache.gets.at(-1)).toEqual({ key: cache.sets[0], hit: true })
    expect(replayed.planner.calls).toBe(0)
    expect(replayed.clicks).toEqual(['Go'])
    expect(replayed.run.result.evidence?.cacheStatus).toBe('hit')
    expect(storedHoldsAPassword(cache, NAMING_PASSWORDS)).toBe(false)
  }, 120_000)
})
