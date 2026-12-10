import { describe, expect, it } from 'vitest'

import { asRef, type Action, type ElementInfo, type ScreenState } from '@vostride/agent-qa-schema'

import type { ActionResult } from '../../action-result.js'
import { CLIPBOARD_TEXT_LIMIT, CLIPBOARD_TRUNCATION_MARKER } from '../../compound/metadata.js'
import { SecretRedactor, SecretStore } from '../../secrets.js'
import { makeScreenState } from '../../testing/screen-fixtures.js'
import { createCtrlSession } from '../session.js'
import { makeFakeAdapter } from './fake-adapter.js'

const SECRET = 'tok_9f8e7d6c5b4a'
const MASKED = '[secret:TOKEN]'

const tap = { type: 'tap', ref: 'e2' } as Action
const fill = { type: 'fill', ref: 'e1', text: 'a', clearMode: 'replace', submit: true } as Action

function dispatchReturning(executeResult: ActionResult, action: Action = tap) {
  const session = createCtrlSession(makeFakeAdapter({ executeResult }).adapter)
  return session.dispatch(action, {
    decidedBy: 'agent-qa-loop',
    secretRedactor: new SecretRedactor(new SecretStore({ TOKEN: SECRET })),
  })
}

const download = {
  suggestedFilename: `report-${SECRET}.csv`,
  extension: 'csv',
  state: 'completed',
  size: 12,
  sha256: 'ab12',
}

describe('a download in the adapter metadata', () => {
  it('leaves the result and is returned as evidence with its filename masked', async () => {
    const dispatched = await dispatchReturning({
      success: true,
      metadata: { download: [download], browser: 'chromium' },
    })

    expect(dispatched.result).toStrictEqual({ success: true, metadata: { browser: 'chromium' } })
    expect(dispatched.operationEvidence).toStrictEqual({
      downloads: [{ ...download, suggestedFilename: `report-${MASKED}.csv` }],
    })
  })
})

describe('a clipboard write in the adapter metadata', () => {
  it('leaves the result and is returned with its text masked', async () => {
    const dispatched = await dispatchReturning({
      success: true,
      metadata: {
        clipboard: [{ source: 'writeText', text: `copied ${SECRET}`, readBack: 'matched' }],
        browser: 'chromium',
      },
    })

    expect(dispatched.result).toStrictEqual({ success: true, metadata: { browser: 'chromium' } })
    expect(dispatched.operationEvidence).toStrictEqual({
      clipboard: [
        { source: 'writeText', text: `copied ${MASKED}`, readBack: 'matched', truncated: false },
      ],
    })
  })

  it('is masked before it is bounded, so a text the mask shortens is kept whole', async () => {
    const head = 'a'.repeat(CLIPBOARD_TEXT_LIMIT - MASKED.length)
    expect((head + SECRET).length).toBeGreaterThan(CLIPBOARD_TEXT_LIMIT)

    const dispatched = await dispatchReturning({
      success: true,
      metadata: { clipboard: [{ source: 'write', text: head + SECRET, readBack: 'matched' }] },
    })

    expect(dispatched.operationEvidence).toStrictEqual({
      clipboard: [{ source: 'write', text: head + MASKED, readBack: 'matched', truncated: false }],
    })
  })

  it('is cut at the limit and marked when the masked text is longer', async () => {
    const text = 'b'.repeat(CLIPBOARD_TEXT_LIMIT + 5)

    const dispatched = await dispatchReturning({
      success: true,
      metadata: { clipboard: [{ source: 'copy-event', text, readBack: 'unavailable' }] },
    })

    expect(dispatched.operationEvidence).toStrictEqual({
      clipboard: [
        {
          source: 'copy-event',
          text: 'b'.repeat(CLIPBOARD_TEXT_LIMIT) + CLIPBOARD_TRUNCATION_MARKER,
          readBack: 'unavailable',
          truncated: true,
        },
      ],
    })
  })
})

describe('a result whose only metadata was a download and a clipboard write', () => {
  it('has no metadata at all', async () => {
    const dispatched = await dispatchReturning({
      success: true,
      metadata: {
        download: [download],
        clipboard: [{ source: 'writeText', text: 'x', readBack: 'matched' }],
      },
    })

    expect(dispatched.result).toStrictEqual({ success: true })
  })
})

const box = { bounds: { x: 0, y: 0, width: 10, height: 10 }, center: { x: 5, y: 5 } }

// The ref map holds the element's ref beside the fixture's own, so the gate finds the ref.
function screenWith(element: ElementInfo): ScreenState {
  const fixture = makeScreenState({ elements: [element] })
  return { ...fixture, refMap: { ...fixture.refMap, ...Object.fromEntries([[element.ref, box]]) } }
}

describe('a no-op', () => {
  it('yields one input entry with no input sent and its current state masked', async () => {
    const fake = makeFakeAdapter()
    const session = createCtrlSession(fake.adapter)
    const picker = {
      ref: asRef('e3'),
      role: 'combobox',
      name: 'Token',
      nameNormalized: 'token',
      state: { enabled: true, focused: false, visible: true },
      labels: {},
      attributes: {},
      value: SECRET,
      selectedOptions: [{ label: SECRET, value: 'token-option' }],
    }

    const dispatched = await session.dispatch(
      { type: 'select', ref: 'e3', value: SECRET } as Action,
      {
        decidedBy: 'agent-qa-loop',
        secretRedactor: new SecretRedactor(new SecretStore({ TOKEN: SECRET })),
        screen: screenWith(picker),
      },
    )

    expect(dispatched.status).toBe('no-op')
    expect(dispatched.operationEvidence).toStrictEqual({
      input: [{ verb: 'select', inputSent: false, currentState: MASKED, property: 'value' }],
    })
    expect(fake.executed).toStrictEqual([])
  })

  it('names its verb masked when a declared secret has the verb as its value', async () => {
    const session = createCtrlSession(makeFakeAdapter().adapter)
    const picker = {
      ref: asRef('e3'),
      role: 'combobox',
      name: 'Colour',
      nameNormalized: 'colour',
      state: { enabled: true, focused: false, visible: true },
      labels: {},
      attributes: {},
      value: 'red',
      selectedOptions: [{ label: 'red', value: 'colour-red' }],
    }

    const dispatched = await session.dispatch(
      { type: 'select', ref: 'e3', value: 'red' } as Action,
      {
        decidedBy: 'agent-qa-loop',
        secretRedactor: new SecretRedactor(new SecretStore({ VERB: 'select' })),
        screen: screenWith(picker),
      },
    )

    expect(dispatched.status).toBe('no-op')
    expect(dispatched.operationEvidence).toStrictEqual({
      input: [
        { verb: '[secret:VERB]', inputSent: false, currentState: 'red', property: 'value' },
      ],
    })
  })

  it('yields an entry with no property from a block that names none', async () => {
    const dispatched = await dispatchReturning({
      success: false,
      metadata: { idempotentNoop: { currentState: 'checked', inputSent: false } },
    })

    expect(dispatched.operationEvidence).toStrictEqual({
      input: [{ verb: 'tap', inputSent: false, currentState: 'checked' }],
    })
  })
})

describe('the input blocks of a result', () => {
  it('a fill verdict and a sent submit yield an input that was sent', async () => {
    const dispatched = await dispatchReturning(
      {
        success: true,
        metadata: {
          fillVerdict: { verb: 'fill', verdict: 'exact', path: 'native', secure: true },
          fillSubmit: { sent: true, outcome: 'sent' },
        },
      },
      fill,
    )

    expect(dispatched.operationEvidence).toStrictEqual({
      input: [
        {
          verb: 'fill',
          inputSent: true,
          fillVerdict: 'exact',
          inputPath: 'native',
          secure: true,
          submit: 'sent',
        },
      ],
    })
  })

  it('a submit not sent keeps its reason', async () => {
    const dispatched = await dispatchReturning(
      {
        success: true,
        metadata: {
          fillVerdict: { verb: 'fill', verdict: 'mismatch' },
          fillSubmit: { sent: false, reason: 'mismatch' },
        },
      },
      fill,
    )

    expect(dispatched.operationEvidence).toStrictEqual({
      input: [
        {
          verb: 'fill',
          inputSent: true,
          fillVerdict: 'mismatch',
          submit: 'not-sent',
          submitReason: 'mismatch',
        },
      ],
    })
  })

  it('a fill refusal yields an input that was not sent, with its cause', async () => {
    const dispatched = await dispatchReturning(
      {
        success: false,
        error: 'not editable',
        metadata: {
          fillRefusal: { verb: 'clearText', cause: 'not-editable', evidence: 'no-editable-signal' },
        },
      },
      fill,
    )

    expect(dispatched.operationEvidence).toStrictEqual({
      input: [{ verb: 'clearText', inputSent: false, unavailableReason: 'not-editable' }],
    })
  })

  it('an unavailable shell action yields an input that was not sent, with its reason', async () => {
    const dispatched = await dispatchReturning({
      success: false,
      error: 'shell disabled',
      metadata: {
        shellAction: { verb: 'keyevent', outcome: 'unavailable', reason: 'adb-shell-disabled' },
      },
    })

    expect(dispatched.operationEvidence).toStrictEqual({
      input: [{ verb: 'keyevent', inputSent: false, unavailableReason: 'adb-shell-disabled' }],
    })
  })

  it('a failed shell action yields an input that was sent', async () => {
    const dispatched = await dispatchReturning({
      success: false,
      error: 'shell failed',
      metadata: { shellAction: { verb: 'openQuickSettings', outcome: 'failed' } },
    })

    expect(dispatched.operationEvidence).toStrictEqual({
      input: [{ verb: 'openQuickSettings', inputSent: true }],
    })
  })
})

describe('a result with none of these', () => {
  it('has no operation evidence field', async () => {
    const dispatched = await dispatchReturning({ success: true, metadata: { browser: 'chromium' } })

    expect(dispatched).not.toHaveProperty('operationEvidence')
    expect(dispatched.result).toStrictEqual({ success: true, metadata: { browser: 'chromium' } })
  })
})
