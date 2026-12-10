// A stored role and exact name replay onto the one current element that has them, at any ref.
import { describe, it, expect, vi } from 'vitest'
import { asRef } from '@vostride/agent-qa-schema'
import type { ElementInfo, ScreenState } from '@vostride/agent-qa-schema'
import type { LoopPorts } from '../ports.js'
import type { ActionPlanCache, CacheablePlannedAction, CachedPlanValue, GroundedLocator } from '../../cache/port.js'
import type { Action } from '@vostride/agent-qa-ctrl/adapter'
import type { Planner } from '../types.js'
import { executeStep } from '../index.js'
import { makeScreenState } from '@vostride/agent-qa-ctrl/testing'
import {
  makeActionPlan,
  makeAdapter,
  makePlanner,
  makeStepContext,
  makeVerifier,
  makeLoopPorts,
  type LoopTestPorts,
} from './loop-harness.js'
import { optionsRecordingAdapter, timerRowsScreen } from './fixtures/timer-rows.js'

function ports(overrides: LoopTestPorts): LoopPorts {
  return makeLoopPorts(overrides)
}

function el(ref: string, role: string, name: string): ElementInfo {
  return {
    ref: asRef(ref),
    role,
    name,
    nameNormalized: name.toLowerCase(),
    bounds: { x: 10, y: 10, width: 100, height: 40 },
    center: { x: 60, y: 30 },
    state: { enabled: true, focused: false, visible: true },
    labels: {},
    attributes: {},
  }
}

function screenWith(elements: ElementInfo[]): ScreenState {
  const refMap: ScreenState['refMap'] = {}
  for (const e of elements) {
    refMap[e.ref!] = { bounds: e.bounds!, center: e.center! }
  }
  return makeScreenState({ elements, refMap })
}

function cacheOf(value: CachedPlanValue | null, spy?: { invalidate: () => void }): ActionPlanCache {
  return {
    async get() { return value },
    async set() {},
    async invalidate() { spy?.invalidate() },
  }
}

describe('replay re-ground mapping', () => {
  it('exact replay: a resolving locator replays with NO planner call (preserved contract)', async () => {
    const cached: CachedPlanValue = {
      plannedActions: [{ type: 'click' } as unknown as CacheablePlannedAction],
      groundedLocator: [{ role: 'button', name: 'Log in' }],
      completesStep: true,
    }
    const plannerSpy = vi.fn()
    const result = await executeStep(
      'Click Log in',
      ports({ adapter: makeAdapter(), planner: { plan: plannerSpy } as unknown as Planner, cache: cacheOf(cached) }),
      makeStepContext(),
    )
    expect(result.status).toBe('passed')
    expect(plannerSpy).not.toHaveBeenCalled()
  })

  it('stale ref + unique substring match ⇒ re-ground replay with the patched fresh ref (no replan)', async () => {
    // Replay has no substring rung: the exact stored name replays onto its element at a new ref.
    const cached = (): CachedPlanValue => ({
      plannedActions: [{ type: 'click' } as unknown as CacheablePlannedAction],
      groundedLocator: [{ role: 'button', name: 'Log in' }],
      completesStep: true,
    })
    const moved = screenWith([el('e7', 'button', 'Log in')])
    const plannerSpy = vi.fn()
    const result = await executeStep(
      'Click Log in',
      ports({ adapter: makeAdapter({ observeResults: [moved, moved] }), planner: { plan: plannerSpy } as unknown as Planner, cache: cacheOf(cached()) }),
      makeStepContext(),
    )
    expect(result.status).toBe('passed')
    expect(plannerSpy).not.toHaveBeenCalled()
    expect((result.action as { ref?: string }).ref).toBe('e7')

    const drifted = screenWith([el('e7', 'button', 'Log in now')])
    const invalidateSpy = { invalidate: vi.fn() }
    const replanSpy = vi.fn().mockResolvedValue({ plan: makeActionPlan({ action: { type: 'click', ref: 'e7' } }) })
    const replanned = await executeStep(
      'Click Log in',
      ports({ adapter: makeAdapter({ observeResults: [drifted, drifted] }), planner: { plan: replanSpy }, cache: cacheOf(cached(), invalidateSpy), verifier: makeVerifier() }),
      makeStepContext(),
    )
    expect(replanned.status).toBe('passed')
    expect(invalidateSpy.invalidate).toHaveBeenCalledTimes(1)
    expect(replanSpy).toHaveBeenCalledTimes(1)
  })

  it('ambiguous match on the replay path ⇒ invalidate ⇒ replan, never a pick', async () => {
    const fresh = screenWith([el('e1', 'button', 'Add'), el('e2', 'button', 'Add')])
    const ambiguous: CachedPlanValue = {
      plannedActions: [{ type: 'click' } as unknown as CacheablePlannedAction],
      // Two survivors of role + exact name ⇒ not-unique ⇒ a miss on the cache path.
      groundedLocator: [{ role: 'button', name: 'Add' } satisfies GroundedLocator],
      completesStep: true,
    }
    const invalidateSpy = { invalidate: vi.fn() }
    const plannerSpy = vi.fn().mockResolvedValue({ plan: makeActionPlan({ action: { type: 'click', ref: 'e1' } }) })
    const result = await executeStep(
      'Click Add',
      ports({ adapter: makeAdapter({ observeResults: [fresh, fresh] }), planner: { plan: plannerSpy }, cache: cacheOf(ambiguous, invalidateSpy), verifier: makeVerifier() }),
      makeStepContext(),
    )
    expect(result.status).toBe('passed')
    expect(invalidateSpy.invalidate).toHaveBeenCalledTimes(1)
    expect(plannerSpy).toHaveBeenCalledTimes(1) // ambiguity never first-picks — it replans
  })

  it('a cached drag replays with BOTH fromRef and toRef re-resolved from per-field locators', async () => {
    const fresh = screenWith([el('e5', 'listitem', 'Row one'), el('e6', 'listitem', 'Row two')])
    const cachedDrag: CachedPlanValue = {
      plannedActions: [{ type: 'drag', fromRef: 'stale-from', toRef: 'stale-to' } as unknown as CacheablePlannedAction],
      groundedLocator: [
        { role: 'listitem', name: 'Row one' },
        { role: 'listitem', name: 'Row two' },
      ],
      completesStep: true,
    }
    const plannerSpy = vi.fn()
    const result = await executeStep(
      'Reorder the rows',
      ports({ adapter: makeAdapter({ observeResults: [fresh, fresh] }), planner: { plan: plannerSpy } as unknown as Planner, cache: cacheOf(cachedDrag) }),
      makeStepContext(),
    )
    expect(result.status).toBe('passed')
    expect(plannerSpy).not.toHaveBeenCalled()
    expect((result.action as { fromRef?: string }).fromRef).toBe('e5')
    expect((result.action as { toRef?: string }).toRef).toBe('e6')
  })

  it('a cached coordinate action (tapCoordinate) is non-replayable ⇒ invalidate ⇒ replan', async () => {
    const cachedCoord: CachedPlanValue = {
      plannedActions: [{ type: 'tapCoordinate', coordSpace: 'viewport' } as unknown as CacheablePlannedAction],
      groundedLocator: [],
      completesStep: true,
    }
    const invalidateSpy = { invalidate: vi.fn() }
    const plannerSpy = vi.fn().mockResolvedValue({ plan: makeActionPlan({ action: { type: 'tapCoordinate', x: 10, y: 20, coordSpace: 'viewport' } }) })
    const result = await executeStep(
      'Tap the widget',
      ports({ adapter: makeAdapter(), planner: { plan: plannerSpy }, cache: cacheOf(cachedCoord, invalidateSpy), verifier: makeVerifier() }),
      makeStepContext(),
    )
    expect(result.status).toBe('passed')
    expect(invalidateSpy.invalidate).toHaveBeenCalledTimes(1)
    expect(plannerSpy).toHaveBeenCalledTimes(1)
  })

  it('a cached click saved with row words hands execute those words under its lane', async () => {
    const cached: CachedPlanValue = {
      plannedActions: [{ type: 'click' } as unknown as CacheablePlannedAction],
      groundedLocator: [{ role: 'button', name: 'Stop', row: 'Build web' }],
      completesStep: true,
    }
    const ticked = timerRowsScreen('0:02')
    const { adapter, calls } = optionsRecordingAdapter([ticked])
    const plannerSpy = vi.fn()
    const result = await executeStep(
      'Stop the Build web job',
      ports({
        adapter,
        planner: { plan: plannerSpy } as unknown as Planner,
        cache: cacheOf(cached),
      }),
      makeStepContext(),
    )
    expect(result.status).toBe('passed')
    expect(plannerSpy).not.toHaveBeenCalled()
    expect(calls).toEqual([
      { action: { type: 'click', ref: 'e2' }, options: { statedRowWords: { ref: 'Build web' } } },
    ])
  })

  it('a cached click saved with no row words hands execute the options it handed before', async () => {
    const cached: CachedPlanValue = {
      plannedActions: [{ type: 'click' } as unknown as CacheablePlannedAction],
      groundedLocator: [{ role: 'button', name: 'Log in' }],
      completesStep: true,
    }
    const { adapter, calls } = optionsRecordingAdapter([makeScreenState()])
    const result = await executeStep(
      'Click Log in',
      ports({ adapter, planner: { plan: vi.fn() } as unknown as Planner, cache: cacheOf(cached) }),
      makeStepContext(),
    )
    expect(result.status).toBe('passed')
    expect(calls).toHaveLength(1)
    expect(JSON.stringify(calls[0].options ?? {})).toBe('{}')
  })

  it('a cached drag hands execute each lane\'s stored row words under that lane', async () => {
    const cachedDrag: CachedPlanValue = {
      plannedActions: [{ type: 'drag' } as unknown as CacheablePlannedAction],
      groundedLocator: [
        { role: 'button', name: 'Stop', row: 'Build web' },
        { role: 'button', name: 'Stop', row: 'Deploy docs' },
      ],
      completesStep: true,
    }
    const { adapter, calls } = optionsRecordingAdapter([timerRowsScreen('0:02')])
    const result = await executeStep(
      'Move the Build web job onto Deploy docs',
      ports({
        adapter,
        planner: { plan: vi.fn() } as unknown as Planner,
        cache: cacheOf(cachedDrag),
      }),
      makeStepContext(),
    )
    expect(result.status).toBe('passed')
    expect(calls).toEqual([{
      action: { type: 'drag', fromRef: 'e2', toRef: 'e6' },
      options: { statedRowWords: { fromRef: 'Build web', toRef: 'Deploy docs' } },
    }])
  })

  it('a replayed sub-action\'s grounding evidence names the element it was re-found as', async () => {
    const cached: CachedPlanValue = {
      plannedActions: [{ type: 'click' } as unknown as CacheablePlannedAction],
      groundedLocator: [{ role: 'button', name: 'Stop', row: 'Build web' }],
      completesStep: true,
    }
    const { adapter } = optionsRecordingAdapter([timerRowsScreen('0:02')])
    const result = await executeStep(
      'Stop the Build web job',
      ports({ adapter, planner: { plan: vi.fn() } as unknown as Planner, cache: cacheOf(cached) }),
      makeStepContext(),
    )
    expect(result.status).toBe('passed')
    expect(result.evidence?.subActions?.[0]?.grounding).toEqual({
      descriptor: { role: 'button', name: 'Stop' },
      attempts: [{ stage: 'ref', outcome: 'resolved', resolvedRef: 'e2' }],
    })
  })

  it('a replayed turn the verifier rejected is written again with the row words it was saved with', async () => {
    const cached: CachedPlanValue = {
      plannedActions: [{ type: 'click' } as unknown as CacheablePlannedAction],
      groundedLocator: [{ role: 'button', name: 'Stop', row: 'Build web' }],
      completesStep: true,
    }
    let gets = 0
    const written: CachedPlanValue[] = []
    const cache: ActionPlanCache = {
      async get() { return gets++ === 0 ? cached : null },
      async set(_key, value) { written.push(value) },
      async invalidate() {},
    }
    const ticked = timerRowsScreen('0:02')
    const { adapter } = optionsRecordingAdapter([ticked])
    const planner = vi.fn().mockResolvedValue({
      plan: makeActionPlan({
        action: { type: 'click', ref: 'e4' },
        statedTargets: { ref: { role: 'button', name: 'Stop', row: 'Build api' } },
      }),
    })
    const result = await executeStep(
      'Stop the Build web and Build api jobs',
      ports({
        adapter,
        planner: { plan: planner },
        cache,
        verifier: makeVerifier([
          { success: false, reasoning: 'Build api still runs', isAppError: false },
          { success: true, reasoning: 'Both stopped', isAppError: false },
        ]),
      }),
      makeStepContext(),
    )
    expect(result.status).toBe('passed')
    expect(planner).toHaveBeenCalledTimes(1)
    expect(written).toEqual([
      {
        plannedActions: [{ type: 'click' }],
        groundedLocator: [{ role: 'button', name: 'Stop', row: 'Build web' }],
        completesStep: false,
      },
      {
        plannedActions: [{ type: 'click' }],
        groundedLocator: [{ role: 'button', name: 'Stop', row: 'Build api' }],
        completesStep: true,
      },
    ])
  })

  it('a replayed turn the verifier rejected, saved with no row words, is written again with none', async () => {
    const cached: CachedPlanValue = {
      plannedActions: [{ type: 'click' } as unknown as CacheablePlannedAction],
      groundedLocator: [{ role: 'button', name: 'Stop' }],
      completesStep: true,
    }
    let gets = 0
    const written: CachedPlanValue[] = []
    const cache: ActionPlanCache = {
      async get() { return gets++ === 0 ? cached : null },
      async set(_key, value) { written.push(value) },
      async invalidate() {},
    }
    const { adapter } = optionsRecordingAdapter([timerRowsScreen('0:02', ['Build web'])])
    const planner = vi.fn().mockResolvedValue({
      plan: makeActionPlan({ action: { type: 'click', ref: 'e2' } }),
    })
    const result = await executeStep(
      'Stop the Build web job twice',
      ports({
        adapter,
        planner: { plan: planner },
        cache,
        verifier: makeVerifier([
          { success: false, reasoning: 'Build web still runs', isAppError: false },
          { success: true, reasoning: 'Stopped', isAppError: false },
        ]),
      }),
      makeStepContext(),
    )
    expect(result.status).toBe('passed')
    expect(planner).toHaveBeenCalledTimes(1)
    expect(written).toEqual([
      {
        plannedActions: [{ type: 'click' }],
        groundedLocator: [{ role: 'button', name: 'Stop' }],
        completesStep: false,
      },
      {
        plannedActions: [{ type: 'click' }],
        groundedLocator: [{ role: 'button', name: 'Stop' }],
        completesStep: true,
      },
    ])
  })

  it('every grounded sub-action recorded during a live plan carries the §A8 grounding block', async () => {
    const result = await executeStep(
      'Click Log in',
      ports({ adapter: makeAdapter(), planner: makePlanner(), verifier: makeVerifier() }),
      makeStepContext(),
    )
    expect(result.status).toBe('passed')
    const sub = result.evidence?.subActions?.[0] as { grounding?: { attempts: unknown[] } } | undefined
    expect(sub?.grounding).toBeDefined()
    expect(Array.isArray(sub?.grounding?.attempts)).toBe(true)
  })
})
