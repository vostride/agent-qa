// The adapter shows the prior screen until its first dispatch, so the loop's settle reads it twice.
import { describe, expect, it } from 'vitest'
import { readTargetRefusalMeta } from '@vostride/agent-qa-schema'
import type { DownloadEvidence, ScreenState } from '@vostride/agent-qa-schema'
import type { Action, ActionResult, PlatformAdapter } from '@vostride/agent-qa-ctrl/adapter'
import { buildScreenState, renderTargetMismatch, type InterimNode } from '@vostride/agent-qa-ctrl'
import { executeStep } from '../index.js'
import type { ActionPlan } from '../types.js'
import { makeLoopPorts, makePlanner, makeStepContext } from './loop-harness.js'

function screenOf(nodes: InterimNode[]): ScreenState {
  return buildScreenState({
    platform: 'android',
    nodes: nodes.map((node, i) => ({
      bounds: { x: 0, y: i * 60, width: 400, height: 50 },
      ...node,
    })),
    viewport: { width: 400, height: 800 },
    scroll: { offsetX: 0, offsetY: 0, contentWidth: 400, contentHeight: 800 },
    coordSpace: 'viewport',
    timestamp: 0,
  }).state
}

function refNamed(screen: ScreenState, name: string): string {
  const element = screen.elements.find((candidate) => candidate.name === name)
  if (element === undefined) throw new Error(`no element named ${name}`)
  return element.ref
}

type RecordingAdapter = PlatformAdapter & { executed: Action[] }

function adapter(
  prior: ScreenState,
  fresh: ScreenState,
  results: ActionResult[],
): RecordingAdapter {
  const executed: Action[] = []
  return {
    executed,
    platform: 'android',
    async setup() {},
    async cleanup() {},
    async observe() {
      return executed.length === 0 ? prior : fresh
    },
    async execute(action: Action) {
      const result = results[Math.min(executed.length, results.length - 1)]!
      executed.push(action)
      return result
    },
  }
}

const GIVE_UP: ActionPlan = {
  reasoning: 'giving up',
  action: { type: 'delay', ms: 0 },
  confidence: 0.9,
  stepComplete: false,
  stepFailed: true,
}

function plan(action: ActionPlan['action']): ActionPlan {
  return { reasoning: 'scripted', action, confidence: 0.9, stepComplete: true, stepFailed: false }
}

async function run(
  prior: ScreenState,
  fresh: ScreenState,
  results: ActionResult[],
  action: ActionPlan['action'],
) {
  const a = adapter(prior, fresh, results)
  const result = await executeStep(
    'Click Save',
    makeLoopPorts({
      adapter: a,
      planner: makePlanner([plan(action), GIVE_UP]),
      plannerConfig: { maxActions: 10, maxPlanningTurns: 10, previousStepCount: 0 },
    }),
    makeStepContext(),
  )
  return { a, result, sub: result.evidence?.subActions[0] }
}

const CLIPBOARD_WRITE = { source: 'writeText', text: 'ORDER-4471', readBack: 'matched' }
const FIRST_EVIDENCE = {
  clipboard: [{ source: 'writeText', text: 'ORDER-4471', truncated: false, readBack: 'matched' }],
}

const REPORT: DownloadEvidence = {
  suggestedFilename: 'report.csv',
  extension: '.csv',
  size: 18,
  sha256: 'a'.repeat(64),
  state: 'completed',
}

const BINDING = { outcome: 'binding-lost', ref: 'e1', inputSent: false }
const FIRST: ActionResult = {
  success: false,
  error: 'binding-lost: ref e1 — the observed element is no longer on the page; nothing was sent',
  metadata: { binding: BINDING, clipboard: [CLIPBOARD_WRITE], dispatch: 'first' },
}
const SECOND: ActionResult = {
  success: true,
  metadata: { download: [REPORT], dispatch: 'second' },
}

const PRIOR = screenOf([
  { role: 'button', name: 'Save' },
  { role: 'button', name: 'Cancel' },
])
// A banner is inserted first, so the fresh "Save" sits at the prior "Cancel"'s ref.
const HEALED = screenOf([
  { role: 'button', name: 'Banner' },
  { role: 'button', name: 'Save' },
  { role: 'button', name: 'Cancel' },
])
const SAVE = { role: 'button', name: 'Save' }

describe('the dispatch a healed action keeps', () => {
  it('a healed action keeps the second dispatch: its result and only its evidence', async () => {
    const { a, result, sub } = await run(PRIOR, HEALED, [FIRST, SECOND], {
      type: 'click',
      ref: 'e1',
      target: SAVE,
    })

    expect(a.executed).toEqual([
      { type: 'click', ref: 'e1' },
      { type: 'click', ref: refNamed(HEALED, 'Save') },
    ])
    expect(result.status).toBe('passed')
    expect(result.evidence?.subActions).toHaveLength(1)
    expect(sub?.result.success).toBe(true)
    expect(sub?.result.metadata).toEqual({ dispatch: 'second' })
    expect(sub?.operationEvidence).toEqual({ downloads: [REPORT] })
  })

  it('a heal refused on its stated target keeps the first dispatch, refusal added', async () => {
    const fresh = screenOf([
      { role: 'button', name: 'Banner' },
      { role: 'listitem', text: 'Lane 2' },
      { role: 'button', name: 'Save', parentIndex: 1 },
      { role: 'button', name: 'Cancel' },
    ])
    const { a, sub } = await run(PRIOR, fresh, [FIRST, SECOND], {
      type: 'click',
      ref: 'e1',
      target: { ...SAVE, row: 'Lane 1' },
    })

    expect(a.executed).toHaveLength(1)
    expect(sub?.result.success).toBe(false)
    expect(sub?.result.metadata).toEqual({
      binding: BINDING,
      dispatch: 'first',
      targetRefusal: expect.objectContaining({ kind: 'target-mismatch', path: 'heal' }),
    })
    const block = readTargetRefusalMeta(sub!.result)!
    expect(sub?.result.error).toBe(
      renderTargetMismatch({
        lane: block.lane,
        ref: refNamed(fresh, 'Save'),
        stated: block.stated,
        observed: block.observed,
        reasons: block.reasons,
      }),
    )
    expect(sub?.operationEvidence).toEqual(FIRST_EVIDENCE)
  })

  it('an unproven heal adds heal to the binding block and keeps the first evidence', async () => {
    const fresh = screenOf([
      { role: 'button', name: 'Banner' },
      { role: 'button', name: 'Cancel' },
    ])
    const { a, sub } = await run(PRIOR, fresh, [FIRST, SECOND], {
      type: 'click',
      ref: 'e1',
      target: SAVE,
    })

    expect(a.executed).toHaveLength(1)
    expect(sub?.result.success).toBe(false)
    expect(sub?.result.metadata).toEqual({
      binding: { ...BINDING, heal: 'absent' },
      dispatch: 'first',
    })
    expect(sub?.operationEvidence).toEqual(FIRST_EVIDENCE)
  })

  it('a healed action is sent again with no desired-state check on the fresh screen', async () => {
    const toggle = (checked: boolean): InterimNode => ({
      role: 'switch',
      name: 'Dark theme',
      state: { checked },
      attributes: { checkable: 'true', checked: String(checked) },
    })
    const prior = screenOf([toggle(false), { role: 'button', name: 'Cancel' }])
    const fresh = screenOf([
      { role: 'button', name: 'Banner' },
      toggle(true),
      { role: 'button', name: 'Cancel' },
    ])
    const { a, result, sub } = await run(prior, fresh, [FIRST, SECOND], {
      type: 'tap',
      ref: 'e1',
      desiredState: 'checked',
    })

    expect(a.executed).toEqual([
      { type: 'tap', ref: 'e1', desiredState: 'checked' },
      { type: 'tap', ref: refNamed(fresh, 'Dark theme'), desiredState: 'checked' },
    ])
    expect(result.status).toBe('passed')
    expect(sub?.result.success).toBe(true)
    expect(sub?.result.metadata).toEqual({ dispatch: 'second' })
    expect(sub?.operationEvidence).toEqual({ downloads: [REPORT] })
  })
})
