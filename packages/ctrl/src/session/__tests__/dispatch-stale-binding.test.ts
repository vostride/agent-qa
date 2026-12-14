import { describe, expect, it } from 'vitest'

import { asRef, screenIdentityHash } from '@vostride/agent-qa-schema'
import type { Action, ElementInfo, ScreenState } from '@vostride/agent-qa-schema'

import type { StatedTargets } from '../../grounding/stated-target.js'
import { SecretRedactor, SecretStore } from '../../secrets.js'
import { makeScreenState } from '../../testing/screen-fixtures.js'
import { createCtrlSession } from '../session.js'
import type { CtrlActionMeter } from '../status.js'
import { makeFakeAdapter } from './fake-adapter.js'
import { rowsScreen } from './row-screens.js'

function countingMeter(): CtrlActionMeter & { calls: number } {
  const meter = {
    calls: 0,
    tryDebitAction() {
      meter.calls++
      return true
    },
  }
  return meter
}

function button(ref: string, name: string): ElementInfo {
  return {
    ref: asRef(ref),
    role: 'button',
    name,
    nameNormalized: name.toLowerCase(),
    state: { enabled: true, focused: false, visible: true },
    labels: {},
    attributes: {},
  }
}

const box = { bounds: { x: 0, y: 0, width: 10, height: 10 }, center: { x: 5, y: 5 } }

// The ref map holds every element's ref beside the fixture's own, so the gate finds the refs.
const screenWith = (...elements: ElementInfo[]): ScreenState => {
  const fixture = makeScreenState({ elements })
  const refs = Object.fromEntries(elements.map((element) => [element.ref, box]))
  return { ...fixture, refMap: { ...fixture.refMap, ...refs } }
}

const planned = screenWith(button('e12', 'Next'), button('e13', 'Back'))
const replaced = screenWith(button('e31', 'Next'), button('e32', 'Back'))
const gone = screenWith(button('e32', 'Back'))
const doubled = screenWith(button('e31', 'Next'), button('e33', 'Next'), button('e32', 'Back'))

const click = { type: 'click', ref: 'e12' } as Action
const missed = 'Unknown ref "e12"'
const miss = { error: missed }

const loop = { decidedBy: 'agent-qa-loop', verification: 'none' } as const

function firstEnvelope(state: ScreenState) {
  return {
    capturedAt: state.timestamp,
    refMode: 'stable',
    viewport: { width: 390, height: 844 },
    loaded: 'not-reported',
    unchanged: false,
  }
}

describe('a ref miss reported to the session', () => {
  it('proposes the one element with the same role, name and row on a fresh screen', async () => {
    const fake = makeFakeAdapter({ observeResults: [replaced] })
    const meter = countingMeter()
    const session = createCtrlSession(fake.adapter)

    const reported = await session.reportRefMiss(click, miss, {
      decidedBy: 'agent-qa-loop',
      screen: planned,
      meter,
    })

    expect(reported).toStrictEqual({
      status: 'refused',
      reason: 'ref-unresolved',
      ...loop,
      result: {
        success: false,
        error: missed,
        metadata: {
          binding: {
            outcome: 'ref-unresolved',
            ref: 'e12',
            inputSent: false,
            proposal: { ref: 'e31' },
          },
        },
      },
      error: missed,
      staleBinding: {
        observation: {
          id: 'o1',
          state: replaced,
          hash: screenIdentityHash(replaced),
          settled: false,
          ...firstEnvelope(replaced),
        },
        proposal: { kind: 'proposed', refs: { ref: 'e31' }, rowsCompared: false },
      },
    })
    expect(reported.staleBinding.observation.state).toBe(replaced)
    expect(fake.calls).toStrictEqual(['observe'])
    expect(meter.calls).toBe(0)
  })

  it.each([
    { label: 'no element matches', fresh: gone, heal: { heal: 'absent' }, why: 'absent' },
    {
      label: 'more than one matches',
      fresh: doubled,
      heal: { heal: 'not-unique' },
      why: 'not-unique',
    },
  ] as const)('records why there is no proposal when $label', async ({ fresh, heal, why }) => {
    const session = createCtrlSession(makeFakeAdapter({ observeResults: [fresh] }).adapter)

    const reported = await session.reportRefMiss(click, miss, {
      decidedBy: 'agent-qa-loop',
      screen: planned,
    })

    expect(reported).toStrictEqual({
      status: 'refused',
      reason: 'ref-unresolved',
      ...loop,
      result: {
        success: false,
        error: missed,
        metadata: { binding: { outcome: 'ref-unresolved', ref: 'e12', inputSent: false, ...heal } },
      },
      error: missed,
      staleBinding: {
        observation: {
          id: 'o1',
          state: fresh,
          hash: screenIdentityHash(fresh),
          settled: false,
          ...firstEnvelope(fresh),
        },
        proposal: { kind: 'none', why },
      },
    })
  })

  it('records neither a proposal nor a reason when no planned screen was handed in', async () => {
    const session = createCtrlSession(makeFakeAdapter({ observeResults: [replaced] }).adapter)

    const reported = await session.reportRefMiss(click, miss, { decidedBy: 'caller' })

    expect(reported).toStrictEqual({
      status: 'refused',
      reason: 'ref-unresolved',
      decidedBy: 'caller',
      verification: 'none',
      result: {
        success: false,
        error: missed,
        metadata: { binding: { outcome: 'ref-unresolved', ref: 'e12', inputSent: false } },
      },
      error: missed,
      staleBinding: {
        observation: {
          id: 'o1',
          state: replaced,
          hash: screenIdentityHash(replaced),
          settled: false,
          ...firstEnvelope(replaced),
        },
        proposal: { kind: 'unknown' },
      },
    })
  })

  it('stores the ref its caller names as the one that missed', async () => {
    const session = createCtrlSession(makeFakeAdapter({ observeResults: [replaced] }).adapter)
    const drag = { type: 'drag', fromRef: 'e3', toRef: 'e9' } as Action

    const reported = await session.reportRefMiss(
      drag,
      { error: 'Unknown ref "e9"', ref: 'e9' },
      { decidedBy: 'agent-qa-loop' },
    )

    expect(reported.result.metadata).toStrictEqual({
      binding: { outcome: 'ref-unresolved', ref: 'e9', inputSent: false },
    })
  })

  it("masks a declared secret's value in the ref it stores", async () => {
    const secretStore = new SecretStore({ PASSWORD: 'tulip-orbit-7731' })
    const session = createCtrlSession(makeFakeAdapter({ observeResults: [replaced] }).adapter)
    const drag = { type: 'drag', fromRef: 'e3', toRef: 'row-tulip-orbit-7731' } as Action

    const reported = await session.reportRefMiss(
      drag,
      { error: 'Unknown ref', ref: 'row-tulip-orbit-7731' },
      { decidedBy: 'agent-qa-loop', secretRedactor: new SecretRedactor(secretStore) },
    )

    expect(reported.result.metadata).toStrictEqual({
      binding: { outcome: 'ref-unresolved', ref: 'row-[secret:PASSWORD]', inputSent: false },
    })
  })

  it("stores the action's first ref when its caller names none, and no block for an action with no ref", async () => {
    const session = createCtrlSession(makeFakeAdapter({ observeResults: [replaced] }).adapter)
    const drag = { type: 'drag', fromRef: 'e3', toRef: 'e9' } as Action
    const navigate = { type: 'navigate', url: 'https://example.com' } as Action

    const dragged = await session.reportRefMiss(
      drag,
      { error: 'resolved to 2 elements' },
      { decidedBy: 'agent-qa-loop' },
    )
    const navigated = await session.reportRefMiss(
      navigate,
      { error: 'no ref' },
      { decidedBy: 'agent-qa-loop' },
    )

    expect(dragged.result.metadata).toStrictEqual({
      binding: { outcome: 'ref-unresolved', ref: 'e3', inputSent: false },
    })
    expect(navigated.result).toStrictEqual({ success: false, error: 'no ref' })
    expect(navigated.reason).toBe('ref-unresolved')
  })

  it('observes with the settle and the screenshot it is asked for', async () => {
    const image = Buffer.from('png')
    const fake = makeFakeAdapter({ observeResults: [replaced], screenshot: async () => image })
    const session = createCtrlSession(fake.adapter)

    const reported = await session.reportRefMiss(click, miss, {
      decidedBy: 'agent-qa-loop',
      screen: planned,
      staleBindingObserve: { settle: { maxPolls: 3, intervalMs: 0 }, screenshot: true },
    })

    expect(reported.staleBinding.observation).toStrictEqual({
      id: 'o1',
      state: replaced,
      hash: screenIdentityHash(replaced),
      settled: true,
      ...firstEnvelope(replaced),
      screenshot: image,
      imageCapturedAt: expect.any(Number),
    })
    expect(fake.calls).toStrictEqual(['observe', 'observe', 'screenshot'])
  })

  it('observes once with no screenshot when no observe options are handed in', async () => {
    const fake = makeFakeAdapter({
      observeResults: [replaced],
      screenshot: async () => Buffer.from('png'),
    })
    const session = createCtrlSession(fake.adapter)

    const reported = await session.reportRefMiss(click, miss, {
      decidedBy: 'agent-qa-loop',
      screen: planned,
    })

    expect('screenshot' in reported.staleBinding.observation).toBe(false)
    expect(fake.calls).toStrictEqual(['observe'])
  })

  it("never calls the adapter's execute and never debits a bound meter", async () => {
    const fake = makeFakeAdapter({ observeResults: [replaced] })
    const meter = countingMeter()
    const session = createCtrlSession(fake.adapter)

    await session.reportRefMiss(click, miss, {
      decidedBy: 'agent-qa-loop',
      screen: planned,
      meter,
      staleBindingObserve: { settle: { maxPolls: 3, intervalMs: 0 } },
    })

    expect(fake.calls).toStrictEqual(['observe', 'observe'])
    expect(fake.executed).toStrictEqual([])
    expect(meter.calls).toBe(0)
  })

  it("takes the next id of the session's counter for its observation", async () => {
    const session = createCtrlSession(makeFakeAdapter({ observeResults: [replaced] }).adapter)

    const first = await session.observe()
    const reported = await session.reportRefMiss(click, miss, { decidedBy: 'agent-qa-loop' })
    const last = await session.observe()

    expect([first.id, reported.staleBinding.observation.id, last.id]).toStrictEqual([
      'o1',
      'o2',
      'o3',
    ])
  })

  it("masks a declared secret's value in the reported error", async () => {
    const secretStore = new SecretStore({ PASSWORD: 'tulip-orbit-7731' })
    const session = createCtrlSession(makeFakeAdapter({ observeResults: [replaced] }).adapter)

    const reported = await session.reportRefMiss(
      click,
      { error: 'Unknown ref near tulip-orbit-7731' },
      { decidedBy: 'agent-qa-loop', secretRedactor: new SecretRedactor(secretStore) },
    )

    expect(reported.error).toBe('Unknown ref near [secret:PASSWORD]')
    expect(reported.result.error).toBe('Unknown ref near [secret:PASSWORD]')
  })

  it('rejects with the observe, and the next observation takes the next unused id', async () => {
    const fake = makeFakeAdapter({ observeResults: [replaced] })
    const session = createCtrlSession(fake.adapter)
    const scripted = fake.adapter.observe

    const first = await session.observe()
    fake.adapter.observe = async () => {
      throw new Error('observe failed')
    }
    await expect(
      session.reportRefMiss(click, miss, { decidedBy: 'agent-qa-loop', screen: planned }),
    ).rejects.toThrow('observe failed')
    fake.adapter.observe = scripted
    const next = await session.observe()

    expect([first.id, next.id]).toStrictEqual(['o1', 'o2'])
    expect(fake.executed).toStrictEqual([])
  })

  it('rejects when the run is cancelled before it observes', async () => {
    const fake = makeFakeAdapter({ observeResults: [replaced] })
    const session = createCtrlSession(fake.adapter)
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))

    await expect(
      session.reportRefMiss(click, miss, {
        decidedBy: 'agent-qa-loop',
        screen: planned,
        signal: controller.signal,
      }),
    ).rejects.toThrow('cancelled')
    expect((await session.observe()).id).toBe('o1')
  })
})

describe('a proposal by the stated row words', () => {
  const clickStop = { type: 'click', ref: 'e2' } as Action
  const stop = (row: string): StatedTargets => ({ ref: { role: 'button', name: 'Stop', row } })
  const changed = {
    success: false,
    error: 'The element under e2 changed',
    metadata: { binding: { outcome: 'binding-changed', ref: 'e2', inputSent: false } },
  }

  it("after an adapter's changed-binding block, matches the proposal by the stated words that name one row of the planned screen", async () => {
    const proposals = []
    for (const statedTargets of [stop('Build web'), stop('Build'), undefined]) {
      const fake = makeFakeAdapter({
        executeResult: changed,
        observeResults: [rowsScreen('0:02', 11)],
      })
      const dispatched = await createCtrlSession(fake.adapter).dispatch(clickStop, {
        decidedBy: 'agent-qa-loop',
        screen: rowsScreen('0:01'),
        ...(statedTargets !== undefined ? { statedTargets } : {}),
      })
      proposals.push({
        binding: dispatched.result.metadata?.binding,
        proposal: 'staleBinding' in dispatched ? dispatched.staleBinding.proposal : undefined,
      })
    }

    const absent = {
      binding: { outcome: 'binding-changed', ref: 'e2', inputSent: false, heal: 'absent' },
      proposal: { kind: 'none', why: 'absent' },
    }
    expect(proposals).toStrictEqual([
      {
        binding: {
          outcome: 'binding-changed',
          ref: 'e2',
          inputSent: false,
          proposal: { ref: 'e12' },
        },
        proposal: { kind: 'proposed', refs: { ref: 'e12' }, rowsCompared: true },
      },
      absent,
      absent,
    ])
  })

  it('a reported ref miss proposes by the stated words handed in its context', async () => {
    const proposals = []
    for (const statedTargets of [stop('Build web'), undefined]) {
      const session = createCtrlSession(
        makeFakeAdapter({ observeResults: [rowsScreen('0:02', 11)] }).adapter,
      )
      const reported = await session.reportRefMiss(clickStop, { error: 'Unknown ref "e2"' }, {
        decidedBy: 'agent-qa-loop',
        screen: rowsScreen('0:01'),
        ...(statedTargets !== undefined ? { statedTargets } : {}),
      })
      proposals.push(reported.staleBinding.proposal)
    }

    expect(proposals).toStrictEqual([
      { kind: 'proposed', refs: { ref: 'e12' }, rowsCompared: true },
      { kind: 'none', why: 'absent' },
    ])
  })
})

function refusedBy(outcome: string): {
  success: false
  error: string
  metadata: { binding: { outcome: string; ref: string; inputSent: false } }
} {
  return {
    success: false,
    error: `The element under e12: ${outcome}`,
    metadata: { binding: { outcome, ref: 'e12', inputSent: false } },
  }
}

const asked = { settle: { maxPolls: 3, intervalMs: 0 }, screenshot: true }

describe('every binding block an adapter writes comes back with a fresh observation', () => {
  it.each([
    { outcome: 'stale-observation', refusal: { reason: 'stale-ref', cause: 'stale-observation' } },
    { outcome: 'frame-detached', refusal: { reason: 'stale-ref', cause: 'frame-detached' } },
    { outcome: 'binding-lost', refusal: { reason: 'stale-ref', cause: 'binding-lost' } },
    { outcome: 'binding-changed', refusal: { reason: 'stale-ref', cause: 'binding-changed' } },
    { outcome: 'ref-unresolved', refusal: { reason: 'ref-unresolved' } },
  ] as const)(
    'refuses a $outcome block with the observation and the proposal, sending once',
    async ({ outcome, refusal }) => {
      const fake = makeFakeAdapter({
        executeResult: refusedBy(outcome),
        observeResults: [replaced],
      })
      const session = createCtrlSession(fake.adapter)

      const dispatched = await session.dispatch(click, {
        decidedBy: 'agent-qa-loop',
        screen: planned,
      })

      expect(dispatched).toStrictEqual({
        status: 'refused',
        ...refusal,
        ...loop,
        result: {
          success: false,
          error: `The element under e12: ${outcome}`,
          metadata: {
            binding: { outcome, ref: 'e12', inputSent: false, proposal: { ref: 'e31' } },
          },
        },
        error: `The element under e12: ${outcome}`,
        staleBinding: {
          observation: {
            id: 'o1',
            state: replaced,
            hash: screenIdentityHash(replaced),
            settled: false,
            ...firstEnvelope(replaced),
          },
          proposal: { kind: 'proposed', refs: { ref: 'e31' }, rowsCompared: false },
        },
      })
      expect(fake.calls).toStrictEqual(['execute', 'observe'])
    },
  )

  it("masks a declared secret's value in the ref the stored block names", async () => {
    const secretStore = new SecretStore({ PASSWORD: 'tulip-orbit-7731' })
    const fake = makeFakeAdapter({
      executeResult: {
        success: false,
        error: 'The page loaded a new document',
        metadata: {
          binding: { outcome: 'stale-observation', ref: 'row-tulip-orbit-7731', inputSent: false },
        },
      },
      observeResults: [replaced],
    })
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(click, {
      decidedBy: 'agent-qa-loop',
      secretRedactor: new SecretRedactor(secretStore),
    })

    expect(dispatched.result.metadata).toStrictEqual({
      binding: { outcome: 'stale-observation', ref: 'row-[secret:PASSWORD]', inputSent: false },
    })
  })

  it("stores the adapter's observed and current row text, each masked and cut to 200 characters", async () => {
    const secretStore = new SecretStore({ PASSWORD: 'tulip-orbit-7731' })
    const observed = `Card tulip-orbit-7731 ${'old '.repeat(80)}`
    const current = `Card tulip-orbit-7731 ${'new '.repeat(80)}`
    const fake = makeFakeAdapter({
      executeResult: {
        success: false,
        error: 'The element under e12: binding-changed',
        metadata: {
          binding: {
            outcome: 'binding-changed',
            ref: 'e12',
            inputSent: false,
            rowText: { observed, current },
          },
        },
      },
      observeResults: [replaced],
    })
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(click, {
      decidedBy: 'agent-qa-loop',
      secretRedactor: new SecretRedactor(secretStore),
    })

    expect(dispatched.result.metadata).toStrictEqual({
      binding: {
        outcome: 'binding-changed',
        ref: 'e12',
        inputSent: false,
        rowText: {
          observed: `Card [secret:PASSWORD] ${'old '.repeat(80)}`.slice(0, 200),
          current: `Card [secret:PASSWORD] ${'new '.repeat(80)}`.slice(0, 200),
        },
      },
    })
    expect(fake.calls).toStrictEqual(['execute', 'observe'])
  })

  it('returns a lost binding with the observation and the proposal, sending once', async () => {
    const image = Buffer.from('png')
    const fake = makeFakeAdapter({
      executeResult: refusedBy('binding-lost'),
      observeResults: [replaced],
      screenshot: async () => image,
    })
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(click, {
      decidedBy: 'agent-qa-loop',
      screen: planned,
      staleBindingObserve: asked,
    })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'stale-ref',
      cause: 'binding-lost',
      ...loop,
      result: {
        success: false,
        error: 'The element under e12: binding-lost',
        metadata: {
          binding: {
            outcome: 'binding-lost',
            ref: 'e12',
            inputSent: false,
            proposal: { ref: 'e31' },
          },
        },
      },
      error: 'The element under e12: binding-lost',
      staleBinding: {
        observation: {
          id: 'o1',
          state: replaced,
          hash: screenIdentityHash(replaced),
          settled: true,
          ...firstEnvelope(replaced),
          screenshot: image,
          imageCapturedAt: expect.any(Number),
        },
        proposal: { kind: 'proposed', refs: { ref: 'e31' }, rowsCompared: false },
      },
    })
    expect(fake.calls).toStrictEqual(['execute', 'observe', 'observe', 'screenshot'])
  })

  it('returns a changed binding with the observation and why there is no proposal', async () => {
    const fake = makeFakeAdapter({
      executeResult: refusedBy('binding-changed'),
      observeResults: [gone],
    })
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(click, {
      decidedBy: 'agent-qa-loop',
      screen: planned,
      staleBindingObserve: {},
    })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'stale-ref',
      cause: 'binding-changed',
      ...loop,
      result: {
        success: false,
        error: 'The element under e12: binding-changed',
        metadata: {
          binding: { outcome: 'binding-changed', ref: 'e12', inputSent: false, heal: 'absent' },
        },
      },
      error: 'The element under e12: binding-changed',
      staleBinding: {
        observation: {
          id: 'o1',
          state: gone,
          hash: screenIdentityHash(gone),
          settled: false,
          ...firstEnvelope(gone),
        },
        proposal: { kind: 'none', why: 'absent' },
      },
    })
    expect(fake.calls).toStrictEqual(['execute', 'observe'])
  })

  it('returns a changed binding observed once with no options and no screen', async () => {
    const fake = makeFakeAdapter({
      executeResult: refusedBy('binding-changed'),
      observeResults: [replaced],
      screenshot: async () => Buffer.from('png'),
    })
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(click, { decidedBy: 'caller' })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'stale-ref',
      cause: 'binding-changed',
      decidedBy: 'caller',
      verification: 'none',
      result: refusedBy('binding-changed'),
      error: 'The element under e12: binding-changed',
      staleBinding: {
        observation: {
          id: 'o1',
          state: replaced,
          hash: screenIdentityHash(replaced),
          settled: false,
          ...firstEnvelope(replaced),
        },
        proposal: { kind: 'unknown' },
      },
    })
    expect(fake.calls).toStrictEqual(['execute', 'observe'])
  })

  it('proposes the one matching element with no observe options', async () => {
    const fake = makeFakeAdapter({
      executeResult: refusedBy('binding-changed'),
      observeResults: [replaced],
    })
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(click, { decidedBy: 'caller', screen: planned })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'stale-ref',
      cause: 'binding-changed',
      decidedBy: 'caller',
      verification: 'none',
      result: {
        success: false,
        error: 'The element under e12: binding-changed',
        metadata: {
          binding: {
            outcome: 'binding-changed',
            ref: 'e12',
            inputSent: false,
            proposal: { ref: 'e31' },
          },
        },
      },
      error: 'The element under e12: binding-changed',
      staleBinding: {
        observation: {
          id: 'o1',
          state: replaced,
          hash: screenIdentityHash(replaced),
          settled: false,
          ...firstEnvelope(replaced),
        },
        proposal: { kind: 'proposed', refs: { ref: 'e31' }, rowsCompared: false },
      },
    })
    expect(fake.calls).toStrictEqual(['execute', 'observe'])
  })

  it('debits the meter once, as for any dispatch', async () => {
    const fake = makeFakeAdapter({
      executeResult: refusedBy('binding-lost'),
      observeResults: [replaced],
    })
    const meter = countingMeter()
    const session = createCtrlSession(fake.adapter)

    await session.dispatch(click, {
      decidedBy: 'agent-qa-loop',
      screen: planned,
      meter,
      staleBindingObserve: asked,
    })

    expect(meter.calls).toBe(1)
    expect(fake.calls).toStrictEqual(['execute', 'observe', 'observe'])
  })

  it('rejects when the fresh observe rejects, having sent once', async () => {
    const fake = makeFakeAdapter({ executeResult: refusedBy('binding-changed') })
    fake.adapter.observe = async () => {
      throw new Error('observe failed')
    }
    const session = createCtrlSession(fake.adapter)

    await expect(
      session.dispatch(click, {
        decidedBy: 'agent-qa-loop',
        screen: planned,
        staleBindingObserve: asked,
      }),
    ).rejects.toThrow('observe failed')
    expect(fake.calls).toStrictEqual(['execute'])
  })
})
