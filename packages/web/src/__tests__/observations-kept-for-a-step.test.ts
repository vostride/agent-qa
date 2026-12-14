import { afterEach, expect, it } from 'vitest'
import type { CtrlObservation, CtrlSession } from '@vostride/agent-qa-ctrl'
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
  await adapter?.cleanup()
  adapter = undefined
}, 60_000)

it('keeps both planning observations and the final one through verification, then only the last', async () => {
  adapter = new WebPlatformAdapter()
  try {
    await adapter.setup({ platform: 'web', browser: { name: 'chromium', headless: true } })
  } catch (error) {
    throw new Error('Real Chromium required: run `pnpm exec playwright install chromium`', {
      cause: error,
    })
  }
  await adapter.getPage()!.setContent(`
    <h1>Ready</h1>
    <button onclick="document.querySelector('h1').textContent = 'Started'">Start</button>
    <button onclick="document.querySelector('h1').textContent = 'Finished'">Finish</button>
  `)
  const planner = scriptedPlanner([
    (screen) => act({ type: 'click', ref: refFor(screen, 'button', 'Start') }, false, 'Start'),
    (screen) => act({ type: 'click', ref: refFor(screen, 'button', 'Finish') }, true, 'Finish'),
  ])
  let session!: CtrlSession
  const held: (CtrlObservation | undefined)[] = []
  const verifier = scriptedVerifier(({ record, after }) => {
    for (const { id } of record?.observations ?? []) held.push(session.retained(id))
    return { pass: after.tree.includes('Finished'), reason: 'The heading reads Finished' }
  })
  const { result } = await runScriptedStep({
    adapter,
    instruction: 'Click Start and then Finish',
    planner,
    verifier,
    plannerConfig: { maxActions: 4, maxPlanningTurns: 4, previousStepCount: 0 },
    onSession: (created) => { session = created },
  })

  expect(result.status).toBe('passed')
  const { record, before, after } = verifier.inputs[0]!
  const entries = record?.observations ?? []
  expect(entries.map((entry) => entry.for)).toEqual(['plan', 'plan', 'verify'])
  const ids = entries.map((entry) => entry.id)
  expect(new Set(ids).size).toBe(ids.length)
  expect(held.map((observation) => observation?.id)).toEqual(ids)
  expect(held[0]?.state).toBe(before)
  expect(held[1]?.state.tree).toContain('Started')
  expect(held[2]?.state).toBe(after)
  for (const observation of held) {
    expect(observation?.fullTree?.length).toBeGreaterThan(0)
    expect(observation?.screenshot?.length).toBeGreaterThan(0)
  }
  expect(session.retained(ids[0]!)).toBeUndefined()
  expect(session.retained(ids[1]!)).toBeUndefined()
  expect(session.retained(ids[2]!)).toBe(held[2])
}, 60_000)
