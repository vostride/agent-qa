import { afterEach, describe, expect, it } from 'vitest'
import type { Planner, PlannerConfig } from '@vostride/agent-qa-runner'
import { readBindingOutcomeMeta } from '@vostride/agent-qa-schema'
import { WebPlatformAdapter } from '../adapter.js'
import {
  act,
  changingBeforeDispatch,
  refFor,
  runScriptedStep,
  scriptedPlanner,
  scriptedVerifier,
  type PageChange,
} from './fixtures/scripted-loop.js'

const LIMITS: PlannerConfig = { maxActions: 30, maxPlanningTurns: 30, previousStepCount: 0 }

// One step is visible at a time; each Next logs what the page received before it moves on.
const WIZARD_PAGE = `<!doctype html><html><head><script>
  window.__sent = []
  window.show = (n) => {
    for (const step of document.querySelectorAll('section')) step.hidden = step.dataset.step !== String(n)
  }
</script></head><body>
  <section data-step="1">
    <h1>Step 1 of 3</h1>
    <label>Name <input name="name"></label>
    <button type="button" onclick="window.__sent.push('next:1'); window.show(2)">Next</button>
  </section>
  <section data-step="2" hidden>
    <h1>Step 2 of 3</h1>
    <label>Company <input name="company"></label>
    <button type="button" onclick="window.__sent.push('next:2'); window.show(3)">Next</button>
  </section>
  <section data-step="3" hidden>
    <h1>Step 3 of 3</h1>
  </section>
</body></html>`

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

type WizardWindow = { __sent: string[]; show(n: number): void }

async function pageSent(web: WebPlatformAdapter): Promise<string[]> {
  return web.getPage()!.evaluate(() => (globalThis as unknown as WizardWindow).__sent)
}

async function visibleStep(web: WebPlatformAdapter): Promise<string | undefined> {
  return web.getPage()!.evaluate(() => {
    type Section = { hidden: boolean; dataset: { step?: string } }
    const doc = (globalThis as unknown as { document: { querySelectorAll(s: string): Section[] } })
      .document
    return [...doc.querySelectorAll('section')].find((step) => !step.hidden)?.dataset.step
  })
}

// A slow response lands: the wizard moves to step 2 by itself, with nothing logged.
const stepTwoArrives: PageChange = (page) =>
  page.evaluate(() => (globalThis as unknown as WizardWindow).show(2))

const passes = scriptedVerifier(() => ({ pass: true, reason: 'the company was entered' }))

describe('a single-page wizard whose Next is replaced before dispatch', () => {
  it('receives nothing before the planner is handed step 2, and never its Next', async () => {
    const web = await open(WIZARD_PAGE)
    const changing = changingBeforeDispatch(web, stepTwoArrives, pageSent)
    const replans: {
      sent: string[]
      heading: string | undefined
      next: string
      staleBinding: string | undefined
    }[] = []
    // The second turn sees step 2: it fills Company and claims completion, and clicks no Next.
    const planner = scriptedPlanner([
      (screen) => act(
        { type: 'click', ref: refFor(screen, 'button', 'Next') },
        false,
        'Move past the first step',
      ),
      (screen) => act(
        { type: 'fill', ref: refFor(screen, 'textbox', 'Company'), text: 'Acme' },
        true,
        'Step 2 asks for the company',
      ),
    ])
    const reading: Planner = {
      async plan(step, screen, context) {
        if (planner.calls > 0) {
          replans.push({
            sent: await pageSent(web),
            heading: screen.elements.find((element) => element.role === 'heading')?.name,
            next: refFor(screen, 'button', 'Next'),
            staleBinding: context.staleBinding,
          })
        }
        return planner.plan(step, screen, context)
      },
    }
    const run = await runScriptedStep({
      adapter: changing.adapter,
      instruction: 'Fill in the sign-up wizard',
      planner: reading,
      verifier: passes,
      plannerConfig: LIMITS,
    })

    expect(readBindingOutcomeMeta(changing.firstResult())?.outcome).toBe('binding-lost')
    expect(changing.logAfterFirst()).toEqual([])
    expect(planner.calls).toBe(2)
    expect(replans).toHaveLength(1)
    const [replan] = replans
    expect(replan!.sent).toEqual([])
    expect(replan!.heading).toBe('Step 2 of 3')
    expect(replan!.staleBinding).toContain(
      `exactly one element has the same role and exact name: ref ${replan!.next}. `
        + 'Neither element is in a row, so nothing else was compared: it may be a different '
        + 'element.',
    )

    expect(run.result.status).toBe('passed')
    const sent = await pageSent(web)
    expect(sent).not.toContain('next:2')
    expect(sent).toEqual([])
    expect(await visibleStep(web)).toBe('2')
    expect(await web.getPage()!.inputValue('input[name="company"]')).toBe('Acme')

    const subActions = run.result.evidence!.subActions
    expect(subActions).toHaveLength(2)
    const [refused, fill] = subActions
    expect(refused!.result.success).toBe(false)
    expect(readBindingOutcomeMeta(refused!.result)).toEqual({
      outcome: 'binding-lost',
      ref: (refused!.plannedAction as { ref?: string }).ref,
      inputSent: false,
      proposal: { ref: replan!.next },
    })
    expect(fill!.plannedAction).toMatchObject({ type: 'fill', text: 'Acme' })
    expect(fill!.result.success).toBe(true)
    expect(fill!.grounding?.usedProposedRef).toBeUndefined()
  }, 90_000)
})
