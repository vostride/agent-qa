import { afterEach, describe, expect, it, vi } from 'vitest'

import { screenIdentityHash } from '@vostride/agent-qa-schema'
import type { Action, RecordingAnnotationWitness } from '@vostride/agent-qa-schema'

import { createTimeoutAbortReason } from '../../abort.js'
import type { ActionResult } from '../../action-result.js'
import type { AssertValueResult } from '../../compound/assert-value.js'
import type { StatedTargets } from '../../grounding/stated-target.js'
import { SecretRedactor, SecretStore } from '../../secrets.js'
import { makeScreenState } from '../../testing/screen-fixtures.js'
import { createCtrlSession } from '../session.js'
import type { CtrlActionMeter, CtrlDecider, CtrlDispatchContext } from '../status.js'
import { makeFakeAdapter } from './fake-adapter.js'
import { rowsScreen } from './row-screens.js'

const PASSWORD = 'tulip-orbit-7731'
const EMAIL = 'qa@example.com'

const click = { type: 'click', ref: 'e1' } as Action

function fill(text: string): Action {
  return { type: 'fill', ref: 'e2', text, clearMode: 'replace', submit: false } as Action
}

function declared(): Pick<CtrlDispatchContext, 'secretStore' | 'secretRedactor'> {
  const secretStore = new SecretStore({ PASSWORD })
  return { secretStore, secretRedactor: new SecretRedactor(secretStore) }
}

const loop = { decidedBy: 'agent-qa-loop', verification: 'none' } as const

const refusalFor = (name: string) =>
  `This action contains the masked placeholder [secret:${name}]; it would type the placeholder ` +
  `text. Use {{secret:${name}}} to type the secret.`

const witness: RecordingAnnotationWitness = {
  startMs: 10,
  endMs: 20,
  scene: 'recorded-page',
  transform: 'identity',
  width: 1280,
  height: 720,
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('a refusal sends nothing', () => {
  it('refuses a literal secret marker before the adapter', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(fill('[secret:PASSWORD]'), {
      decidedBy: 'agent-qa-loop',
      ...declared(),
    })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'literal-secret-marker',
      ...loop,
      result: { success: false, error: refusalFor('PASSWORD') },
      error: refusalFor('PASSWORD'),
    })
    expect(fake.executed).toStrictEqual([])
  })

  it('refuses a secret template no secret is declared for', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(fill('{{secret:NEVER}}'), {
      decidedBy: 'agent-qa-loop',
      ...declared(),
    })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'unresolved-secret',
      ...loop,
      result: { success: false, error: 'Secret not found: NEVER' },
      error: 'Secret not found: NEVER',
    })
    expect(fake.executed).toStrictEqual([])
  })

  it('refuses an upload whose path the resolver cannot resolve', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const upload = { type: 'fileUpload', ref: 'e1', files: ['../outside.txt'] } as Action

    const dispatched = await session.dispatch(upload, {
      decidedBy: 'agent-qa-loop',
      resolveUploadPath: () => {
        throw new Error('path escapes the workspace')
      },
    })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'upload-path-unresolved',
      ...loop,
      result: { success: false, error: 'path escapes the workspace' },
      error: 'path escapes the workspace',
    })
    expect(fake.executed).toStrictEqual([])
  })
})

describe("the adapter's own blocks decide a refusal", () => {
  it('refuses a changed binding with one observe and no screenshot by default', async () => {
    const adapterResult = {
      success: false,
      error: 'The element under e1 changed',
      metadata: { binding: { outcome: 'binding-changed', ref: 'e1', inputSent: false } },
    }
    const fresh = makeScreenState()
    const fake = makeFakeAdapter({
      executeResult: adapterResult,
      observeResults: [fresh],
      screenshot: async () => Buffer.from('png'),
    })
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(click, { decidedBy: 'agent-qa-loop' })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'stale-ref',
      cause: 'binding-changed',
      ...loop,
      result: adapterResult,
      error: 'The element under e1 changed',
      staleBinding: {
        observation: {
          id: 'o1',
          state: fresh,
          hash: screenIdentityHash(fresh),
          settled: false,
          capturedAt: fresh.timestamp,
          refMode: 'stable',
          viewport: { width: 390, height: 844 },
          loaded: 'not-reported',
          unchanged: false,
        },
        proposal: { kind: 'unknown' },
      },
    })
    expect(fake.calls).toStrictEqual(['execute', 'observe'])
  })

  it('refuses a fill the adapter refused before typing', async () => {
    const adapterResult = {
      success: false,
      error: 'The field is not editable',
      metadata: {
        fillRefusal: { verb: 'fill', cause: 'not-editable', evidence: 'no-editable-signal' },
      },
    }
    const session = createCtrlSession(makeFakeAdapter({ executeResult: adapterResult }).adapter)

    const dispatched = await session.dispatch(fill('hello'), { decidedBy: 'agent-qa-loop' })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'fill-refused',
      ...loop,
      result: adapterResult,
      error: 'The field is not editable',
      operationEvidence: {
        input: [{ verb: 'fill', inputSent: false, unavailableReason: 'not-editable' }],
      },
    })
  })

  it('refuses a shell action the driver has no shell for', async () => {
    const adapterResult = {
      success: false,
      error: 'adb shell is disabled',
      metadata: {
        shellAction: { verb: 'keyevent', outcome: 'unavailable', reason: 'adb-shell-disabled' },
      },
    }
    const session = createCtrlSession(makeFakeAdapter({ executeResult: adapterResult }).adapter)

    const dispatched = await session.dispatch(click, { decidedBy: 'agent-qa-loop' })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'shell-unavailable',
      ...loop,
      result: adapterResult,
      error: 'adb shell is disabled',
      operationEvidence: {
        input: [{ verb: 'keyevent', inputSent: false, unavailableReason: 'adb-shell-disabled' }],
      },
    })
  })

  it('refuses a blocked target with its cause, one execute, no observe and one debit', async () => {
    const adapterResult = {
      success: false,
      error: 'target-disabled: ref e1 — the element is disabled; nothing was sent',
      metadata: { blockedTarget: { reason: 'disabled', ref: 'e1', inputSent: false } },
    }
    const fake = makeFakeAdapter({
      executeResult: adapterResult,
      screenshot: async () => Buffer.from('png'),
    })
    const session = createCtrlSession(fake.adapter)
    let debits = 0
    const meter: CtrlActionMeter = {
      tryDebitAction() {
        debits++
        return true
      },
    }

    const dispatched = await session.dispatch(click, { decidedBy: 'agent-qa-loop', meter })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'target-blocked',
      cause: 'disabled',
      ...loop,
      result: adapterResult,
      error: 'target-disabled: ref e1 — the element is disabled; nothing was sent',
    })
    expect(fake.calls).toStrictEqual(['execute'])
    expect(debits).toBe(1)
  })

  it("masks a declared secret in a blocked target's blocker name", async () => {
    const adapterResult = {
      success: false,
      error:
        'target-covered: ref e1 — another element covers the point the action would press; '
        + 'nothing was sent',
      metadata: {
        blockedTarget: {
          reason: 'covered',
          ref: 'e1',
          inputSent: false,
          blocker: { role: 'dialog', name: `Signed in with ${PASSWORD}` },
        },
      },
    }
    const fake = makeFakeAdapter({ executeResult: adapterResult })
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(click, {
      decidedBy: 'agent-qa-loop',
      ...declared(),
    })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'target-blocked',
      cause: 'covered',
      ...loop,
      result: {
        ...adapterResult,
        metadata: {
          blockedTarget: {
            reason: 'covered',
            ref: 'e1',
            inputSent: false,
            blocker: { role: 'dialog', name: 'Signed in with [secret:PASSWORD]' },
          },
        },
      },
      error: adapterResult.error,
    })
    expect(fake.calls).toStrictEqual(['execute'])
  })

  it("masks a blocker's name before it cuts it, so a declared secret that straddles the cut leaves none of itself", async () => {
    const filler = 'a'.repeat(190)
    const adapterResult = {
      success: false,
      error:
        'target-covered: ref e1 — another element covers the point the action would press; '
        + 'nothing was sent',
      metadata: {
        blockedTarget: {
          reason: 'covered',
          ref: 'e1',
          inputSent: false,
          blocker: { role: 'dialog', name: `${filler}${PASSWORD} is your password` },
        },
      },
    }
    const fake = makeFakeAdapter({ executeResult: adapterResult })
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(click, {
      decidedBy: 'agent-qa-loop',
      ...declared(),
    })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'target-blocked',
      cause: 'covered',
      ...loop,
      result: {
        ...adapterResult,
        metadata: {
          blockedTarget: {
            reason: 'covered',
            ref: 'e1',
            inputSent: false,
            blocker: { role: 'dialog', name: `${filler}[secret:PA` },
          },
        },
      },
      error: adapterResult.error,
    })
    expect(fake.calls).toStrictEqual(['execute'])
  })

  it("cuts a blocker's role longer than 40 characters to 40 and keeps its name", async () => {
    const role = `x-${'r'.repeat(58)}`
    const adapterResult = {
      success: false,
      error:
        'target-covered: ref e1 — another element covers the point the action would press; '
        + 'nothing was sent',
      metadata: {
        blockedTarget: {
          reason: 'covered',
          ref: 'e1',
          inputSent: false,
          blocker: { role, name: 'Cookie preferences', ownLabel: true },
        },
      },
    }
    const fake = makeFakeAdapter({ executeResult: adapterResult })
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(click, { decidedBy: 'agent-qa-loop' })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'target-blocked',
      cause: 'covered',
      ...loop,
      result: {
        ...adapterResult,
        metadata: {
          blockedTarget: {
            reason: 'covered',
            ref: 'e1',
            inputSent: false,
            blocker: { role: role.slice(0, 40), name: 'Cookie preferences', ownLabel: true },
          },
        },
      },
      error: adapterResult.error,
    })
  })

  describe('a cut-short block', () => {
    const CANCELLED =
      'cancelled-before-input: the click was cut short before any input reached the page'
    const UNKNOWN =
      'outcome-unknown: the click was cut short after input may have reached the page; '
      + 'whether it took effect is not known'

    async function sendCutShort(adapterResult: ActionResult, action: Action = click) {
      const fake = makeFakeAdapter({
        executeResult: adapterResult,
        screenshot: async () => Buffer.from('png'),
      })
      const session = createCtrlSession(fake.adapter)
      let debits = 0
      const meter: CtrlActionMeter = {
        tryDebitAction() {
          debits++
          return true
        },
      }
      const dispatched = await session.dispatch(action, {
        decidedBy: 'agent-qa-loop',
        meter,
        ...declared(),
      })
      return { dispatched, calls: fake.calls, debits }
    }

    const cutShort = (by: string, input: string, error: string): ActionResult => ({
      success: false,
      error,
      metadata: { cutShort: { by, input } },
    })

    it('refuses an action an abort cut short before any input, as cancelled before input', async () => {
      const adapterResult = cutShort('abort', 'none', CANCELLED)

      expect(await sendCutShort(adapterResult)).toStrictEqual({
        dispatched: {
          status: 'refused',
          reason: 'cancelled-before-input',
          ...loop,
          result: adapterResult,
          error: CANCELLED,
        },
        calls: ['execute'],
        debits: 1,
      })
    })

    it('refuses an action a spent step budget cut short before any input, as cancelled before input', async () => {
      const adapterResult = cutShort('step-budget', 'none', CANCELLED)

      expect(await sendCutShort(adapterResult)).toStrictEqual({
        dispatched: {
          status: 'refused',
          reason: 'cancelled-before-input',
          ...loop,
          result: adapterResult,
          error: CANCELLED,
        },
        calls: ['execute'],
        debits: 1,
      })
    })

    it("fails an action its own bound cut short before any input, with the adapter's error unchanged", async () => {
      const timedOut = 'locator.click: Timeout 30000ms exceeded.'
      const adapterResult = cutShort('timeout', 'none', timedOut)

      expect(await sendCutShort(adapterResult)).toStrictEqual({
        dispatched: { status: 'failed', ...loop, result: adapterResult, error: timedOut },
        calls: ['execute'],
        debits: 1,
      })
    })

    it('is outcome-unknown for input sent or unknown, by an abort, a timeout and a spent budget alike', async () => {
      const blocks = ['abort', 'timeout', 'step-budget'].flatMap((by) =>
        ['sent', 'unknown'].map((input) => ({ by, input })),
      )
      const sent = []
      for (const { by, input } of blocks) {
        sent.push({ by, input, ...(await sendCutShort(cutShort(by, input, UNKNOWN))) })
      }

      expect(sent).toStrictEqual(blocks.map(({ by, input }) => ({
        by,
        input,
        dispatched: {
          status: 'outcome-unknown',
          ...loop,
          result: cutShort(by, input, UNKNOWN),
          error: UNKNOWN,
        },
        calls: ['execute'],
        debits: 1,
      })))
    })

    it("fails a navigation that ran out with no block, with the adapter's own message", async () => {
      const navigate = { type: 'navigate', url: 'https://example.com/slow' } as Action
      const timedOut = 'page.goto: Timeout 30000ms exceeded.'
      const adapterResult = { success: false, error: timedOut }

      expect(await sendCutShort(adapterResult, navigate)).toStrictEqual({
        dispatched: { status: 'failed', ...loop, result: adapterResult, error: timedOut },
        calls: ['execute'],
        debits: 1,
      })
    })

    it("masks a declared secret in a cut-short action's error", async () => {
      const echoed = `outcome-unknown: the fill of ${PASSWORD} was cut short`
      const masked = 'outcome-unknown: the fill of [secret:PASSWORD] was cut short'

      expect(await sendCutShort(cutShort('abort', 'unknown', echoed), fill('{{secret:PASSWORD}}')))
        .toStrictEqual({
          dispatched: {
            status: 'outcome-unknown',
            ...loop,
            result: cutShort('abort', 'unknown', masked),
            error: masked,
          },
          calls: ['execute'],
          debits: 1,
        })
    })
  })
})

describe('an attempted send that went wrong is failed', () => {
  it('fails a plain adapter failure', async () => {
    const adapterResult = { success: false, error: 'Element not found' }
    const session = createCtrlSession(makeFakeAdapter({ executeResult: adapterResult }).adapter)

    const dispatched = await session.dispatch(click, { decidedBy: 'agent-qa-loop' })

    expect(dispatched).toStrictEqual({
      status: 'failed',
      ...loop,
      result: adapterResult,
      error: 'Element not found',
    })
  })

  it('fails an adapter failure with no message under a generic one', async () => {
    const fake = makeFakeAdapter({ executeResult: { success: false } })
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(click, { decidedBy: 'agent-qa-loop' })

    expect(dispatched).toStrictEqual({
      status: 'failed',
      ...loop,
      result: { success: false },
      error: 'Action failed',
    })
  })

  it('fails a shell action the driver tried and could not complete', async () => {
    const adapterResult = {
      success: false,
      error: 'keyevent exited 1',
      metadata: { shellAction: { verb: 'keyevent', outcome: 'failed' } },
    }
    const session = createCtrlSession(makeFakeAdapter({ executeResult: adapterResult }).adapter)

    const dispatched = await session.dispatch(click, { decidedBy: 'agent-qa-loop' })

    expect(dispatched).toStrictEqual({
      status: 'failed',
      ...loop,
      result: adapterResult,
      error: 'keyevent exited 1',
      operationEvidence: { input: [{ verb: 'keyevent', inputSent: true }] },
    })
  })

  it('fails a send the adapter throws on', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    fake.adapter.execute = async () => {
      throw new Error('driver crashed')
    }

    const dispatched = await session.dispatch(click, { decidedBy: 'agent-qa-loop' })

    expect(dispatched).toStrictEqual({
      status: 'failed',
      ...loop,
      result: { success: false, error: 'driver crashed' },
      error: 'driver crashed',
    })
  })

})

describe('a send that is cut short', () => {
  const STILL_IN_FLIGHT =
    'outcome-unknown: the click was still in flight when the run was cut short; '
    + 'whether it took effect is not known'
  const NOT_SENT = 'cancelled-before-input: the click was not sent, because the run was cut short first'

  // The step's own timeout reason: an object whose text must reach no result.
  const stepTimeout = () => createTimeoutAbortReason('step', 5_000)

  function inFlight(fake: ReturnType<typeof makeFakeAdapter>, answer: () => Promise<ActionResult>) {
    let started!: () => void
    const sending = new Promise<void>((resolve) => {
      started = resolve
    })
    fake.adapter.execute = () => {
      fake.calls.push('execute')
      started()
      return answer()
    }
    return sending
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('is outcome-unknown once 2 000 ms have passed after the abort when the adapter never settles', async () => {
    vi.useFakeTimers()
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const sending = inFlight(fake, () => new Promise(() => {}))
    const controller = new AbortController()
    let answer: unknown

    const sent = session.dispatch(click, { decidedBy: 'agent-qa-loop', signal: controller.signal })
    void sent.then((dispatched) => {
      answer = dispatched
    })
    await sending
    controller.abort(stepTimeout())
    await vi.advanceTimersByTimeAsync(1_999)
    expect(answer).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)

    expect(await sent).toStrictEqual({
      status: 'outcome-unknown',
      ...loop,
      result: { success: false, error: STILL_IN_FLIGHT },
      error: STILL_IN_FLIGHT,
    })
    expect(fake.calls).toStrictEqual(['execute'])
  })

  it("comes back with the adapter's own result when it settles within the bound after the abort", async () => {
    vi.useFakeTimers()
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const sending = inFlight(fake, () => new Promise((resolve) => {
      setTimeout(() => resolve({ success: false, error: 'Element is not attached' }), 1_999)
    }))
    const controller = new AbortController()

    const sent = session.dispatch(click, { decidedBy: 'agent-qa-loop', signal: controller.signal })
    await sending
    controller.abort(stepTimeout())
    await vi.advanceTimersByTimeAsync(1_999)

    expect(await sent).toStrictEqual({
      status: 'failed',
      ...loop,
      result: { success: false, error: 'Element is not attached' },
      error: 'Element is not attached',
    })
  })

  it('is outcome-unknown when the adapter rejects after the abort, and nothing is thrown', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const controller = new AbortController()
    const sending = inFlight(fake, () => new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => {
        reject(new Error('locator.click: [object Object]'))
      })
    }))

    const sent = session.dispatch(click, { decidedBy: 'agent-qa-loop', signal: controller.signal })
    await sending
    controller.abort(stepTimeout())

    expect(await sent).toStrictEqual({
      status: 'outcome-unknown',
      ...loop,
      result: { success: false, error: STILL_IN_FLIGHT },
      error: STILL_IN_FLIGHT,
    })
  })

  it("fails a send the adapter rejects with no abort, with the adapter's message", async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const controller = new AbortController()
    fake.adapter.execute = async () => {
      throw new Error('driver crashed')
    }

    const dispatched = await session.dispatch(click, {
      decidedBy: 'agent-qa-loop',
      signal: controller.signal,
    })

    expect(dispatched).toStrictEqual({
      status: 'failed',
      ...loop,
      result: { success: false, error: 'driver crashed' },
      error: 'driver crashed',
    })
  })

  it('refuses a send whose signal is already aborted, with no adapter call and no annotation', async () => {
    const fake = makeFakeAdapter()
    const events: string[] = []
    fake.adapter.recording = {
      async start() {
        return {}
      },
      async stop() {
        return undefined
      },
      beginAnnotation: () => {
        events.push('begin')
        return () => witness
      },
    }
    const session = createCtrlSession(fake.adapter)
    const controller = new AbortController()
    controller.abort(stepTimeout())

    const dispatched = await session.dispatch(click, {
      decidedBy: 'agent-qa-loop',
      signal: controller.signal,
    })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'cancelled-before-input',
      ...loop,
      result: { success: false, error: NOT_SENT },
      error: NOT_SENT,
    })
    expect(fake.calls).toStrictEqual([])
    expect(events).toStrictEqual([])
  })

  it('waits for the adapter with no bound when it is given no signal', async () => {
    vi.useFakeTimers()
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const sending = inFlight(fake, () => new Promise((resolve) => {
      setTimeout(() => resolve({ success: true }), 60_000)
    }))
    let answer: unknown

    const sent = session.dispatch(click, { decidedBy: 'agent-qa-loop' })
    void sent.then((dispatched) => {
      answer = dispatched
    })
    await sending
    await vi.advanceTimersByTimeAsync(59_999)
    expect(answer).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)

    expect(await sent).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
  })

  it('drops a result that arrives after the bound, and a late rejection raises nothing', async () => {
    vi.useFakeTimers()
    const answers = []
    for (const late of ['resolves', 'rejects'] as const) {
      const fake = makeFakeAdapter()
      const session = createCtrlSession(fake.adapter)
      let settle!: { resolve: (result: ActionResult) => void; reject: (error: Error) => void }
      const sending = inFlight(fake, () => new Promise((resolve, reject) => {
        settle = { resolve, reject }
      }))
      const controller = new AbortController()

      const sent = session.dispatch(click, { decidedBy: 'agent-qa-loop', signal: controller.signal })
      await sending
      controller.abort(stepTimeout())
      await vi.advanceTimersByTimeAsync(2_000)
      const dispatched = await sent
      if (late === 'resolves') settle.resolve({ success: true })
      else settle.reject(new Error('landed late'))
      await vi.advanceTimersByTimeAsync(0)
      answers.push(dispatched)
    }

    const unknown = {
      status: 'outcome-unknown',
      ...loop,
      result: { success: false, error: STILL_IN_FLIGHT },
      error: STILL_IN_FLIGHT,
    }
    expect(answers).toStrictEqual([unknown, unknown])
  })
})

describe('a declared secret reaches the adapter and comes back masked', () => {
  it('resolves a declared template before the adapter sees the action', async () => {
    const fake = makeFakeAdapter({
      executeResult: { success: true, metadata: { typed: PASSWORD } },
    })
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(fill('{{secret:PASSWORD}}'), {
      decidedBy: 'agent-qa-loop',
      ...declared(),
    })

    expect(fake.executed.map((call) => call.action)).toStrictEqual([fill(PASSWORD)])
    expect(dispatched).toStrictEqual({
      status: 'dispatched',
      ...loop,
      result: { success: true, metadata: { typed: '[secret:PASSWORD]' } },
    })
  })

  it("masks a secret's value the adapter echoes in its error", async () => {
    const session = createCtrlSession(makeFakeAdapter({
      executeResult: { success: false, error: `Could not type ${PASSWORD} into e2` },
    }).adapter)

    const dispatched = await session.dispatch(fill('{{secret:PASSWORD}}'), {
      decidedBy: 'agent-qa-loop',
      ...declared(),
    })

    expect(dispatched).toStrictEqual({
      status: 'failed',
      ...loop,
      result: { success: false, error: 'Could not type [secret:PASSWORD] into e2' },
      error: 'Could not type [secret:PASSWORD] into e2',
    })
  })

  it("masks a secret's value in what the adapter throws", async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    fake.adapter.execute = async () => {
      throw new Error(`driver lost the text ${PASSWORD}`)
    }

    const dispatched = await session.dispatch(fill('{{secret:PASSWORD}}'), {
      decidedBy: 'agent-qa-loop',
      ...declared(),
    })

    expect(dispatched).toStrictEqual({
      status: 'failed',
      ...loop,
      result: { success: false, error: 'driver lost the text [secret:PASSWORD]' },
      error: 'driver lost the text [secret:PASSWORD]',
    })
  })
})

describe('a setVariable goes to the variable sink', () => {
  const setVariable = { type: 'setVariable', name: 'ORDER', value: '1042' } as Action

  it('hands the variable to the sink and sends nothing', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const stored: Array<[string, string]> = []

    const dispatched = await session.dispatch(setVariable, {
      decidedBy: 'agent-qa-loop',
      onSetVariable: (name, value) => stored.push([name, value]),
    })

    expect(dispatched).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
    expect(stored).toStrictEqual([['ORDER', '1042']])
    expect(fake.executed).toStrictEqual([])
  })

  it('fails when the sink throws, with its message masked', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(setVariable, {
      decidedBy: 'agent-qa-loop',
      ...declared(),
      onSetVariable: () => {
        throw new Error(`variable store rejected ${PASSWORD}`)
      },
    })

    expect(dispatched).toStrictEqual({
      status: 'failed',
      ...loop,
      result: { success: false, error: 'variable store rejected [secret:PASSWORD]' },
      error: 'variable store rejected [secret:PASSWORD]',
    })
    expect(fake.executed).toStrictEqual([])
  })
})

describe('an upload is sent with the paths the resolver returns', () => {
  it("sends the resolver's paths to the adapter", async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const upload = { type: 'fileUpload', ref: 'e1', files: ['a.txt', 'b.png'] } as Action

    const dispatched = await session.dispatch(upload, {
      decidedBy: 'agent-qa-loop',
      resolveUploadPath: (rawPath) => `/workspace/fixtures/${rawPath}`,
    })

    expect(dispatched).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
    expect(fake.executed.map((call) => call.action)).toStrictEqual([
      {
        type: 'fileUpload',
        ref: 'e1',
        files: ['/workspace/fixtures/a.txt', '/workspace/fixtures/b.png'],
      },
    ])
  })
})

describe('the execute options carry the budget and the abort', () => {
  it('passes the time left before the deadline and the abort signal', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1_000)
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const signal = new AbortController().signal

    await session.dispatch(click, { decidedBy: 'agent-qa-loop', deadline: 3_500, signal })

    expect(fake.executed.map((call) => call.options)).toStrictEqual([
      { remainingStepMs: 2_500, abortSignal: signal },
    ])
  })

  it('passes no time left once the deadline has gone by', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(5_000)
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    await session.dispatch(click, { decidedBy: 'agent-qa-loop', deadline: 3_500 })

    expect(fake.executed.map((call) => call.options)).toStrictEqual([{ remainingStepMs: 0 }])
  })

  it('passes no budget when the deadline is zero', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    await session.dispatch(click, { decidedBy: 'agent-qa-loop', deadline: 0 })

    expect(fake.executed.map((call) => call.options)).toStrictEqual([{}])
  })

  const stop = (row?: string): StatedTargets => ({
    ref: { role: 'button', name: 'Stop', ...(row !== undefined ? { row } : {}) },
  })
  const clickStop = { type: 'click', ref: 'e2' } as Action

  it('hands the adapter the stated row words under the lane they name one row of the planned screen for', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const screen = rowsScreen('0:01')

    await session.dispatch(clickStop, {
      decidedBy: 'agent-qa-loop',
      screen,
      statedTargets: stop('Build web'),
    })
    const stated = { type: 'click', ref: 'e2', target: { name: 'Stop', row: 'Build web' } }
    await session.dispatch(stated as Action, { decidedBy: 'agent-qa-loop', screen })

    expect(fake.executed.map((call) => call.options)).toStrictEqual([
      { statedRowWords: { ref: 'Build web' } },
      { statedRowWords: { ref: 'Build web' } },
    ])
  })

  it('hands no row words for words that fit two rows or three identical rows', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)

    await session.dispatch(clickStop, {
      decidedBy: 'agent-qa-loop',
      screen: rowsScreen('0:01'),
      statedTargets: stop('Build'),
    })
    await session.dispatch(clickStop, {
      decidedBy: 'agent-qa-loop',
      screen: rowsScreen('', 1, ['Draft', 'Draft', 'Draft']),
      statedTargets: stop('Draft'),
    })

    expect(fake.executed.map((call) => call.options)).toStrictEqual([{}, {}])
  })

  it('hands the options it handed before with no stated targets, no stated row or no screen', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1_000)
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const signal = new AbortController().signal
    const budget = { decidedBy: 'agent-qa-loop', deadline: 3_500, signal } as const

    await session.dispatch(clickStop, { ...budget, statedTargets: stop('Build web') })
    await session.dispatch(clickStop, { ...budget, screen: rowsScreen('0:01') })
    await session.dispatch(clickStop, {
      ...budget,
      screen: rowsScreen('0:01'),
      statedTargets: stop(),
    })

    expect(fake.executed.map((call) => call.options)).toStrictEqual([
      { remainingStepMs: 2_500, abortSignal: signal },
      { remainingStepMs: 2_500, abortSignal: signal },
      { remainingStepMs: 2_500, abortSignal: signal },
    ])
  })

  it('a drag hands the words of each lane that has them and no entry for a lane that has none', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const drag = { type: 'drag', fromRef: 'e2', toRef: 'e6' } as Action
    const screen = rowsScreen('0:01')

    await session.dispatch(drag, {
      decidedBy: 'agent-qa-loop',
      screen,
      statedTargets: {
        fromRef: { role: 'button', name: 'Stop', row: 'Build web' },
        toRef: { role: 'button', name: 'Stop' },
      },
    })
    await session.dispatch(drag, {
      decidedBy: 'agent-qa-loop',
      screen,
      statedTargets: {
        fromRef: { role: 'button', name: 'Stop', row: 'Build' },
        toRef: { role: 'button', name: 'Stop', row: 'Deploy docs' },
      },
    })

    expect(fake.executed.map((call) => call.options)).toStrictEqual([
      { statedRowWords: { fromRef: 'Build web' } },
      { statedRowWords: { toRef: 'Deploy docs' } },
    ])
  })
})

describe('the row decision at dispatch and the proposal agree', () => {
  it('for one lane and one planned screen, the options carry the words exactly when the proposal is matched by them', async () => {
    const planned = rowsScreen('0:01')
    const ticked = rowsScreen('0:02', 11)
    const changed: ActionResult = {
      success: false,
      error: 'The element under e2 changed',
      metadata: { binding: { outcome: 'binding-changed', ref: 'e2', inputSent: false } },
    }
    const clickStop = { type: 'click', ref: 'e2' } as Action
    const answers = []
    for (const row of ['Build web', 'web', 'Build', 'Stop', '  ']) {
      const context = {
        decidedBy: 'agent-qa-loop',
        screen: planned,
        statedTargets: { ref: { role: 'button', name: 'Stop', row } },
      } as const
      const sent = makeFakeAdapter()
      await createCtrlSession(sent.adapter).dispatch(clickStop, context)
      const refused = await createCtrlSession(
        makeFakeAdapter({ executeResult: changed, observeResults: [ticked] }).adapter,
      ).dispatch(clickStop, context)
      const options = sent.executed[0]?.options ?? {}
      answers.push({
        row,
        sent: sent.executed.length,
        handed: 'statedRowWords' in options,
        proposed: 'staleBinding' in refused && refused.staleBinding.proposal.kind === 'proposed',
      })
    }

    expect(answers).toStrictEqual([
      { row: 'Build web', sent: 1, handed: true, proposed: true },
      { row: 'web', sent: 1, handed: true, proposed: true },
      { row: 'Build', sent: 1, handed: false, proposed: false },
      { row: 'Stop', sent: 1, handed: false, proposed: false },
      { row: '  ', sent: 1, handed: false, proposed: false },
    ])
  })
})

describe('the annotation callbacks bracket the send and never stop it', () => {
  const recordingWith = (
    beginAnnotation: () => (() => RecordingAnnotationWitness | undefined) | undefined,
  ) => ({
    async start() {
      return {}
    },
    async stop() {
      return undefined
    },
    beginAnnotation,
  })

  it('sends when beginning an annotation throws', async () => {
    const fake = makeFakeAdapter()
    fake.adapter.recording = recordingWith(() => {
      throw new Error('recorder is gone')
    })
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(click, { decidedBy: 'agent-qa-loop' })

    expect(dispatched).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
    expect(fake.executed).toHaveLength(1)
  })

  it('sends and withholds the interval when finishing an annotation throws', async () => {
    const fake = makeFakeAdapter()
    fake.adapter.recording = recordingWith(() => () => {
      throw new Error('scene changed')
    })
    const session = createCtrlSession(fake.adapter)

    const dispatched = await session.dispatch(click, { decidedBy: 'agent-qa-loop' })

    expect(dispatched).toStrictEqual({ status: 'dispatched', ...loop, result: { success: true } })
    expect(fake.executed).toHaveLength(1)
  })

  it('brackets the send with a recording added after the session was built', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const events: string[] = []
    fake.adapter.execute = async () => {
      events.push('execute')
      return { success: true }
    }
    fake.adapter.recording = recordingWith(() => {
      events.push('begin')
      return () => {
        events.push('finish')
        return witness
      }
    })

    const dispatched = await session.dispatch(click, { decidedBy: 'agent-qa-loop' })

    expect(events).toStrictEqual(['begin', 'execute', 'finish'])
    expect(dispatched).toStrictEqual({
      status: 'dispatched',
      ...loop,
      result: { success: true, recordingAnnotation: witness },
    })
  })
})

describe('the raw read of an assertValue stays inside', () => {
  function recording() {
    const outcomes: AssertValueResult[] = []
    const recorder = { recordAssertOutcome: (o: AssertValueResult) => outcomes.push(o) }
    return { outcomes, recorder }
  }

  it('dispatches an assertValue that holds, with the outcome masked', async () => {
    const fake = makeFakeAdapter({
      executeResult: { success: true, data: `${PASSWORD} for ${EMAIL}`, metadata: { read: 1 } },
    })
    const session = createCtrlSession(fake.adapter)
    const { outcomes, recorder } = recording()
    const assertValue = {
      type: 'assertValue',
      source: 'storage',
      op: 'contains',
      expected: '{{secret:PASSWORD}}',
    } as Action

    const dispatched = await session.dispatch(assertValue, {
      decidedBy: 'agent-qa-loop',
      ...declared(),
      recorder,
    })

    const outcome = {
      source: 'storage',
      op: 'contains',
      passed: true,
      expected: '[secret:PASSWORD]',
      actual: `[secret:PASSWORD] for ${EMAIL}`,
    }
    expect(dispatched).toStrictEqual({
      status: 'dispatched',
      ...loop,
      result: { success: true, metadata: { assertValueOutcome: outcome } },
    })
    expect(outcomes).toStrictEqual([outcome])
    expect(JSON.stringify(dispatched)).not.toContain(PASSWORD)
  })

  it('judges an assertValue on the raw read and returns the masked one', async () => {
    const session = createCtrlSession(makeFakeAdapter({
      executeResult: { success: true, data: PASSWORD },
    }).adapter)
    const assertValue = {
      type: 'assertValue',
      source: 'storage',
      op: 'contains',
      expected: 'tulip',
    } as Action

    const dispatched = await session.dispatch(assertValue, {
      decidedBy: 'agent-qa-loop',
      ...declared(),
    })

    expect(dispatched).toStrictEqual({
      status: 'dispatched',
      ...loop,
      result: {
        success: true,
        metadata: {
          assertValueOutcome: {
            source: 'storage',
            op: 'contains',
            passed: true,
            expected: 'tulip',
            actual: '[secret:PASSWORD]',
          },
        },
      },
    })
  })

  it('fails an assertValue that does not hold, with the outcome', async () => {
    const session = createCtrlSession(makeFakeAdapter({
      executeResult: { success: true, data: 'https://x.test/login' },
    }).adapter)
    const { outcomes, recorder } = recording()
    const assertValue = {
      type: 'assertValue',
      source: 'url',
      op: 'contains',
      expected: 'home',
    } as Action

    const dispatched = await session.dispatch(assertValue, { decidedBy: 'agent-qa-loop', recorder })

    const outcome = {
      source: 'url',
      op: 'contains',
      passed: false,
      expected: 'home',
      actual: 'https://x.test/login',
    }
    const error = 'assertValue on source "url" (contains) did not hold — '
      + 're-observe or declare the step failed via stepFailed.'
    expect(dispatched).toStrictEqual({
      status: 'failed',
      ...loop,
      result: { success: false, error, metadata: { assertValueOutcome: outcome } },
      error,
    })
    expect(outcomes).toStrictEqual([outcome])
  })

  it('returns a failed read as the adapter returned it, with no outcome', async () => {
    const adapterResult = { success: false, error: 'storage source unavailable on this platform' }
    const session = createCtrlSession(makeFakeAdapter({ executeResult: adapterResult }).adapter)
    const { outcomes, recorder } = recording()
    const assertValue = { type: 'assertValue', source: 'storage', op: 'isDefined' } as Action

    const dispatched = await session.dispatch(assertValue, { decidedBy: 'agent-qa-loop', recorder })

    expect(dispatched).toStrictEqual({
      status: 'failed',
      ...loop,
      result: adapterResult,
      error: 'storage source unavailable on this platform',
    })
    expect(outcomes).toStrictEqual([])
  })

  it('compares with the planned operator when a declared secret has its value', async () => {
    const secretStore = new SecretStore({ OP_WORD: 'contains' })
    const session = createCtrlSession(makeFakeAdapter({
      executeResult: { success: true, data: 'https://x.test/home' },
    }).adapter)
    const { outcomes, recorder } = recording()
    const assertValue = {
      type: 'assertValue',
      source: 'url',
      op: 'contains',
      expected: 'home',
    } as Action

    const dispatched = await session.dispatch(assertValue, {
      decidedBy: 'agent-qa-loop',
      secretStore,
      secretRedactor: new SecretRedactor(secretStore),
      recorder,
    })

    const outcome = {
      source: 'url',
      op: '[secret:OP_WORD]',
      passed: true,
      expected: 'home',
      actual: 'https://x.test/home',
    }
    expect(dispatched).toStrictEqual({
      status: 'dispatched',
      ...loop,
      result: { success: true, metadata: { assertValueOutcome: outcome } },
    })
    expect(outcomes).toStrictEqual([outcome])
    expect(JSON.stringify(dispatched)).not.toContain('contains')
  })

  it('refuses a read the adapter refused, as it refuses any send', async () => {
    const adapterResult = {
      success: false,
      error: 'The page went away',
      metadata: { binding: { outcome: 'frame-detached', ref: 'e1', inputSent: false } },
    }
    const fresh = makeScreenState()
    const fake = makeFakeAdapter({ executeResult: adapterResult, observeResults: [fresh] })
    const session = createCtrlSession(fake.adapter)
    const { outcomes, recorder } = recording()
    const assertValue = { type: 'assertValue', source: 'url', op: 'isDefined' } as Action

    const dispatched = await session.dispatch(assertValue, { decidedBy: 'agent-qa-loop', recorder })

    expect(dispatched).toStrictEqual({
      status: 'refused',
      reason: 'stale-ref',
      cause: 'frame-detached',
      ...loop,
      result: adapterResult,
      error: 'The page went away',
      staleBinding: {
        observation: {
          id: 'o1',
          state: fresh,
          hash: screenIdentityHash(fresh),
          settled: false,
          capturedAt: fresh.timestamp,
          refMode: 'stable',
          viewport: { width: 390, height: 844 },
          loaded: 'not-reported',
          unchanged: false,
        },
        proposal: { kind: 'unknown' },
      },
    })
    expect(outcomes).toStrictEqual([])
    expect(fake.calls).toStrictEqual(['execute', 'observe'])
  })
})

describe('every result names its decider and no verification', () => {
  const cases: Array<{ name: string; action: Action; adapterResult?: ActionResult }> = [
    { name: 'a dispatched send', action: click },
    { name: 'a refused send', action: fill('[secret:PASSWORD]') },
    { name: 'a failed send', action: click, adapterResult: { success: false } },
    {
      name: 'an assertValue',
      action: { type: 'assertValue', source: 'url', op: 'isDefined' } as Action,
    },
  ]
  const deciders: CtrlDecider[] = ['caller', 'agent-qa-loop']

  for (const decidedBy of deciders) {
    it.each(cases)(`$name decided by ${decidedBy}`, async ({ action, adapterResult }) => {
      const session = createCtrlSession(makeFakeAdapter({
        executeResult: adapterResult ?? { success: true, data: 'https://x.test/' },
      }).adapter)

      const dispatched = await session.dispatch(action, { decidedBy })

      expect({ decidedBy: dispatched.decidedBy, verification: dispatched.verification })
        .toStrictEqual({ decidedBy, verification: 'none' })
    })
  }
})
