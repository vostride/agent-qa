import { afterEach, expect, it, vi } from 'vitest'
import type { CtrlSession } from '@vostride/agent-qa-ctrl'
import { WebPlatformAdapter } from '../adapter.js'
import {
  act,
  refFor,
  runScriptedStep,
  scriptedPlanner,
  scriptedVerifier,
} from './fixtures/scripted-loop.js'

let adapter: WebPlatformAdapter | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

it('ties the verdict to one screen and image while earlier screens remain searchable', async () => {
  const web = new WebPlatformAdapter()
  adapter = web
  try {
    await web.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  await web.getPage()!.setContent(`
    <p>Draft order</p>
    <h1>Basket</h1>
    <button onclick="document.querySelector('p').remove()">Dismiss</button>
    <button onclick="document.querySelector('h1').textContent = 'Summary'">Review</button>
    <button onclick="document.querySelector('h1').textContent = 'Order placed'">Confirm</button>
  `)
  const planner = scriptedPlanner([
    (screen) => act({ type: 'click', ref: refFor(screen, 'button', 'Dismiss') }, false, 'Dismiss'),
    (screen) => act({ type: 'click', ref: refFor(screen, 'button', 'Review') }, false, 'Review'),
    (screen) => act({ type: 'click', ref: refFor(screen, 'button', 'Confirm') }, true, 'Confirm'),
  ])
  let session!: CtrlSession
  const verifier = scriptedVerifier(({ record, after, screenshot }) => {
    const entries = record?.observations ?? []
    expect(entries.map((entry) => entry.for)).toEqual(['plan', 'plan', 'plan', 'verify'])
    const ids = entries.map(({ id }) => id)
    const held = ids.map((id) => session.retained(id))
    expect(held.map((observation) => observation?.id)).toEqual(ids)
    expect(held[1]!.state.tree).not.toContain('Draft order')
    expect(held[2]!.state.tree).toContain('Summary')

    const verified = held.at(-1)!
    expect(verified.settled).toBe(true)
    expect(verified.state).toBe(after)
    expect(verified.screenshot?.length).toBeGreaterThan(0)
    expect(screenshot).toBeDefined()
    expect(verified.screenshot!.equals(screenshot!)).toBe(true)

    const observe = vi.spyOn(web, 'observe')
    const execute = vi.spyOn(web, 'execute')
    const shot = vi.spyOn(web, 'screenshot')
    const capture = vi.spyOn(web, 'captureShot')
    const first = ids[0]!
    expect(session.find({ observationId: first, text: 'Draft order' })).toMatchObject({
      kind: 'found',
      coverage: { observation: { id: first, latest: false } },
      report: expect.arrayContaining([
        `answered from observation ${first}, which is not the latest`,
      ]),
    })
    expect(session.find({ observationId: verified.id, text: 'Draft order' }).kind).toBe('not-found')
    expect(observe).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(shot).not.toHaveBeenCalled()
    expect(capture).not.toHaveBeenCalled()
    return { pass: after.tree.includes('Order placed'), reason: 'The heading reads Order placed' }
  })
  const { result } = await runScriptedStep({
    adapter: web,
    instruction: 'Dismiss the notice, review the basket and confirm the order',
    planner,
    verifier,
    plannerConfig: { maxActions: 4, maxPlanningTurns: 4, previousStepCount: 0 },
    onSession: (created) => {
      session = created
    },
  })

  expect(result.status).toBe('passed')
  const entries = verifier.inputs[0]!.record!.observations!
  const ids = entries.map(({ id }) => id)
  expect(new Set(ids).size).toBe(ids.length)
  const planned = result.evidence?.subActions.map((action) => action.observation?.id)
  expect(planned).toEqual(ids.slice(0, 3))
  const verifiedId = ids.at(-1)!
  expect(result.evidence?.verifiedObservation?.id).toBe(verifiedId)

  const expired = { kind: 'refused', reason: 'observation-not-retained' }
  expect(session.find({ observationId: ids[0]!, text: 'Draft order' })).toMatchObject(expired)
  expect(session.find({ observationId: verifiedId, text: 'Order placed' })).toMatchObject({
    kind: 'found',
    coverage: { observation: { id: verifiedId, latest: true } },
  })
  session.forgetObservations()
  for (const observationId of ids) {
    expect(session.find({ observationId, text: 'Order placed' })).toMatchObject(expired)
  }
  const next = await session.observe()
  expect(ids).not.toContain(next.id)
}, 60_000)
