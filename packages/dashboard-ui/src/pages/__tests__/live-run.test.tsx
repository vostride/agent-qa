// @vitest-environment jsdom

// Cells assert on `outerHTML`, as an attribute or hidden node would still expose provisional text.

import { act, createElement, useEffect, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@/i18n'
import { ApiError } from '@/lib/api'
import LiveRunPage from '@/pages/live-run'
import { TooltipProvider } from '@/components/ui/tooltip'
import { STEPS_EMPTY_TEXT } from '@/components/live-run/step-list'
import { LIVE_STEP_GLYPHS } from '@/components/live-step-row'
import {
  NO_STREAM_RETRY_MS,
  NO_STREAM_TEXT,
  PREVIEW_LOADING_TEXT,
  WAITING_ATTEMPT_LIMIT,
  WAITING_GAVE_UP_LABEL,
  WAITING_GAVE_UP_TEXT,
} from '@/lib/live-preview'
import { getRunStatusFaviconHref } from '@/hooks/use-run-status-favicon'
import { DID_NOT_RUN_NOTE } from '@/lib/run-stream-reducer'

import { CURRENT_BUS_SCHEMA_VERSION } from '@vostride/agent-qa-schema'
import type { RunEventEnvelope, RunEventPayload, RunEventType } from '@vostride/agent-qa-schema'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The attempt picker's list is the Select primitive, which calls these; jsdom has none of them.
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {}
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}

// One constant per sentinel for feed and assertion, so no cell hunts for a string nothing makes.
const SENTINEL_REASONING = 'SENTINEL-REASONING-7f3a'
const SENTINEL_ACTION = 'SENTINEL-ACTION-9c1e'

const RUN_ID = 'r1'
const STOP_REQUESTED = 'Stop requested. The run will end with its own verdict.'
const NOT_STOPPABLE = "This run can't be stopped from the dashboard. Stop it where it was started."
// Concatenated so this file cannot satisfy the deletion census by matching itself.
const TICKS_LABEL_ATTR = 'data-step-ticks' + '-label'
const BASE_TIME = 1_700_000_000_000
const TTL_MS = 300_000

/** `EventSource.readyState`, restated for a double that has no browser behind it. */
const CONNECTING = 0
const OPEN = 1
const CLOSED = 2

const {
  cancelRunMock,
  classifyRunStreamCloseMock,
  fetchLiveUrlMock,
  fetchRunMock,
  navigateMock,
} = vi.hoisted(() => ({
  cancelRunMock: vi.fn(),
  classifyRunStreamCloseMock: vi.fn(),
  fetchLiveUrlMock: vi.fn(),
  fetchRunMock: vi.fn(),
  navigateMock: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  // The ACTUAL module is spread so `openRunStream` and `RUN_EVENT_TYPES` stay real: the URL the
  // page asks for and the event names it listens on are the contract under test, not scaffolding.
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    cancelRun: cancelRunMock,
    classifyRunStreamClose: classifyRunStreamCloseMock,
    fetchLiveUrl: fetchLiveUrlMock,
    fetchRun: fetchRunMock,
  }
})
vi.mock('react-router', async () => {
  const actual = await vi.importActual<typeof import('react-router')>('react-router')
  return { ...actual, useNavigate: () => navigateMock }
})
vi.mock('@/hooks/use-page-title', () => ({ usePageTitle: () => {} }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), info: vi.fn(), error: vi.fn() } }))
// The panel doubles render the Group's orientation and each panel's id and default size.
vi.mock('@/components/ui/resizable', () => ({
  ResizablePanelGroup: ({ children, orientation }: { children: ReactNode; orientation?: string }) => (
    <div data-resizable-group data-orientation={orientation}>{children}</div>
  ),
  ResizablePanel: ({ children, id, defaultSize }: { children: ReactNode; id?: string; defaultSize?: unknown }) => (
    <div data-resizable-panel data-panel-id={id} data-default-size={JSON.stringify(defaultSize)}>{children}</div>
  ),
  ResizableHandle: () => <div data-resizable-handle />,
}))

/** The browser primitive, doubled: constructed URLs recorded, every dispatch driven by hand. */
class FakeEventSource {
  static instances: FakeEventSource[] = []
  readonly listeners = new Map<string, Array<(event: Event) => void>>()
  readyState = CONNECTING
  closed = false

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this)
  }

  addEventListener(type: string, handler: (event: Event) => void): void {
    const existing = this.listeners.get(type) ?? []
    existing.push(handler)
    this.listeners.set(type, existing)
  }

  removeEventListener(type: string, handler: (event: Event) => void): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((one) => one !== handler))
  }

  close(): void {
    this.closed = true
    this.readyState = CLOSED
  }

  private dispatch(type: string, event: Event): void {
    for (const handler of [...(this.listeners.get(type) ?? [])]) handler(event)
  }

  /** The socket came up. Tracked so "open and silent" is a state the page can be in. */
  open(): void {
    this.readyState = OPEN
    this.dispatch('open', new Event('open'))
  }

  emit(envelope: RunEventEnvelope): void {
    this.readyState = OPEN
    this.dispatch(
      envelope.type,
      new MessageEvent(envelope.type, { data: JSON.stringify(envelope), lastEventId: String(envelope.seq) }),
    )
  }

  /** The ONE thing a browser tells a page about any refusal: a bare, wordless error. */
  fail(readyState: number): void {
    this.readyState = readyState
    this.dispatch('error', new Event('error'))
  }
}

const sources = () => FakeEventSource.instances
const latest = (): FakeEventSource => {
  const one = FakeEventSource.instances.at(-1)
  if (one === undefined) throw new Error('no EventSource was constructed')
  return one
}

let nextSeq = 1

function envelope(type: RunEventType, payload: unknown, seq?: number): RunEventEnvelope {
  const resolved = seq ?? nextSeq
  nextSeq = Math.max(nextSeq, resolved) + 1
  return { seq: resolved, ts: Date.now(), runId: RUN_ID, type, payload: payload as RunEventPayload }
}

const runStarted = (handles?: readonly number[]) =>
  envelope('runStarted', {
    busSchemaVersion: CURRENT_BUS_SCHEMA_VERSION,
    scope: { kind: 'suite', id: 's' },
    executionContext: 'local',
    buildOrdinal: 1,
    ...(handles === undefined ? {} : { handles: [...handles] }),
  })

const testStarted = (testIndex = 0, name = 'the member', totalSteps?: number, stepTexts?: readonly string[]) =>
  envelope('testStarted', {
    testId: `t${String(testIndex)}`,
    testIndex,
    name,
    totalSteps,
    ...(stepTexts === undefined ? {} : { stepTexts: [...stepTexts] }),
  })

const stepStarted = (testIndex = 0, stepIndex = 0, stepText = 'open the page') =>
  envelope('stepStarted', { testIndex, stepIndex, stepText })

const stepFinalized = (testIndex = 0, stepIndex = 0, extra: Record<string, unknown> = {}) =>
  envelope('stepFinalized', {
    testIndex,
    stepIndex,
    cacheStatus: 'miss',
    verifierVerdict: { pass: true, reasoning: SENTINEL_REASONING },
    selfHealOccurred: false,
    briefDigest: 'd',
    durationMs: 1200,
    ...extra,
  })

/**
 * A `subActionRecorded` carrying the forbidden fields a real producer emits — the agent's plan,
 * the action it intends, its candidate targets and the result it has not verified.
 */
const subActionRecorded = (testIndex = 0, stepIndex = 0, subActionIndex = 0) =>
  envelope('subActionRecorded', {
    testIndex,
    stepIndex,
    subActionIndex,
    plan: SENTINEL_REASONING,
    plannedAction: { type: SENTINEL_ACTION, kind: 'click', target: { descriptor: SENTINEL_REASONING } },
    grounding: { candidates: [{ reasoning: SENTINEL_REASONING }] },
    result: { status: 'success', detail: SENTINEL_REASONING },
    screenStateHash: 'h1',
  })

const testFinished = (testIndex = 0, outcome = 'failed') =>
  envelope('testFinished', { testId: `t${String(testIndex)}`, testIndex, outcome, durationMs: 10 })

const suiteMemberStarted = (testIndex: number, name: string, totalSteps?: number) =>
  envelope('testStarted', {
    testId: `t${String(testIndex)}`,
    testIndex,
    name,
    totalSteps,
    suiteId: 's1',
  })

const retryScheduled = (
  testIndex: number,
  attempt: number,
  extra: Record<string, unknown> = {},
  seq?: number,
) =>
  envelope(
    'testRetryScheduled',
    { testId: `t${String(testIndex)}`, testIndex, attempt, maxAttempts: 3, ...extra },
    seq,
  )

const heartbeat = () => envelope('heartbeat', {})
const verdict = (word = 'passed') => envelope('verdict', { verdict: word })
const runFinished = () => envelope('runFinished', { status: 'passed', durationMs: 100 })

let observedPath = ''

function LocationProbe() {
  const location = useLocation()
  useEffect(() => {
    observedPath = location.pathname
  }, [location.pathname])
  return null
}

let host: { container: HTMLDivElement; root: Root } | undefined

function unmountHost(): void {
  if (host === undefined) return
  const current = host
  host = undefined
  act(() => { current.root.unmount() })
  current.container.remove()
}

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve() })
}

async function mount(runId = RUN_ID): Promise<void> {
  unmountHost()
  FakeEventSource.instances = []
  nextSeq = 1
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  host = { container, root }
  act(() => {
    // The app's sidebar holds the tooltip provider the preview's dot needs.
    root.render(
      <TooltipProvider>
        <MemoryRouter initialEntries={[`/runs/${runId}/live`]}>
          <Routes>
            <Route
              path="/runs/:id/live"
              element={
                <>
                  <LiveRunPage />
                  <LocationProbe />
                </>
              }
            />
            <Route path="/runs/:id" element={<div data-run-detail-page />} />
          </Routes>
        </MemoryRouter>
      </TooltipProvider>,
    )
  })
  await flush()
}

async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

/** A backgrounded tab returning to view, as jsdom lets a cell say it. Reverted before returning. */
async function flipVisible(): Promise<void> {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  try {
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
    })
  } finally {
    delete (document as { visibilityState?: unknown }).visibilityState
  }
}

async function emit(...envelopes: readonly RunEventEnvelope[]): Promise<void> {
  const source = latest()
  await act(async () => {
    for (const one of envelopes) source.emit(one)
    await Promise.resolve()
  })
}

async function open(): Promise<void> {
  const source = latest()
  await act(async () => { source.open() })
}

async function fail(readyState: number): Promise<void> {
  const source = latest()
  await act(async () => {
    source.fail(readyState)
    await Promise.resolve()
  })
  await flush()
}

const q = (selector: string) => document.querySelector(selector)
const qa = (selector: string) => [...document.querySelectorAll(selector)]
const stepsPane = (): Element => {
  const pane = q('[data-live-pane="steps"]')
  if (pane === null) throw new Error('the steps pane does not exist')
  return pane
}
/** Every liveness claim, read the two ways it could appear: a node or words. */
const livenessClaims = () => ({
  elements: qa('[data-liveness]').length,
  activityWords: /last activity|no activity yet/iu.test(document.body.textContent ?? ''),
})
const NO_LIVENESS_CLAIM = { elements: 0, activityWords: false }
const previewState = () => q('[data-preview-state]')?.getAttribute('data-preview-state')

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(BASE_TIME)
  FakeEventSource.instances = []
  ;(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource
  observedPath = ''
  fetchRunMock.mockResolvedValue({
    run: { id: RUN_ID, name: 'a run', status: 'running', filePath: 'tests/a.yaml' },
    steps: [],
    tests: [],
  })
  fetchLiveUrlMock.mockImplementation(async (_runId: string, handle = 0) => ({
    liveUrl: `http://x/live/${RUN_ID}?h=${String(handle)}#v2.a.b.${String(Date.now())}`,
    expiresAt: Date.now() + TTL_MS,
    handle,
    stream: { kind: 'cdp-screencast' },
  }))
  classifyRunStreamCloseMock.mockResolvedValue({ kind: 'lost' })
  cancelRunMock.mockResolvedValue({ outcome: 'stop-requested', message: STOP_REQUESTED })
})

afterEach(() => {
  unmountHost()
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('the live page is two panes and nothing else', () => {
  it('the sentinels are pinned to the exact strings the sibling suites hardcode', () => {
    // The reducer and Playwright suites spell these literally, so renaming here desyncs them.
    expect(SENTINEL_REASONING).toBe('SENTINEL-REASONING-7f3a')
    expect(SENTINEL_ACTION).toBe('SENTINEL-ACTION-9c1e')
  })

  it('renders exactly two [data-live-pane] elements, steps and preview', async () => {
    await mount()
    const panes = qa('[data-live-pane]')
    expect(panes.map((pane) => pane.getAttribute('data-live-pane'))).toEqual(['steps', 'preview'])
    expect(panes).toHaveLength(2)
  })

  it('THE SENTINEL CELL: a mid-step plan and planned action reach no corner of the document', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1), stepStarted(), subActionRecorded())

    // The WHOLE serialised document: text, attributes, aria-*, title and hidden nodes alike. A
    // query for visible text would pass over a `title=` leak, and a leak in a `title=` is a leak.
    const serialised = document.documentElement.outerHTML
    expect(serialised).not.toContain(SENTINEL_REASONING)
    expect(serialised).not.toContain(SENTINEL_ACTION)

    // ...and the absolute half: the envelope carrying them WAS folded, so the assertion above is
    // about a page that saw the payload, not about a page that never received one.
    const rows = qa('[data-live-pane="steps"] li')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.getAttribute('data-step-status')).toBe('running')
    expect(rows[0]?.getAttribute('data-step-ticks')).toBe('1')
    expect(JSON.stringify(subActionRecorded().payload)).toContain(SENTINEL_REASONING)
  })

  it('the step rows are inert: no click target, no link and no image inside the steps pane', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1), stepStarted(), subActionRecorded())

    expect([...stepsPane().querySelectorAll('a, button, [role="button"], [onclick], img')]).toEqual([])
    expect(stepsPane().querySelectorAll('li')).toHaveLength(1)
  })
})

describe('the running row advances without inventing a phase', () => {
  // Was "finalizing clears the motion and keeps the status word".
  it('finalizing ends the running status and keeps the status word', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1), stepStarted())
    expect(qa('[data-step-status="running"]')).toHaveLength(1)

    await emit(stepFinalized(0, 0, { status: 'passed' }))
    expect(q('[data-live-pane="steps"] li')?.getAttribute('data-step-status')).toBe('passed')
    expect(qa('[data-step-status="running"]')).toEqual([])
  })

  // Was "exactly one row is in motion at a time".
  it('exactly one row is running at a time', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 2), stepStarted(0, 0))
    await emit(stepFinalized(0, 0, { status: 'passed' }), stepStarted(0, 1, 'click the button'))

    expect(qa('[data-step-status="running"]')).toHaveLength(1)
    expect(qa('[data-live-pane="steps"] li').map((row) => row.getAttribute('data-step-status'))).toEqual([
      'passed',
      'running',
    ])
  })

  it('a self-heal is `healed`, never a plain pass', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1), stepStarted())
    await emit(stepFinalized(0, 0, { status: undefined, selfHealOccurred: true }))

    expect(q('[data-live-pane="steps"] li')?.getAttribute('data-step-status')).toBe('healed')
  })

  it('NO-ACTION-COUNT: a running row after three sub-actions shows no count, and the ticks reach the row only as data-step-ticks', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1), stepStarted())
    expect(q('[data-live-pane="steps"] li')?.getAttribute('data-step-ticks')).toBe('0')

    await emit(subActionRecorded(0, 0, 0), subActionRecorded(0, 0, 1), subActionRecorded(0, 0, 2))

    expect(q(`[${TICKS_LABEL_ATTR}]`)).toBeNull()
    expect(stepsPane().textContent ?? '').not.toMatch(/action/iu)
    expect(q('[data-live-pane="steps"] li')?.getAttribute('data-step-ticks')).toBe('3')
    expect(document.querySelectorAll('[data-step-motion]')).toHaveLength(0)
    // No phase was invented from the ticks, in any casing.
    expect(stepsPane().outerHTML.toLowerCase()).not.toMatch(/observing|planning|acting/)
  })

  it('NO-CLOCK-ON-ANY-ROW: running, finished and pending rows show no time, however long the run goes', async () => {
    await mount()
    await open()
    await emit(
      runStarted(),
      testStarted(0, 'the member', 3, ['open the page', 'click the button', 'check the toast']),
      stepStarted(0, 0),
      stepFinalized(0, 0, { status: 'passed', durationMs: 65_000 }),
      stepStarted(0, 1, 'click the button'),
    )
    await advance(90_000)

    const rows = qa('[data-live-pane="steps"] li')
    expect(rows.map((row) => row.getAttribute('data-step-status'))).toEqual(['passed', 'running', 'pending'])
    for (const row of rows) {
      expect(row.textContent ?? '', row.getAttribute('data-step-status') ?? '').not.toMatch(/\d+:\d{2}/)
    }
  })
})

describe('a pending row reads its real step text or is not drawn', () => {
  const rowReadings = () =>
    qa('[data-live-pane="steps"] li').map((row) => [row.getAttribute('data-step-status'), row.textContent])

  it('PENDING-ROWS-SHOW-KNOWN-TEXT: the texts testStarted carried label the pending rows', async () => {
    await mount()
    await open()
    await emit(
      runStarted(),
      testStarted(0, 'the member', 3, ['open the page', 'click Save', 'check the toast']),
      stepStarted(0, 0),
    )

    expect(rowReadings()).toEqual([
      ['running', 'open the page'],
      ['pending', 'click Save'],
      ['pending', 'check the toast'],
    ])
  })

  it('TEXTLESS-PENDING-ROWS-ABSENT: an old producer\'s pending rows are not drawn, and no row reads step N', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 3))
    const beforeFirstStep = {
      empty: q('[data-steps-empty]')?.textContent,
      rows: stepsPane().querySelectorAll('li').length,
    }
    await emit(stepStarted(0, 0))
    const afterFirstStep = rowReadings()
    const placeholders = qa('[data-live-pane="steps"] li').filter((row) => /^step \d+$/iu.test(row.textContent ?? ''))

    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 3), testFinished(0, 'skipped'))
    const neverStarted = {
      note: q('[data-member-note]')?.textContent,
      rows: stepsPane().querySelectorAll('li').length,
    }

    expect({ beforeFirstStep, afterFirstStep, placeholders, neverStarted }).toEqual({
      beforeFirstStep: { empty: STEPS_EMPTY_TEXT(), rows: 0 },
      afterFirstStep: [['running', 'open the page']],
      placeholders: [],
      neverStarted: { note: DID_NOT_RUN_NOTE, rows: 0 },
    })
  })
})

describe('a member header for more than one member, and under the picker of a retried unit', () => {
  it('NO-REPEATED-SINGLE-MEMBER-TITLE: a single-member run says its title once', async () => {
    fetchRunMock.mockResolvedValue({
      run: { id: RUN_ID, name: 'Checkout flow', status: 'running', filePath: 'tests/a.yaml' },
      steps: [],
      tests: [],
    })
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'Checkout flow', 1), stepStarted())

    expect(q('h2')?.textContent).toBe('Checkout flow')
    expect(qa('[data-member] h3')).toEqual([])
    expect(stepsPane().querySelectorAll('h3')).toHaveLength(0)
    expect((document.body.textContent ?? '').split('Checkout flow')).toHaveLength(2)
  })

  it('SINGLE-MEMBER-NOTE-AS-SENTENCE: a single member that did not run says so once, as the pane\'s sentence', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 2), testFinished(0, 'skipped'))

    const notes = qa('[data-member-note]')
    expect(notes).toHaveLength(1)
    expect(notes[0]?.tagName).toBe('P')
    expect(notes[0]?.textContent).toBe(DID_NOT_RUN_NOTE)
    expect(stepsPane().contains(notes[0] ?? null)).toBe(true)
    expect(stepsPane().querySelectorAll('h3')).toHaveLength(0)
    expect((stepsPane().textContent ?? '').split(DID_NOT_RUN_NOTE)).toHaveLength(2)
  })

  it('MULTI-MEMBER-COMPACT-HEADER: a two-member suite has one header per member, the name then the outcome or note', async () => {
    await mount()
    await open()
    await emit(
      runStarted([0, 1]),
      testStarted(0, 'first member', 1),
      stepStarted(0, 0),
      stepFinalized(0, 0, { status: 'passed' }),
      testFinished(0, 'passed'),
      testStarted(1, 'second member', 1),
      testFinished(1, 'skipped'),
    )

    const headers = qa('[data-member] h3')
    expect(headers).toHaveLength(2)
    expect(headers[0]?.firstElementChild?.textContent).toBe('first member')
    expect(headers[0]?.querySelector('[data-member-outcome]')?.textContent).toBe('passed')
    expect(headers[0]?.querySelector('[data-member-note]')).toBeNull()
    expect(headers[1]?.firstElementChild?.textContent).toBe('second member')
    expect(headers[1]?.querySelector('[data-member-note]')?.textContent).toBe(DID_NOT_RUN_NOTE)
  })
})

describe('NO-LIVENESS-PILL: the page makes no claim about the bus channel', () => {
  it('NO-LIVENESS-PILL k=5: 11 s of heartbeat-only traffic renders no liveness element', async () => {
    for (let k = 0; k < 5; k += 1) {
      await mount()
      await open()
      await emit(runStarted(), testStarted(0, 'the member', 1, ['open the page']))
      expect(qa('[data-live-pane="steps"] li'), 'the page folded the stream').toHaveLength(1)

      await advance(9_000)
      expect(livenessClaims()).toEqual(NO_LIVENESS_CLAIM)
      await advance(1_000)
      await emit(heartbeat())
      await advance(1_000)
      expect(livenessClaims()).toEqual(NO_LIVENESS_CLAIM)
      expect(sources()).toHaveLength(1)
    }
  })

  it('NO-LIVENESS-PILL k=5: an OPEN socket that has heard nothing for 21 s renders no liveness element', async () => {
    for (let k = 0; k < 5; k += 1) {
      await mount()
      await open()
      expect(latest().readyState).toBe(OPEN)

      await advance(21_000)
      expect(latest().readyState).toBe(OPEN)
      expect(latest().closed).toBe(false)
      expect(livenessClaims()).toEqual(NO_LIVENESS_CLAIM)
    }
  })

  it('NO-LIVENESS-PILL k=5: a socket dropped while dialling and then restored renders no liveness element', async () => {
    for (let k = 0; k < 5; k += 1) {
      await mount()
      await open()
      await emit(runStarted())

      await fail(CONNECTING)
      expect(livenessClaims()).toEqual(NO_LIVENESS_CLAIM)
      // The browser retries this socket itself — the page does not open a second one, and a
      // dialling error is not a close the door is asked to classify.
      expect(sources()).toHaveLength(1)
      expect(classifyRunStreamCloseMock).not.toHaveBeenCalled()

      await open()
      await emit(testStarted(0, 'the member', 1, ['open the page']))
      expect(qa('[data-live-pane="steps"] li'), 'the restored socket delivers').toHaveLength(1)
      expect(livenessClaims()).toEqual(NO_LIVENESS_CLAIM)
    }
  })

  it('the preview keeps its own state across a dropped and restored socket, and nothing claims liveness', async () => {
    await mount()
    await open()
    await emit(runStarted())
    expect(previewState()).toBe('loading')

    await fail(CONNECTING)
    expect(previewState()).toBe('loading')

    await advance(20_000)
    expect(previewState()).toBe('loading')
    expect(livenessClaims()).toEqual(NO_LIVENESS_CLAIM)
  })
})

describe("a running test's plugin progress", () => {
  const remoteProgress = (payload: Record<string, unknown>) =>
    envelope('remoteProgress', { remote: 'bs-chrome', ...payload })
  const progressText = () => qa('[data-remote-progress]').map((node) => node.textContent)

  it('shows the latest line for a running test, with its percentage, until the test finishes', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1), stepStarted())
    await emit(remoteProgress({ message: 'queued, 3 ahead', testIndex: 0, queued: 3 }))
    expect(progressText()).toEqual(['Remote bs-chrome: queued, 3 ahead'])

    await emit(remoteProgress({ message: 'uploading app (12 MB)', testIndex: 0, percent: 40 }))
    expect(progressText()).toEqual(['Remote bs-chrome: uploading app (12 MB) 40%'])
    expect(q('[data-remote-progress]')?.className).toContain('text-muted-foreground')

    await emit(testFinished(0, 'passed'))
    expect(progressText()).toEqual([])
  })

  it("shows a suite session's shared line once, without a test name", async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'checkout', 1), testStarted(1, 'login', 1))
    await emit(remoteProgress({ message: 'queued, 3 ahead', queued: 3 }))

    expect(progressText()).toEqual(['Remote bs-chrome: queued, 3 ahead'])
  })

  it("names each running test before its line when the tests' lines differ", async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'checkout', 1), testStarted(1, 'login', 1))
    await emit(
      remoteProgress({ message: 'queued, 3 ahead', testIndex: 0 }),
      remoteProgress({ message: 'uploading app', testIndex: 1, percent: 40 }),
    )

    expect(progressText()).toEqual([
      'checkout · Remote bs-chrome: queued, 3 ahead',
      'login · Remote bs-chrome: uploading app 40%',
    ])
  })

  it('words a named line in the order the language writes it, and regroups nothing on a switch', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'checkout', 1), testStarted(1, 'login', 1))
    await emit(
      remoteProgress({ message: 'queued, 3 ahead', testIndex: 0 }),
      remoteProgress({ message: 'uploading app', testIndex: 1 }),
    )

    i18n.addResourceBundle('fr', 'translation', {
      'live.run.remoteProgress': 'Distant {{remote}} : {{message}}',
      'live.run.remoteProgressNamed': '{{line}} ({{tests}})',
    })
    try {
      await act(async () => {
        await i18n.changeLanguage('fr')
      })
      expect(
        qa('[data-remote-progress]').map((node) => node.getAttribute('data-remote-progress')),
      ).toEqual(['0', '1'])
      expect(progressText()).toEqual([
        'Distant bs-chrome : queued, 3 ahead (checkout)',
        'Distant bs-chrome : uploading app (login)',
      ])
    } finally {
      await act(async () => {
        await i18n.changeLanguage('en')
      })
      i18n.removeResourceBundle('fr', 'translation')
    }
  })

  it('announces the lines from one polite live region', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'checkout', 1))
    await emit(remoteProgress({ message: 'queued, 3 ahead', testIndex: 0 }))

    const region = q('[data-remote-progress]')?.parentElement
    expect(region?.getAttribute('role')).toBe('status')
    expect(region?.getAttribute('aria-live')).toBe('polite')
    expect(qa('[role="status"] [data-remote-progress]')).toHaveLength(1)
  })
})

describe('the header is the title, the file path, Cancel and view run detail', () => {
  const header = (): Element => {
    const found = q('[data-tour-id="tour-live-run-status"]')?.parentElement
    if (found === null || found === undefined) throw new Error('the live header does not exist')
    return found
  }

  it('NO-PULSING-RADIO: nothing in the header pulses, and it holds exactly the four things', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1), stepStarted())

    const titleGroup = q('[data-tour-id="tour-live-run-status"]')
    expect({
      titleGroupIcons: titleGroup?.querySelectorAll('svg').length,
      pulsing: header().querySelectorAll('[class*="animate-pulse"]').length,
      title: titleGroup?.querySelector('h2')?.textContent,
      titleGroupText: titleGroup?.textContent,
      buttons: [...header().querySelectorAll('button')].map((button) => button.textContent),
      links: [...header().querySelectorAll('a')].map((link) => link.hasAttribute('data-run-detail-link')),
      headerText: header().textContent,
    }).toEqual({
      titleGroupIcons: 0,
      pulsing: 0,
      title: 'a run',
      titleGroupText: 'a runtests/a.yaml',
      buttons: ['Cancel'],
      links: [true],
      headerText: 'a runtests/a.yamlCancelview run detail',
    })

    // Cancel is there only while the run is running.
    await emit(stepFinalized(0, 0, { status: 'passed' }), testFinished(0, 'passed'), runFinished())
    expect(header().querySelectorAll('button')).toHaveLength(0)
    expect(header().textContent).toBe('a runtests/a.yamlview run detail')
  })
})

const REFUSAL = 'This run belongs to another agent-qa process (pid 4242). Stop it there with Ctrl+C.'
const ORPHAN = 'The process running this run (pid 4242) ended before it finished.'
const CANCELLED_BEFORE_START = 'Run cancelled before it started.'
const CANCEL_TOAST = { id: `cancel-${RUN_ID}` }

async function pressCancel(): Promise<void> {
  const button = qa('button').find((one) => one.textContent === 'Cancel')
  if (button === undefined) throw new Error('the Cancel button does not exist')
  await act(async () => { (button as HTMLButtonElement).click() })
  await flush()
  await flush()
}

async function clickCancel(): Promise<void> {
  await mount()
  await open()
  await emit(runStarted(), testStarted(0, 'the member', 1), stepStarted())
  await pressCancel()
}

describe('the sentences in the cancel toasts', () => {
  it("the refusal toast shows the route's sentence", async () => {
    cancelRunMock.mockRejectedValueOnce(
      new ApiError(409, 'Conflict', { error: REFUSAL, reason: 'owned-by-live-process', ownerPid: 4242 }),
    )
    await clickCancel()
    expect(cancelRunMock).toHaveBeenCalledWith(RUN_ID)
    expect(vi.mocked(toast.error).mock.calls).toEqual([[REFUSAL, CANCEL_TOAST]])
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled()

    vi.mocked(toast.error).mockClear()
    cancelRunMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await clickCancel()
    expect(vi.mocked(toast.error).mock.calls).toEqual([['Failed to cancel run', CANCEL_TOAST]])
  })

  it("an orphan answer's toast shows its sentence", async () => {
    cancelRunMock.mockResolvedValueOnce({ cancelled: false, message: ORPHAN })
    await clickCancel()
    expect(vi.mocked(toast.info).mock.calls).toEqual([[ORPHAN, CANCEL_TOAST]])

    vi.mocked(toast.info).mockClear()
    cancelRunMock.mockResolvedValueOnce({ outcome: 'cancelled', message: CANCELLED_BEFORE_START })
    await clickCancel()
    expect(vi.mocked(toast.success).mock.calls).toEqual([[CANCELLED_BEFORE_START, CANCEL_TOAST]])
    expect(vi.mocked(toast.info)).not.toHaveBeenCalled()
    expect(vi.mocked(toast.error)).not.toHaveBeenCalled()
  })
})

describe('the kind and id of each cancel toast', () => {
  it('an orphan answer shows its sentence as an info toast, never success', async () => {
    cancelRunMock.mockResolvedValueOnce({ cancelled: false, message: ORPHAN })
    await clickCancel()
    expect(vi.mocked(toast.info).mock.calls).toEqual([[ORPHAN, CANCEL_TOAST]])
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled()
    expect(vi.mocked(toast.error)).not.toHaveBeenCalled()

    vi.mocked(toast.info).mockClear()
    cancelRunMock.mockResolvedValueOnce({ outcome: 'cancelled', message: CANCELLED_BEFORE_START })
    await clickCancel()
    expect(vi.mocked(toast.success).mock.calls).toEqual([[CANCELLED_BEFORE_START, CANCEL_TOAST]])
    expect(vi.mocked(toast.info)).not.toHaveBeenCalled()
  })

  it("only the 409 refusal shows the route's sentence; any other error reads Failed to cancel run", async () => {
    cancelRunMock.mockRejectedValueOnce(
      new ApiError(409, 'Conflict', { error: REFUSAL, reason: 'owned-by-live-process', ownerPid: 4242 }),
    )
    await clickCancel()
    expect(vi.mocked(toast.error).mock.calls).toEqual([[REFUSAL, CANCEL_TOAST]])

    const others: unknown[] = [
      new ApiError(404, 'Not Found', { error: 'Run not found or not cancellable' }),
      new ApiError(500, 'Internal Server Error', { error: 'SQLITE_BUSY: database is locked' }),
      new TypeError('Failed to fetch'),
    ]
    for (const error of others) {
      vi.mocked(toast.error).mockClear()
      cancelRunMock.mockRejectedValueOnce(error)
      await clickCancel()
      expect(vi.mocked(toast.error).mock.calls, String(error)).toEqual([['Failed to cancel run', CANCEL_TOAST]])
    }
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled()
    expect(vi.mocked(toast.info)).not.toHaveBeenCalled()
  })

  it('repeated cancel toasts for one run share one id', async () => {
    const refusal = () =>
      new ApiError(409, 'Conflict', { error: REFUSAL, reason: 'owned-by-live-process', ownerPid: 4242 })
    cancelRunMock.mockRejectedValueOnce(refusal()).mockRejectedValueOnce(refusal())
    await clickCancel()
    await pressCancel()
    expect(cancelRunMock).toHaveBeenCalledTimes(2)
    expect(vi.mocked(toast.error).mock.calls).toEqual([
      [REFUSAL, CANCEL_TOAST],
      [REFUSAL, CANCEL_TOAST],
    ])
  })
})

const faviconHref = (): string | null =>
  document.querySelector('link[rel="icon"][type="image/svg+xml"]')?.getAttribute('href') ?? null

describe('the cancel answers on the live-run page', () => {
  it("the live-run page shows a stop request as an info toast and keeps the run's status", async () => {
    cancelRunMock.mockResolvedValueOnce({ outcome: 'stop-requested', message: STOP_REQUESTED })
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1), stepStarted())
    const runningIcon = faviconHref()
    expect(runningIcon).toBe(getRunStatusFaviconHref('running'))
    await pressCancel()

    expect(vi.mocked(toast.info).mock.calls).toEqual([[STOP_REQUESTED, CANCEL_TOAST]])
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled()
    expect(vi.mocked(toast.error)).not.toHaveBeenCalled()
    expect({
      icon: faviconHref(),
      cancelButton: qa('button').some((one) => one.textContent === 'Cancel'),
      terminalBand: q('[data-terminal-state]'),
      navigated: navigateMock.mock.calls.length,
    }).toEqual({ icon: runningIcon, cancelButton: true, terminalBand: null, navigated: 0 })

    await emit(testFinished(0, 'cancelled'), verdict('cancelled'))
    expect(navigateMock.mock.calls).toEqual([
      [`/runs/${RUN_ID}`, { replace: true, state: { arrivedOnVerdict: 'cancelled' } }],
    ])
    expect(faviconHref()).toBe(getRunStatusFaviconHref('cancelled'))
  })

  it("the live-run page shows a pending run's cancel as a success toast with the route's sentence", async () => {
    cancelRunMock.mockResolvedValueOnce({ outcome: 'cancelled', message: CANCELLED_BEFORE_START })
    await clickCancel()
    expect(vi.mocked(toast.success).mock.calls).toEqual([[CANCELLED_BEFORE_START, CANCEL_TOAST]])
    expect(vi.mocked(toast.info)).not.toHaveBeenCalled()
    expect(vi.mocked(toast.error)).not.toHaveBeenCalled()
  })

  it("the live-run page shows a finished run's answer as an info toast", async () => {
    const finished = 'This run already finished: passed.'
    cancelRunMock.mockResolvedValueOnce({ outcome: 'finished', status: 'passed', message: finished })
    await clickCancel()
    expect(vi.mocked(toast.info).mock.calls).toEqual([[finished, CANCEL_TOAST]])
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled()
    expect(vi.mocked(toast.error)).not.toHaveBeenCalled()
  })

  it('the live-run page reads an answer with no sentence as a failed cancel, never a cancel', async () => {
    cancelRunMock.mockResolvedValueOnce({ cancelled: true })
    await clickCancel()
    expect(vi.mocked(toast.error).mock.calls).toEqual([['Failed to cancel run', CANCEL_TOAST]])
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled()
    expect(vi.mocked(toast.info)).not.toHaveBeenCalled()
  })

  it("a 409 not-stoppable answer shows the route's sentence as an error toast", async () => {
    cancelRunMock.mockRejectedValueOnce(
      new ApiError(409, 'Conflict', { error: NOT_STOPPABLE, reason: 'not-stoppable-here' }),
    )
    await clickCancel()
    expect(vi.mocked(toast.error).mock.calls).toEqual([[NOT_STOPPABLE, CANCEL_TOAST]])
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled()
    expect(vi.mocked(toast.info)).not.toHaveBeenCalled()
  })
})

describe('a stream that carried no step is never a blank pane', () => {
  it('says `waiting for the first step` while live and `did not run` once the member settles', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member'))

    expect(q('[data-steps-empty]')?.textContent).toBe(STEPS_EMPTY_TEXT())
    expect(STEPS_EMPTY_TEXT()).toBe('waiting for the first step')

    await emit(testFinished(0, 'failed'))

    expect(q('[data-steps-empty]')).toBeNull()
    expect(q('[data-member-note]')?.textContent).toBe(DID_NOT_RUN_NOTE)
    expect(stepsPane().textContent).not.toContain(STEPS_EMPTY_TEXT())
  })
})

describe('the page ends where the run ends, and MOVES the viewer with it', () => {
  // Navigates on the verdict envelope with `replace`, so Back never lands on a dead live page.
  it('navigates to run detail on the FIRST verdict, replacing history and naming the verdict word', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1), stepStarted())
    expect(navigateMock, 'a running run goes nowhere').not.toHaveBeenCalled()
    expect(q('[data-terminal-state]'), 'and shows no terminal band').toBeNull()

    await emit(stepFinalized(0, 0, { status: 'passed' }), testFinished(0, 'passed'), verdict('passed'))

    expect(navigateMock).toHaveBeenCalledTimes(1)
    expect(navigateMock).toHaveBeenCalledWith(
      `/runs/${RUN_ID}`,
      { replace: true, state: { arrivedOnVerdict: 'passed' } },
    )
    // The terminal band is absent at navigation, or the page would say stay put while moving away.
    expect(q('[data-terminal-state]')).toBeNull()
  })

  it('a second verdict and a following `runFinished` add no second navigation', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1))
    await emit(verdict('passed'))
    expect(navigateMock).toHaveBeenCalledTimes(1)

    // The reducer keeps the first verdict, so an effect keyed on it cannot fire twice.
    await emit(verdict('failed'), runFinished())
    await advance(30_000)

    expect(navigateMock, 'one run, one arrival').toHaveBeenCalledTimes(1)
    expect(sources(), 'and no reconnect behind it').toHaveLength(1)
    expect(classifyRunStreamCloseMock).not.toHaveBeenCalled()
  })

  // The terminal band is the fallback for a run that ended without declaring a verdict.
  it('a `runFinished` with NO verdict renders the terminal band, links run detail, and goes nowhere', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1), stepStarted())
    expect(sources()).toHaveLength(1)

    await emit(stepFinalized(0, 0, { status: 'passed' }), testFinished(0, 'passed'), runFinished())

    expect(q('[data-terminal-state]')).not.toBeNull()
    expect(document.body.textContent).toContain('run ended')
    expect(previewState()).toBe('run-ended')
    expect(q('[data-live-embed]')).toBeNull()
    expect(q('[data-run-detail-link]')?.getAttribute('href')).toBe(`/runs/${RUN_ID}`)
    // Liveness is a claim about a channel; a finished run has none to make.
    expect(q('[data-liveness]')).toBeNull()

    await advance(30_000)

    expect(sources()).toHaveLength(1)
    expect(
      navigateMock,
      'with no verdict there is nothing to move the viewer TO the record about — the band '
      + 'says so and the link offers it',
    ).not.toHaveBeenCalled()
    expect(observedPath).toBe(`/runs/${RUN_ID}/live`)
    expect(classifyRunStreamCloseMock).not.toHaveBeenCalled()
  })

  // An `unknown_run` close after envelopes is an elapsed retention window, so the band shows.
  it('a close classified past the end (`unknown_run` with envelopes already seen) bands rather than navigates', async () => {
    classifyRunStreamCloseMock.mockResolvedValue({ kind: 'unknown_run' })
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1))

    await fail(CLOSED)

    expect(q('[data-run-over]')?.textContent?.trim()).toBe('this run is over — view run detail')
    expect(q('[data-run-detail-link]')?.getAttribute('href')).toBe(`/runs/${RUN_ID}`)
    expect(navigateMock, 'a page that never saw a verdict has no verdict to move on').not.toHaveBeenCalled()
    expect(observedPath).toBe(`/runs/${RUN_ID}/live`)
  })

  it('the rows are frozen: an envelope after `runFinished` changes no status', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1), stepStarted(), stepFinalized(0, 0, { status: 'passed' }))
    await emit(verdict('passed'), runFinished())

    await emit(stepStarted(0, 0, 'a late start'))

    expect(q('[data-live-pane="steps"] li')?.getAttribute('data-step-status')).toBe('passed')
  })
})

describe('the preview is one embed or an honest sentence', () => {
  // The steps pane is named by role, because its position differs between hosts.
  const DIRECTION_WORDS = /\b(?:below|beneath|above|left|right)\b/u

  // A first mint answers `none` before the member's browser is up, so its lifecycle decides.
  it('a member that FINISHES WITHOUT EVER STARTING A STEP gets the did-not-run sentence, not motion for the rest of the run', async () => {
    fetchLiveUrlMock.mockResolvedValue({
      liveUrl: 'http://x/live/r1#v2.a.b',
      expiresAt: BASE_TIME + TTL_MS,
      handle: 0,
      stream: { kind: 'none' },
    })
    await mount()
    await open()
    // With no other member running, the watch holds on member 0, the member this cell is about.
    await emit(runStarted([0, 1]), testFinished(0, 'skipped'))

    const at0 = previewState()
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await advance(NO_STREAM_RETRY_MS)
    }

    expect({
      at0,
      after: previewState(),
      text: q('[data-preview-state] p')?.textContent,
      reason: q('[data-preview-reason]')?.getAttribute('data-preview-reason'),
      label: q('[data-preview-reason-label]'),
      memberNote: q('[data-member-note]') !== null,
      iframes: qa('iframe').length,
    }).toEqual({
      at0: 'waiting',
      after: 'no-stream',
      text: NO_STREAM_TEXT(),
      reason: 'declared',
      label: null,
      memberNote: true,
      iframes: 0,
    })
  })

  it('a handle with no member row at all is bounded, and says it gave up rather than that there is nothing', async () => {
    fetchLiveUrlMock.mockResolvedValue({
      liveUrl: 'http://x/live/r1#v2.a.b',
      expiresAt: BASE_TIME + TTL_MS,
      handle: 0,
      stream: { kind: 'none' },
    })
    await mount()
    await open()
    // The roster comes first so the first-roster rule watches handle 0; member 1 then takes it.
    await emit(runStarted([0, 1]))

    const at0 = previewState()
    for (let attempt = 0; attempt < WAITING_ATTEMPT_LIMIT; attempt += 1) {
      await advance(NO_STREAM_RETRY_MS)
    }
    const afterCap = previewState()
    const textAfterCap = q('[data-preview-state] p')?.textContent
    const reasonAfterCap = q('[data-preview-reason]')?.getAttribute('data-preview-reason')
    const labelAfterCap = q('[data-preview-reason-label]')?.textContent
    const callsAfterCap = fetchLiveUrlMock.mock.calls.length

    await emit(testStarted(1, 'the live member', 1))

    expect(WAITING_GAVE_UP_TEXT()).not.toBe(NO_STREAM_TEXT())
    expect({
      at0,
      afterCap,
      textAfterCap,
      reasonAfterCap,
      labelAfterCap,
      callsAfterCap,
      afterSwitch: previewState(),
      callsAfterSwitch: fetchLiveUrlMock.mock.calls.length,
      lastCall: fetchLiveUrlMock.mock.calls.at(-1),
    }).toEqual({
      at0: 'waiting',
      afterCap: 'no-stream',
      textAfterCap: WAITING_GAVE_UP_TEXT(),
      reasonAfterCap: 'gave-up',
      labelAfterCap: WAITING_GAVE_UP_LABEL(),
      callsAfterCap: WAITING_ATTEMPT_LIMIT,
      afterSwitch: 'waiting',
      callsAfterSwitch: WAITING_ATTEMPT_LIMIT + 1,
      lastCall: [RUN_ID, 1],
    })
  })

  // Each road back into `waiting` after the cap is one cell, reading the same triple each render.
  const noneAnswer = () => ({
    liveUrl: 'http://x/live/r1#v2.a.b',
    expiresAt: Date.now() + TTL_MS,
    handle: 0,
    stream: { kind: 'none' as const },
  })
  const settled = () => ({
    state: previewState(),
    text: q('[data-preview-state] p')?.textContent,
    calls: fetchLiveUrlMock.mock.calls.length,
  })
  const gaveUp = { state: 'no-stream', text: WAITING_GAVE_UP_TEXT(), calls: WAITING_ATTEMPT_LIMIT }

  it('(A) after the cap, a tab returning to view re-mints NOTHING — twice', async () => {
    fetchLiveUrlMock.mockImplementation(async () => noneAnswer())
    await mount()
    await open()
    await emit(runStarted([0, 1]), testStarted(0, 'the live member', 1))
    for (let attempt = 0; attempt < WAITING_ATTEMPT_LIMIT; attempt += 1) {
      await advance(NO_STREAM_RETRY_MS)
    }
    const afterCap = settled()

    await advance(TTL_MS)
    await flipVisible()
    await advance(NO_STREAM_RETRY_MS)
    const afterFirstFlip = settled()

    await advance(TTL_MS)
    await flipVisible()
    await advance(NO_STREAM_RETRY_MS)
    const afterSecondFlip = settled()

    expect({ afterCap, afterFirstFlip, afterSecondFlip }).toEqual({
      afterCap: gaveUp,
      afterFirstFlip: gaveUp,
      afterSecondFlip: gaveUp,
    })
  })

  it('(B) a 24th mint that lands AFTER the cap is discarded, not re-opened', async () => {
    let release: ((answer: ReturnType<typeof noneAnswer>) => void) | undefined
    let ordinal = 0
    fetchLiveUrlMock.mockImplementation(async () => {
      ordinal += 1
      if (ordinal === WAITING_ATTEMPT_LIMIT) {
        return new Promise<ReturnType<typeof noneAnswer>>((resolve) => { release = resolve })
      }
      return noneAnswer()
    })
    await mount()
    await open()
    await emit(runStarted([0, 1]), testStarted(0, 'the live member', 1))
    for (let attempt = 0; attempt < WAITING_ATTEMPT_LIMIT; attempt += 1) {
      await advance(NO_STREAM_RETRY_MS)
    }
    const afterCap = settled()
    expect(release, 'the 24th mint must still be in flight at the cap').toBeDefined()

    await act(async () => {
      release?.(noneAnswer())
      await Promise.resolve()
    })
    await flush()
    const afterRelease = settled()
    await advance(NO_STREAM_RETRY_MS)
    const afterRetryWindow = settled()

    expect({ afterCap, afterRelease, afterRetryWindow }).toEqual({
      afterCap: gaveUp,
      afterRelease: gaveUp,
      afterRetryWindow: gaveUp,
    })
  })

  it('(C) an outcome arriving after the cap does not swap the sentence behind a re-mint', async () => {
    fetchLiveUrlMock.mockImplementation(async () => noneAnswer())
    await mount()
    await open()
    await emit(runStarted([0, 1]), testStarted(0, 'the live member', 1))
    for (let attempt = 0; attempt < WAITING_ATTEMPT_LIMIT; attempt += 1) {
      await advance(NO_STREAM_RETRY_MS)
    }
    await emit(testFinished(0, 'skipped'))
    const afterOutcome = settled()

    await advance(TTL_MS)
    await flipVisible()
    await advance(NO_STREAM_RETRY_MS)
    const afterFlip = settled()

    await emit(heartbeat())
    const afterUnrelated = settled()

    expect({ afterOutcome, afterFlip, afterUnrelated }).toEqual({
      afterOutcome: gaveUp,
      afterFlip: gaveUp,
      afterUnrelated: gaveUp,
    })
  })

  it('(D) a retry answered slower than the interval is KEPT: a screencast on call 2 embeds, and the timer does not re-ask over it', async () => {
    let ordinal = 0
    fetchLiveUrlMock.mockImplementation(async () => {
      ordinal += 1
      if (ordinal === 2) {
        await new Promise((resolve) => { setTimeout(resolve, NO_STREAM_RETRY_MS + 1) })
        return {
          liveUrl: 'http://x/live/r1#v2.a.b',
          expiresAt: Date.now() + TTL_MS,
          handle: 0,
          stream: { kind: 'cdp-screencast' as const },
        }
      }
      return noneAnswer()
    })
    await mount()
    await open()
    await emit(runStarted([0, 1]), testStarted(0, 'the live member', 1))
    await advance(NO_STREAM_RETRY_MS)
    const whileSlow = settled()
    await advance(NO_STREAM_RETRY_MS)
    const atNextTick = settled()
    await advance(2)
    const afterAnswer = { ...settled(), iframes: qa('iframe').length }

    expect({ whileSlow, atNextTick, afterAnswer }).toEqual({
      whileSlow: { state: 'waiting', text: PREVIEW_LOADING_TEXT(), calls: 2 },
      atNextTick: { state: 'waiting', text: PREVIEW_LOADING_TEXT(), calls: 2 },
      afterAnswer: { state: 'loading', text: undefined, calls: 2, iframes: 1 },
    })
  })

  it('a `none` from a member whose browser is not up yet is a NOT-YET, and the pane keeps asking', async () => {
    fetchLiveUrlMock.mockResolvedValue({
      liveUrl: 'http://x/live/r1#v2.a.b',
      expiresAt: BASE_TIME + TTL_MS,
      handle: 0,
      stream: { kind: 'none' },
    })
    await mount()
    await open()
    await emit(runStarted([0]), testStarted(0, 'the member', 1))

    expect(previewState()).toBe('waiting')
    expect(q('[data-live-pane="preview"]')?.textContent).not.toContain(NO_STREAM_TEXT())
    expect(q('iframe')).toBeNull()
    expect(fetchLiveUrlMock).toHaveBeenCalledTimes(1)

    // THE POLL IS THE FIX. A pane that asked once would sit here for the whole run; the assertion
    // that matters is that the SECOND and THIRD questions get asked without anything prompting them.
    await advance(NO_STREAM_RETRY_MS)
    expect(fetchLiveUrlMock).toHaveBeenCalledTimes(2)
    await advance(NO_STREAM_RETRY_MS)
    expect(fetchLiveUrlMock).toHaveBeenCalledTimes(3)
    expect(previewState()).toBe('waiting')
    expect(q('iframe')).toBeNull()
  })

  it('a declared `none` — the member started and still has no stream — renders the sentence and no iframe', async () => {
    fetchLiveUrlMock.mockResolvedValue({
      liveUrl: 'http://x/live/r1#v2.a.b',
      expiresAt: BASE_TIME + TTL_MS,
      handle: 0,
      stream: { kind: 'none' },
    })
    await mount()
    await open()
    await emit(runStarted([0]), testStarted(0, 'the member', 1), stepStarted())

    // The browser is up and the handle declares nothing to stream: the absence gets its sentence.
    await advance(NO_STREAM_RETRY_MS)

    expect(previewState()).toBe('no-stream')
    expect(q('[data-live-pane="preview"]')?.textContent).toContain(NO_STREAM_TEXT())
    expect(q('[data-preview-reason]')?.getAttribute('data-preview-reason')).toBe('declared')
    expect(NO_STREAM_TEXT()).toContain('step list')
    expect(WAITING_GAVE_UP_TEXT()).toContain('step list')
    expect(NO_STREAM_TEXT()).not.toMatch(DIRECTION_WORDS)
    expect(WAITING_GAVE_UP_TEXT()).not.toMatch(DIRECTION_WORDS)
    expect(q('iframe')).toBeNull()

    // The sentence is terminal: no retry fires from `no-stream`.
    const settled = fetchLiveUrlMock.mock.calls.length
    await advance(NO_STREAM_RETRY_MS * 3)
    expect(fetchLiveUrlMock.mock.calls.length).toBe(settled)
    expect(previewState()).toBe('no-stream')
  })

  it('any non-none kind embeds identically — `mjpeg` is not a special case', async () => {
    fetchLiveUrlMock.mockResolvedValue({
      liveUrl: 'http://x/live/r1#v2.mjpeg',
      expiresAt: BASE_TIME + TTL_MS,
      handle: 0,
      stream: { kind: 'mjpeg' },
    })
    await mount()
    await open()

    expect(previewState()).toBe('loading')
    const frame = q('[data-live-embed]')
    expect(frame?.getAttribute('src')).toBe('http://x/live/r1?host=dashboard#v2.mjpeg')
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts')
  })

  it('a roster of more than one handle offers no picker, and the preview re-mints for the member that starts', async () => {
    await mount()
    await open()
    await emit(runStarted([0, 1]))

    expect(q('[data-handle-picker]')).toBeNull()
    expect(fetchLiveUrlMock.mock.calls.at(-1)).toEqual([RUN_ID, 0])

    await emit(testStarted(1))

    expect(q('[data-handle-picker]')).toBeNull()
    expect(fetchLiveUrlMock.mock.calls.at(-1)).toEqual([RUN_ID, 1])
  })

  it('a single-handle run shows no picker', async () => {
    await mount()
    await open()
    await emit(runStarted([0]))

    expect(q('[data-handle-picker]')).toBeNull()
    expect(previewState()).toBe('loading')
  })

  it('the mint is renewed silently at half its life and the frame swaps to the new url', async () => {
    await mount()
    await open()
    const first = q('[data-live-embed]')?.getAttribute('src')
    expect(fetchLiveUrlMock).toHaveBeenCalledTimes(1)

    await advance(TTL_MS / 2)

    expect(fetchLiveUrlMock).toHaveBeenCalledTimes(2)
    const second = q('[data-live-embed]')?.getAttribute('src')
    expect(second).not.toBe(first)
    expect(second).toBe(`http://x/live/${RUN_ID}?h=0&host=dashboard#v2.a.b.${String(BASE_TIME + TTL_MS / 2)}`)
    // Silent: nothing about the swap reaches the person watching.
    expect(previewState()).toBe('loading')
  })

  it('a refused mint names the door’s own word and shows no frame', async () => {
    fetchLiveUrlMock.mockRejectedValue(new Error('live_view_unavailable'))
    await mount()
    await open()

    expect(previewState()).toBe('unavailable')
    expect(q('[data-preview-error]')?.getAttribute('data-preview-error')).toBe('live_view_unavailable')
    expect(q('iframe')).toBeNull()
  })
})

describe('the preview follows the running member, and nobody picks a handle', () => {
  it('FOLLOWS-RUNNING-MEMBER: when member 0 finishes and member 1 starts, the preview mints for handle 1', async () => {
    await mount()
    await open()
    await emit(runStarted([0, 1]), testStarted(0, 'the first member', 1), stepStarted(0, 0))
    const whileFirstRuns = fetchLiveUrlMock.mock.calls.at(-1)

    await emit(testFinished(0, 'passed'))
    const betweenMembers = fetchLiveUrlMock.mock.calls.at(-1)

    await emit(testStarted(1, 'the second member', 1), stepStarted(1, 0))
    await flush()

    expect({
      whileFirstRuns,
      betweenMembers,
      afterSecondStarts: fetchLiveUrlMock.mock.calls.at(-1),
      memberEnded: previewState() === 'member-ended',
      embedsSecond: q('[data-live-embed]')?.getAttribute('src')?.includes('?h=1&') ?? false,
    }).toEqual({
      whileFirstRuns: [RUN_ID, 0],
      betweenMembers: [RUN_ID, 0],
      afterSecondStarts: [RUN_ID, 1],
      memberEnded: false,
      embedsSecond: true,
    })
  })

  it('NO-HANDLE-PICKER: a two-member suite with both members started shows no selector and no watching label', async () => {
    await mount()
    await open()
    await emit(runStarted([0, 1]), testStarted(0, 'the first member', 1), testStarted(1, 'the second member', 1))

    expect({
      pickers: qa('[data-handle-picker]').length,
      selects: qa('select').length,
      watchingLabels: qa('label').filter((label) => label.textContent?.trim() === 'watching').length,
      watchingWord: /\bwatching\b/iu.test(document.body.textContent ?? ''),
    }).toEqual({ pickers: 0, selects: 0, watchingLabels: 0, watchingWord: false })
  })
})

describe('the preview follows the running attempt', () => {
  // What the embed tells the page, posted from the window of the iframe on the page now.
  const report = async (data: Record<string, unknown>) => {
    const source = (q('[data-live-embed]') as HTMLIFrameElement | null)?.contentWindow ?? null
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { data, source }))
      await Promise.resolve()
    })
  }
  const frame = () =>
    report({ event: 'frame', ts: Date.now(), kind: 'cdp-screencast', width: 800, height: 600 })
  const embedded = () => q('[data-live-embed]')?.getAttribute('src')?.match(/\?h=(\d+)&/u)?.[1]

  it('a retried test: the preview follows the running attempt from its first step', async () => {
    await mount()
    await open()
    await emit(runStarted([0]), testStarted(0, 'pay', 1, ['pay']), stepStarted(0, 0, 'pay'))
    await frame()
    const firstAttempt = previewState()
    await emit(
      stepFinalized(0, 0, { status: 'failed' }),
      retryScheduled(0, 1, { previous: { outcome: 'failed', durationMs: 10 } }),
    )
    // The fresh attempt registers a new capture, which ends the stream the embed was watching.
    await report({ event: 'ended', reason: 'handleFinished' })
    const mints = fetchLiveUrlMock.mock.calls.length

    await emit(stepStarted(0, 0, 'pay'))
    await flush()
    await report({ event: 'ready', kind: 'cdp-screencast' })
    await frame()

    expect({
      firstAttempt,
      mintsAtNewAttempt: fetchLiveUrlMock.mock.calls.slice(mints),
      embedded: embedded(),
      state: previewState(),
    }).toEqual({
      firstAttempt: 'live',
      mintsAtNewAttempt: [[RUN_ID, 0]],
      embedded: '0',
      state: 'live',
    })
  })

  it('a rerun suite: the preview follows the running attempt from its first member', async () => {
    const failedPay = { failedTestIndex: 1, failedTestName: 'pay' }
    await mount()
    await open()
    await emit(
      runStarted([0, 1]),
      suiteMemberStarted(0, 'sign in', 1),
      stepStarted(0, 0, 'sign in'),
    )
    await frame()
    await emit(stepFinalized(0, 0, { status: 'passed' }), testFinished(0, 'passed'))
    await report({ event: 'ended', reason: 'handleFinished' })
    await emit(suiteMemberStarted(1, 'pay', 1), stepStarted(1, 0, 'pay'))
    await flush()
    await frame()
    await emit(stepFinalized(1, 0, { status: 'failed' }), testFinished(1, 'failed'))
    await report({ event: 'ended', reason: 'handleFinished' })
    const memberFinished = { state: previewState(), lastMint: fetchLiveUrlMock.mock.calls.at(-1) }

    await emit(
      retryScheduled(0, 1, { ...failedPay, previous: { outcome: 'passed' } }),
      retryScheduled(1, 1, { ...failedPay, previous: { outcome: 'failed' } }),
      suiteMemberStarted(0, 'sign in', 1),
      stepStarted(0, 0, 'sign in'),
    )
    await flush()
    await report({ event: 'ready', kind: 'cdp-screencast' })
    await frame()

    expect({
      memberFinished,
      lastMint: fetchLiveUrlMock.mock.calls.at(-1),
      embedded: embedded(),
      state: previewState(),
    }).toEqual({
      memberFinished: { state: 'member-ended', lastMint: [RUN_ID, 1] },
      lastMint: [RUN_ID, 0],
      embedded: '0',
      state: 'live',
    })
  })
})

describe('the wordless close is classified, never guessed', () => {
  it('a replay floor re-attaches at the floor and says what it cost', async () => {
    classifyRunStreamCloseMock.mockResolvedValue({ kind: 'replay_floor', earliestAvailableSeq: 40 })
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1), heartbeat(), envelope('heartbeat', {}, 12))
    expect(sources()).toHaveLength(1)

    await fail(CLOSED)

    expect(classifyRunStreamCloseMock).toHaveBeenCalledWith(RUN_ID, { lastEventId: 12 })
    expect(sources()).toHaveLength(2)
    expect(latest().url).toBe(`/api/run-stream/${RUN_ID}?lastEventId=39`)
    expect(q('[data-gap-marker]')?.textContent?.trim()).toBe('27 events missed (seq 13–39) — see run detail')
  })

  it('an unknown run stops retrying and routes to the durable record', async () => {
    classifyRunStreamCloseMock.mockResolvedValue({ kind: 'unknown_run' })
    await mount()
    await open()
    await emit(runStarted())

    await fail(CLOSED)

    expect(q('[data-run-over]')?.textContent?.trim()).toBe('this run is over — view run detail')
    expect(sources()).toHaveLength(1)

    await advance(30_000)
    expect(sources()).toHaveLength(1)
    expect(classifyRunStreamCloseMock).toHaveBeenCalledTimes(1)
  })

  it('a plain reattach resumes at the last seq seen, and never below it', async () => {
    classifyRunStreamCloseMock.mockResolvedValue({ kind: 'reattach' })
    await mount()
    await open()
    // The out-of-order delivery: seq 12 arrives, then seq 5. The resume point is the HIGHEST seq
    // seen, because re-delivery is idempotent here and skipping past a gap is not.
    await emit(runStarted(), envelope('heartbeat', {}, 12), envelope('heartbeat', {}, 5))

    await fail(CLOSED)

    expect(sources()).toHaveLength(2)
    expect(latest().url).toBe(`/api/run-stream/${RUN_ID}?lastEventId=12`)
    expect(q('[data-gap-marker]')).toBeNull()
  })

  it('the first attach carries no resume point at all', async () => {
    await mount()
    expect(latest().url).toBe(`/api/run-stream/${RUN_ID}`)
  })
})

describe('the bus is the truth on this page', () => {
  it('a run row the door cannot answer for is a notice, never a blocker', async () => {
    fetchRunMock.mockRejectedValue(new Error('500'))
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1), stepStarted())

    expect(qa('[data-live-pane]')).toHaveLength(2)
    expect(q('[data-run-meta-unavailable]')).not.toBeNull()
    expect(q('[data-live-pane="steps"] li')?.getAttribute('data-step-status')).toBe('running')
    expect(previewState()).toBe('loading')
  })

  it('a run warning is reduced to a code and a message', async () => {
    await mount()
    await open()
    await emit(runStarted(), envelope('runWarning', { code: 'w1', message: 'a warning', context: { secret: SENTINEL_REASONING } }))

    expect(q('[data-run-notice="w1"]')?.textContent).toBe('a warning')
    expect(document.documentElement.outerHTML).not.toContain(SENTINEL_REASONING)
  })
})

describe('the live header says which rung served this run, from the evidence', () => {
  const FLOOR = { schemaVersion: 2, rung: 'static-floor', reason: 'native-runtime-unavailable' } as const
  const TOP = { schemaVersion: 2, rung: 'memidex' } as const
  const BOOTSTRAP = { schemaVersion: 2, rung: 'bundle-scan', reason: 'index-not-built' } as const

  it('paints NOTHING before a frame has carried a rung — "not yet known" is the absent element', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1), stepStarted(), stepFinalized(0, 0, { status: 'passed' }))

    expect(q('[data-rung-banner]')).toBeNull()
    expect(qa('[data-rung]')).toHaveLength(0)
    expect(q('[data-run-meta-strip]')).toBeNull()
  })

  it('paints NO strip at all on a healthy run — the top rung is not a sentence', async () => {
    // `memidex` has no sentence, so container and banner share one predicate and never open empty.
    await mount()
    await open()
    await emit(
      runStarted(),
      testStarted(0, 'the member', 1),
      stepStarted(),
      stepFinalized(0, 0, { status: 'passed', retrievalRung: TOP }),
    )

    expect(q('[data-run-meta-strip]')).toBeNull()
    expect(q('[data-rung-banner]')).toBeNull()
    expect(qa('[data-live-pane]')).toHaveLength(2)
  })

  it('opens the strip for a gap beside a memidex rung, and paints no banner in it', async () => {
    // The other half of the same predicate: the strip still opens for anything that DOES have a
    // sentence. A healthy rung standing beside a gap marker neither suppresses the strip nor
    // paints a banner of its own.
    classifyRunStreamCloseMock.mockResolvedValue({ kind: 'replay_floor', earliestAvailableSeq: 40 })
    await mount()
    await open()
    await emit(
      runStarted(),
      testStarted(0, 'the member', 1),
      stepStarted(),
      stepFinalized(0, 0, { status: 'passed', retrievalRung: TOP }),
      envelope('heartbeat', {}, 12),
    )

    await fail(CLOSED)

    expect(q('[data-run-meta-strip]')).not.toBeNull()
    expect(q('[data-gap-marker]')).not.toBeNull()
    expect(q('[data-rung-banner]')).toBeNull()
  })

  it('paints the same sentence run detail paints, in the meta strip, once a frame carries the rung', async () => {
    await mount()
    await open()
    await emit(
      runStarted(),
      testStarted(0, 'the member', 1),
      stepStarted(),
      stepFinalized(0, 0, { status: 'passed', retrievalRung: FLOOR }),
    )

    const banner = q('[data-rung-banner]')
    expect(banner).not.toBeNull()
    expect(banner?.tagName).toBe('P')
    expect(banner?.getAttribute('data-rung')).toBe('static-floor')
    expect(banner?.getAttribute('data-rung-reason')).toBe('native-runtime-unavailable')
    expect(banner?.getAttribute('data-retrieval-class')).toBe('semantic-search-unavailable')
    expect(banner?.textContent).toBe(
      "This run's knowledge retrieval used the lightweight static-floor embeddings instead of the full model — native ONNX runtime unavailable. To check the store's health now, run agent-qa doctor. It reports current health and doesn't change what this run recorded.",
    )
    // The banner joins the header's existing second line, never a third pane.
    expect(banner?.parentElement?.className).toContain('flex-wrap')
    expect(qa('[data-live-pane]')).toHaveLength(2)
  })

  it('LIVE-STRIP-INFO-ABSENT: a run recorded on a fresh index opens no strip and paints no banner', async () => {
    // A fresh store's bootstrap is information; the container and banner share `rungBannerText`.
    await mount()
    await open()
    await emit(
      runStarted(),
      testStarted(0, 'the member', 1),
      stepStarted(),
      stepFinalized(0, 0, { status: 'passed', retrievalRung: BOOTSTRAP }),
    )

    expect(q('[data-rung-banner]')).toBeNull()
    expect(q('[data-run-meta-strip]')).toBeNull()
    expect(qa('[data-rung]')).toHaveLength(0)
    expect(qa('[data-live-pane]')).toHaveLength(2)
  })

  it('opens the strip for a rung even when nothing else in it has anything to say', async () => {
    // The strip is conditional. A rung arriving on a healthy, ungapped, still-running stream must
    // open it on its own, or the banner would be reachable only by coincidence.
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1), stepStarted())
    expect(q('[data-rung-banner]')).toBeNull()

    await emit(stepFinalized(0, 0, { status: 'passed', retrievalRung: FLOOR }))
    expect(q('[data-run-meta-strip]')).not.toBeNull()
    expect(q('[data-rung-banner]')).not.toBeNull()
    expect(q('[data-gap-marker]')).toBeNull()
    expect(q('[data-run-over]')).toBeNull()
  })
})

// A controllable ResizeObserver, as in run-detail.feedback.test.tsx: it records what each observer
// watches and reports a width only when a cell asks, so an observer never called back is the
// unmeasured page.
class StubResizeObserver {
  static live = new Set<StubResizeObserver>()
  readonly targets = new Set<Element>()
  constructor(readonly callback: ResizeObserverCallback) { StubResizeObserver.live.add(this) }
  observe(target: Element): void { this.targets.add(target) }
  unobserve(target: Element): void { this.targets.delete(target) }
  disconnect(): void {
    this.targets.clear()
    StubResizeObserver.live.delete(this)
  }
}

describe('below 768 px the page stacks with the preview on top', () => {
  const group = (): Element => {
    const found = q('[data-resizable-group]')
    if (found === null) throw new Error('the panel group does not exist')
    return found
  }
  const paneOrder = () => qa('[data-live-pane]').map((pane) => pane.getAttribute('data-live-pane'))
  const panelIds = () => qa('[data-resizable-panel]').map((panel) => panel.getAttribute('data-panel-id'))

  async function resizePage(width: number): Promise<void> {
    const root = group().parentElement
    const watching = [...StubResizeObserver.live].filter((observer) => root !== null && observer.targets.has(root))
    expect(watching, 'the page root is not observed').not.toHaveLength(0)
    const entry = {
      target: root,
      contentRect: { width, height: 900 },
      contentBoxSize: [{ inlineSize: width, blockSize: 900 }],
      borderBoxSize: [{ inlineSize: width, blockSize: 900 }],
      devicePixelContentBoxSize: [],
    } as unknown as ResizeObserverEntry
    await act(async () => {
      for (const observer of watching) observer.callback([entry], observer as unknown as ResizeObserver)
    })
    await flush()
  }

  beforeEach(() => {
    StubResizeObserver.live.clear()
    vi.stubGlobal('ResizeObserver', StubResizeObserver)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('STACKS-BELOW-768-PREVIEW-FIRST: at 400 px the group is vertical and the preview comes first; at 1280 px it is horizontal with the steps first', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1))

    await resizePage(400)
    const stacked = { orientation: group().getAttribute('data-orientation'), panes: paneOrder(), ids: panelIds() }

    await resizePage(1280)
    const docked = { orientation: group().getAttribute('data-orientation'), panes: paneOrder(), ids: panelIds() }

    expect({ stacked, docked }).toEqual({
      stacked: { orientation: 'vertical', panes: ['preview', 'steps'], ids: ['live-preview-stacked', 'live-steps-stacked'] },
      docked: { orientation: 'horizontal', panes: ['steps', 'preview'], ids: ['live-steps', 'live-preview'] },
    })
  })

  it('GROUP-KEY-STABLE: crossing the breakpoint keeps the same Group node and the same step list, and does not re-mint the preview', async () => {
    await mount()
    await open()
    await emit(runStarted(), testStarted(0, 'the member', 1))

    const groupBefore = group()
    const stepsBefore = stepsPane()
    const mintsBefore = fetchLiveUrlMock.mock.calls.length
    await resizePage(400)
    const flippedTo = group().getAttribute('data-orientation')
    await resizePage(1280)

    expect({
      flippedTo,
      backTo: group().getAttribute('data-orientation'),
      sameGroup: group() === groupBefore,
      sameSteps: stepsPane() === stepsBefore,
      mints: fetchLiveUrlMock.mock.calls.length - mintsBefore,
    }).toEqual({ flippedTo: 'vertical', backTo: 'horizontal', sameGroup: true, sameSteps: true, mints: 0 })
  })

  it('keeps the attempts block first in the steps pane when the page stacks', async () => {
    await mount()
    await open()
    await emit(
      runStarted([0]),
      testStarted(0, 'pay', 1),
      testFinished(0, 'failed'),
      retryScheduled(0, 1, { previous: { outcome: 'failed' } }),
    )

    await resizePage(400)
    expect(group().getAttribute('data-orientation')).toBe('vertical')
    expect(stepsPane().firstElementChild).toBe(q('[data-attempts-block]'))
    await resizePage(1280)
    expect(stepsPane().firstElementChild).toBe(q('[data-attempts-block]'))
  })

  it('TWO-PANES-BOTH-LAYOUTS: exactly two [data-live-pane] docked, stacked and unmeasured', async () => {
    await mount()
    const unmeasured = { orientation: group().getAttribute('data-orientation'), panes: qa('[data-live-pane]').length }
    await resizePage(400)
    const stacked = { orientation: group().getAttribute('data-orientation'), panes: qa('[data-live-pane]').length }
    await resizePage(1280)
    const docked = { orientation: group().getAttribute('data-orientation'), panes: qa('[data-live-pane]').length }

    expect({ unmeasured, stacked, docked }).toEqual({
      unmeasured: { orientation: 'horizontal', panes: 2 },
      stacked: { orientation: 'vertical', panes: 2 },
      docked: { orientation: 'horizontal', panes: 2 },
    })
  })
})

describe('the live page keeps every attempt it has seen', () => {
  const REASON = 'Step 2/2: the total did not read 12.00'

  const classesOf = (element: Element) => element.className.split(/\s+/)
  const glyphName = (svg: Element): string => {
    const names = Object.keys(LIVE_STEP_GLYPHS) as (keyof typeof LIVE_STEP_GLYPHS)[]
    const name = names.find((key) => {
      const holder = document.createElement('div')
      holder.innerHTML = renderToStaticMarkup(createElement(LIVE_STEP_GLYPHS[key]))
      return holder.querySelector('svg')?.innerHTML === svg.innerHTML
    })
    return `glyph: ${name ?? 'unknown'}`
  }
  // The trigger's value in order: the glyph, the label, the hidden word, "Latest".
  const valueParts = (element: Element) =>
    [...(element.querySelector('[data-slot="select-value"]')?.children ?? [])].map((child) =>
      child.tagName.toLowerCase() === 'svg' ? glyphName(child) : (child.textContent ?? ''),
    )
  // A row starts with the check of the selected row, so its own parts are in its last span.
  const rowParts = (row: Element): (string | string[])[] =>
    [...(row.querySelector(':scope > span:last-child')?.children ?? [])].map((child) =>
      child.tagName.toLowerCase() === 'svg'
        ? glyphName(child)
        : child.classList.contains('ml-auto')
          ? [...child.children].map((part) => part.textContent ?? '')
          : (child.textContent ?? ''),
    )
  // What an attempts block holds, in order.
  const blockParts = (block: Element) =>
    [...block.children].map((child) =>
      child.hasAttribute('title')
        ? `name: ${child.textContent ?? ''}`
        : child.hasAttribute('data-attempt-switcher')
          ? 'picker'
          : child.getAttribute('role') === 'status'
            ? `announcement: ${child.textContent ?? ''}`
            : child.outerHTML,
    )

  const trigger = (handle = 0): HTMLElement => {
    const found = q(`[data-attempt-switcher="${String(handle)}"]`)
    if (!(found instanceof HTMLElement)) throw new Error(`no picker for unit ${String(handle)}`)
    return found
  }
  const triggerFacts = (handle = 0) => {
    const element = trigger(handle)
    return {
      selected: element.getAttribute('data-attempt-selected'),
      outcome: element.getAttribute('data-attempt-outcome'),
      earlier: element.hasAttribute('data-attempt-earlier'),
      value: valueParts(element),
    }
  }
  const press = async (target: HTMLElement, key: string) => {
    await act(async () => {
      target.focus()
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    await flush()
  }
  // Rows exist only while the list is open, in a portal under the body.
  const openRows = async (handle = 0): Promise<HTMLElement[]> => {
    await press(trigger(handle), 'Enter')
    return [...document.body.querySelectorAll<HTMLElement>('[role="option"]')]
  }
  // Each row of the open list, top first, then the list closed again.
  const listRows = async (handle = 0) => {
    const rows = await openRows(handle)
    const facts = rows.map((row) => ({
      attempt: row.getAttribute('data-attempt'),
      checked: row.getAttribute('data-state') === 'checked',
      parts: rowParts(row),
    }))
    const first = rows[0]
    if (first !== undefined) await press(first, 'Escape')
    return facts
  }
  const pickFrom = async (number: number, handle = 0) => {
    const row = (await openRows(handle)).find(
      (option) => option.getAttribute('data-attempt') === String(number),
    )
    if (row === undefined) throw new Error(`no row for attempt ${String(number)}`)
    await press(row, 'Enter')
  }
  const rowStatuses = () =>
    [...stepsPane().querySelectorAll('li')].map((row) => row.getAttribute('data-step-status'))
  // What the steps pane holds, in order.
  const paneParts = () =>
    [...stepsPane().children].map((child) =>
      child.hasAttribute('data-attempts-block')
        ? 'attempts block'
        : child.hasAttribute('data-failure-banner')
          ? `banner (${child.getAttribute('data-failure-banner-tone') ?? ''}): ${
              child.querySelector('[data-failure-banner-text]')?.textContent ?? ''
            }`
          : 'step list',
    )

  const firstAttemptOfOneTest = () => [
    runStarted([0]),
    testStarted(0, 'pay', 2, ['open the cart', 'read the total']),
    stepStarted(0, 0, 'open the cart'),
    stepFinalized(0, 0, { status: 'passed' }),
    stepStarted(0, 1, 'read the total'),
    stepFinalized(0, 1, { status: 'failed' }),
    testFinished(0, 'failed'),
  ]
  const firstRetry = () =>
    retryScheduled(0, 1, { reason: REASON, previous: { outcome: 'failed', durationMs: 10 } })

  it('holds the step list alone in the steps pane before a retry event', async () => {
    await mount()
    await open()
    await emit(...firstAttemptOfOneTest())

    expect(paneParts()).toEqual(['step list'])
    expect(rowStatuses()).toEqual(['passed', 'failed'])
  })

  it('puts the picker first in the steps pane at the first retry, on attempt 2', async () => {
    await mount()
    await open()
    await emit(...firstAttemptOfOneTest(), firstRetry())

    expect(paneParts()).toEqual(['attempts block', 'step list'])
    const block = stepsPane().firstElementChild!
    expect(classesOf(block)).toContain('border-b')
    expect(blockParts(block)).toEqual(['picker', 'announcement: '])
    expect(triggerFacts()).toEqual({
      selected: '2',
      outcome: 'running',
      earlier: false,
      value: ['glyph: running', 'Attempt 2', 'running', 'Latest'],
    })
    expect(await listRows()).toEqual([
      {
        attempt: '2',
        checked: true,
        parts: ['glyph: running', 'Attempt 2', 'Latest', ['running']],
      },
      { attempt: '1', checked: false, parts: ['glyph: failed', 'Attempt 1', ['failed']] },
    ])
    expect(rowStatuses()).toEqual(['pending', 'pending'])
  })

  it('adds a row at the top at each further retry; the trigger follows the newest', async () => {
    await mount()
    await open()
    await emit(...firstAttemptOfOneTest(), firstRetry())
    await emit(
      stepStarted(0, 0, 'open the cart'),
      stepFinalized(0, 0, { status: 'failed' }),
      testFinished(0, 'failed'),
      retryScheduled(0, 2, { previous: { outcome: 'failed' } }),
    )

    expect(triggerFacts()).toMatchObject({ selected: '3', outcome: 'running', earlier: false })
    expect((await listRows()).map(({ attempt, parts }) => [attempt, parts.at(-1)])).toEqual([
      ['3', ['running']],
      ['2', ['failed']],
      ['1', ['failed']],
    ])
  })

  it("shows a picked earlier attempt's rows and failure, the preview unchanged", async () => {
    await mount()
    await open()
    await emit(...firstAttemptOfOneTest(), firstRetry(), stepStarted(0, 0, 'open the cart'))
    const preview = q('[data-live-pane="preview"]')?.outerHTML
    const mints = fetchLiveUrlMock.mock.calls.length
    const path = observedPath

    await pickFrom(1)

    expect(triggerFacts()).toEqual({
      selected: '1',
      outcome: 'failed',
      earlier: true,
      value: ['glyph: failed', 'Attempt 1', 'failed'],
    })
    expect(rowStatuses()).toEqual(['passed', 'failed'])
    expect(paneParts()).toEqual(['attempts block', `banner (fail): ${REASON}`, 'step list'])
    expect(blockParts(stepsPane().firstElementChild!)).toEqual([
      'picker',
      'announcement: Showing attempt 1',
    ])
    expect(q('[data-live-pane="preview"]')?.outerHTML).toBe(preview)
    expect(fetchLiveUrlMock.mock.calls.length).toBe(mints)
    expect(observedPath).toBe(path)
    expect(navigateMock).not.toHaveBeenCalled()

    await pickFrom(2)
    expect(triggerFacts()).toMatchObject({ selected: '2', outcome: 'running', earlier: false })
    expect(rowStatuses()).toEqual(['running', 'pending'])
    expect(paneParts()).toEqual(['attempts block', 'step list'])
  })

  it('keeps a picked earlier attempt as attempts start; the first row follows again', async () => {
    await mount()
    await open()
    await emit(...firstAttemptOfOneTest(), firstRetry())
    await pickFrom(1)
    await emit(testFinished(0, 'failed'), retryScheduled(0, 2, { previous: { outcome: 'failed' } }))

    expect(triggerFacts()).toMatchObject({ selected: '1', earlier: true })
    expect((await listRows()).map(({ attempt, checked }) => [attempt, checked])).toEqual([
      ['3', false],
      ['2', false],
      ['1', true],
    ])
    expect(rowStatuses()).toEqual(['passed', 'failed'])

    await pickFrom(3)
    await emit(testFinished(0, 'failed'), retryScheduled(0, 3, { previous: { outcome: 'failed' } }))
    expect(triggerFacts()).toMatchObject({ selected: '4', outcome: 'running', earlier: false })
  })

  it('leaves a retry to the retry line and announces picks around it', async () => {
    const heard = () => ({
      line: q('[data-retry-line]')?.textContent,
      block: blockParts(stepsPane().firstElementChild!),
    })
    await mount()
    await open()
    await emit(...firstAttemptOfOneTest(), firstRetry())
    expect(heard()).toEqual({
      line: '"pay" failed at step 2. Running it again, attempt 2 of 3.',
      block: ['picker', 'announcement: '],
    })

    await pickFrom(1)
    expect(heard().block).toEqual(['picker', 'announcement: Showing attempt 1'])
    await pickFrom(2)
    expect(heard().block).toEqual(['picker', 'announcement: Showing attempt 2'])

    await emit(
      stepStarted(0, 0, 'open the cart'),
      stepFinalized(0, 0, { status: 'failed' }),
      testFinished(0, 'failed'),
      retryScheduled(0, 2, { previous: { outcome: 'failed' } }),
    )
    expect(triggerFacts()).toMatchObject({ selected: '3', earlier: false })
    expect(heard()).toEqual({
      line: '"pay" failed at step 1. Running it again, attempt 3 of 3.',
      block: ['picker', 'announcement: '],
    })

    await pickFrom(2)
    expect(heard().block).toEqual(['picker', 'announcement: Showing attempt 2'])
  })

  it("shows a suite's earlier attempt with each member's outcome", async () => {
    const failedPay = { failedTestIndex: 1, failedTestName: 'pay' }
    const headers = () => qa('[data-member] h3').map((header) => header.textContent)
    await mount()
    await open()
    await emit(
      runStarted([0, 1]),
      suiteMemberStarted(0, 'sign in', 1),
      stepStarted(0, 0, 'sign in'),
      stepFinalized(0, 0, { status: 'passed' }),
      testFinished(0, 'passed'),
      suiteMemberStarted(1, 'pay', 1),
      stepStarted(1, 0, 'pay'),
      stepFinalized(1, 0, { status: 'failed' }),
      testFinished(1, 'failed'),
      retryScheduled(0, 1, { ...failedPay, previous: { outcome: 'passed' } }),
      retryScheduled(1, 1, { ...failedPay, previous: { outcome: 'failed' } }),
    )

    expect(paneParts()).toEqual(['attempts block', 'step list'])
    expect(blockParts(stepsPane().firstElementChild!)).toEqual(['picker', 'announcement: '])
    expect(headers()).toEqual(['sign in', 'pay'])

    await pickFrom(1)
    expect(headers()).toEqual(['sign inpassed', 'payfailed'])
    expect(rowStatuses()).toEqual(['passed', 'failed'])
  })

  it('heads a retried unit inside the step list when the roster has several tests', async () => {
    await mount()
    await open()
    await emit(
      runStarted([0, 1]),
      testStarted(0, 'pay', 1),
      stepStarted(0, 0, 'pay'),
      stepFinalized(0, 0, { status: 'failed' }),
      testFinished(0, 'failed'),
      retryScheduled(0, 1, { previous: { outcome: 'failed' } }),
      stepStarted(0, 0, 'pay'),
      stepFinalized(0, 0, { status: 'passed' }),
      testFinished(0, 'passed'),
      testStarted(1, 'refund', 1),
    )

    expect(paneParts()).toEqual(['step list'])
    const unit = q('[data-attempt-unit="0"]')!
    const block = unit.firstElementChild!
    expect(block.hasAttribute('data-attempts-block')).toBe(true)
    expect(classesOf(block)).toEqual(expect.arrayContaining(['mt-3', 'flex-nowrap', 'border-y']))
    expect(blockParts(block)).toEqual(['picker', 'announcement: '])
    expect(qa('[data-attempt-unit="0"] [data-member]').map((m) => m.getAttribute('data-member')))
      .toEqual(['0'])
    expect(trigger().getAttribute('aria-label')).toBe('Attempts of pay')
    expect(triggerFacts()).toMatchObject({ selected: '2', outcome: 'passed', earlier: false })
    expect((await listRows()).map(({ attempt, parts }) => [attempt, parts.at(-1)])).toEqual([
      ['2', ['passed']],
      ['1', ['failed']],
    ])
  })

  it('names a retried test under its picker before the next test starts', async () => {
    // The unit's block, then each member under it by its header's name.
    const unitParts = () =>
      [...(q('[data-attempt-unit="0"]')?.children ?? [])].map((child) =>
        child.hasAttribute('data-attempts-block')
          ? 'attempts block'
          : [...child.querySelectorAll(':scope > [data-member]')].map(
              (member) => member.querySelector(':scope > h3')?.firstElementChild?.textContent ?? '',
            ),
      )
    const header = () => q('[data-attempt-unit="0"] [data-member="0"] > h3')
    await mount()
    await open()
    await emit(runStarted([0, 1]), ...firstAttemptOfOneTest().slice(1), firstRetry())
    const before = { parts: unitParts(), header: header() }
    const focused = trigger()
    act(() => { focused.focus() })

    await emit(testFinished(0, 'passed'), testStarted(1, 'refund', 1))

    expect({
      before: before.parts,
      sameHeader: before.header !== null && header() === before.header,
      focusKept: document.activeElement === focused,
    }).toEqual({ before: ['attempts block', ['pay']], sameHeader: true, focusKept: true })
  })

  it('keeps the trigger and its focus as the test retries and the next test starts', async () => {
    await mount()
    await open()
    await emit(runStarted([0, 1, 2]), ...firstAttemptOfOneTest().slice(1), firstRetry())
    const focused = trigger()
    act(() => { focused.focus() })

    await emit(testFinished(0, 'failed'), retryScheduled(0, 2, { previous: { outcome: 'failed' } }))
    const afterRetry = {
      sameTrigger: trigger() === focused,
      focusKept: document.activeElement === focused,
      selected: focused.getAttribute('data-attempt-selected'),
    }
    await emit(testFinished(0, 'passed'), testStarted(1, 'refund', 1))

    expect({
      afterRetry,
      sameTrigger: trigger() === focused,
      focusKept: document.activeElement === focused,
      headOfTest: q('[data-attempt-unit="0"] [data-attempts-block]')?.contains(focused),
    }).toEqual({
      afterRetry: { sameTrigger: true, focusKept: true, selected: '3' },
      sameTrigger: true,
      focusKept: true,
      headOfTest: true,
    })
  })

  it('places the block from the tests seen when the stream announced no roster', async () => {
    await mount()
    await open()
    await emit(runStarted(), ...firstAttemptOfOneTest().slice(1), firstRetry())

    expect(stepsPane().firstElementChild).toBe(q('[data-attempts-block]'))
  })

  it('shows the did-not-run note for an ended attempt with no steps', async () => {
    await mount()
    await open()
    await emit(
      runStarted([0]),
      testStarted(0, 'pay'),
      retryScheduled(0, 1, { previous: { outcome: 'failed' } }),
    )

    await pickFrom(1)
    expect(qa('[data-member-note]').map((one) => one.textContent)).toEqual([DID_NOT_RUN_NOTE])
  })

  it('keeps the gap marker and lists only attempts whose retry event was read', async () => {
    classifyRunStreamCloseMock.mockResolvedValue({ kind: 'replay_floor', earliestAvailableSeq: 40 })
    await mount()
    await open()
    await emit(runStarted([0]), testStarted(0, 'pay', 1), envelope('heartbeat', {}, 12))
    await fail(CLOSED)
    await emit(retryScheduled(0, 2, { previous: { outcome: 'failed' } }, 41))

    expect(q('[data-gap-marker]')).not.toBeNull()
    expect((await listRows()).map(({ attempt }) => attempt)).toEqual(['3', '2'])
  })
})

describe('the line that says a retry began', () => {
  const LONG_REASON = `Step 3/3: ${'the total read 11.99 where 12.00 was expected; '.repeat(12)}`
  const lines = () => qa('[data-retry-line]')
  const lineTexts = () => lines().map((line) => line.textContent)
  const strip = () => q('[data-run-meta-strip]')
  const failedPay = { failedTestIndex: 2, failedTestName: 'pay', maxAttempts: 2 }

  const suiteWithPayFailing = (failedStep: boolean) => [
    runStarted([0, 1, 2]),
    suiteMemberStarted(0, 'sign in', 1),
    stepStarted(0, 0, 'sign in'),
    stepFinalized(0, 0, { status: 'passed' }),
    testFinished(0, 'passed'),
    suiteMemberStarted(1, 'add to cart', 1),
    stepStarted(1, 0, 'add to cart'),
    stepFinalized(1, 0, { status: 'passed' }),
    testFinished(1, 'passed'),
    suiteMemberStarted(2, 'pay', 3),
    stepStarted(2, 0, 'open the cart'),
    stepFinalized(2, 0, { status: 'passed' }),
    stepStarted(2, 1, 'enter the card'),
    stepFinalized(2, 1, { status: 'passed' }),
    stepStarted(2, 2, 'read the total'),
    stepFinalized(2, 2, { status: failedStep ? 'failed' : 'passed' }),
    testFinished(2, 'failed'),
  ]
  const suiteRetries = (attempt: number, extra: Record<string, unknown> = {}) =>
    [0, 1, 2].map((testIndex) =>
      retryScheduled(testIndex, attempt, {
        ...failedPay,
        reason: LONG_REASON,
        previous: { outcome: testIndex === 2 ? 'failed' : 'passed' },
        ...extra,
      }),
    )

  it("says which suite member failed, at which step, and which attempt of how many runs, once for the suite's three events", async () => {
    await mount()
    await open()
    await emit(...suiteWithPayFailing(true), ...suiteRetries(1))

    expect(lineTexts()).toEqual([
      '"pay" failed at step 3. Running the suite again, attempt 2 of 2.',
    ])
  })

  it('leaves the step out when the ended attempt had no failed step', async () => {
    await mount()
    await open()
    await emit(...suiteWithPayFailing(false), ...suiteRetries(1))

    expect(lineTexts()).toEqual(['"pay" failed. Running the suite again, attempt 2 of 2.'])
  })

  it("replaces the unit's line at its next retry", async () => {
    await mount()
    await open()
    await emit(...suiteWithPayFailing(true), ...suiteRetries(1))
    await emit(testFinished(2, 'failed'), ...suiteRetries(2, { maxAttempts: 3 }))

    expect(lineTexts()).toEqual(['"pay" failed. Running the suite again, attempt 3 of 3.'])
  })

  it('says "it" for a test run on its own, with the step when it had a failed one', async () => {
    await mount()
    await open()
    await emit(
      runStarted([0]),
      testStarted(0, 'pay', 3),
      stepStarted(0, 0, 'open the cart'),
      stepFinalized(0, 0, { status: 'passed' }),
      stepStarted(0, 1, 'enter the card'),
      stepFinalized(0, 1, { status: 'passed' }),
      stepStarted(0, 2, 'read the total'),
      stepFinalized(0, 2, { status: 'failed' }),
      testFinished(0, 'failed'),
      retryScheduled(0, 1, { maxAttempts: 2, reason: LONG_REASON }),
    )

    expect(lineTexts()).toEqual(['"pay" failed at step 3. Running it again, attempt 2 of 2.'])
  })

  it('says "it" without a step for a test run on its own that failed outside a step', async () => {
    await mount()
    await open()
    await emit(
      runStarted([0]),
      testStarted(0, 'pay', 1),
      testFinished(0, 'failed'),
      retryScheduled(0, 1, { maxAttempts: 2 }),
    )

    expect(lineTexts()).toEqual(['"pay" failed. Running it again, attempt 2 of 2.'])
  })

  it("is a polite status line in the strip's notice tone, after the rung line and before the remote progress", async () => {
    await mount()
    await open()
    await emit(
      runStarted([0]),
      testStarted(0, 'pay', 1),
      stepStarted(0, 0, 'read the total'),
      stepFinalized(0, 0, {
        status: 'failed',
        retrievalRung: {
          schemaVersion: 2,
          rung: 'static-floor',
          reason: 'native-runtime-unavailable',
        },
      }),
      testFinished(0, 'failed'),
      retryScheduled(0, 1, { maxAttempts: 2 }),
      stepStarted(0, 0, 'read the total'),
      envelope('remoteProgress', { remote: 'bs-chrome', message: 'queued, 3 ahead', testIndex: 0 }),
    )

    const line = lines()[0]
    expect(lines()).toHaveLength(1)
    expect(line?.tagName).toBe('P')
    expect(line?.getAttribute('data-retry-line')).toBe('0')
    expect(line?.getAttribute('role')).toBe('status')
    expect(line?.getAttribute('aria-live')).toBe('polite')
    expect(line?.className).toContain('text-amber-500')
    expect(line?.querySelector('svg')).toBeNull()
    const kinds = ['data-rung-banner', 'data-retry-line', 'data-remote-progress']
    const nodes = strip()?.querySelectorAll(kinds.map((kind) => `[${kind}]`).join(', ')) ?? []
    const order = [...nodes].map((node) => {
      if (node.hasAttribute('data-rung-banner')) return 'rung'
      return node.hasAttribute('data-retry-line') ? 'retry' : 'progress'
    })
    expect(order).toEqual(['rung', 'retry', 'progress'])
  })

  it('opens the strip for a retry line alone', async () => {
    await mount()
    await open()
    await emit(runStarted([0]), testStarted(0, 'pay', 1), stepStarted(0, 0, 'read the total'))
    expect(strip()).toBeNull()

    await emit(testFinished(0, 'failed'), retryScheduled(0, 1, { maxAttempts: 2 }))
    expect(strip()?.querySelectorAll('[data-retry-line]')).toHaveLength(1)
  })

  it("names the event's failed member, else the member, else the fallback, and never says the reason", async () => {
    await mount()
    await open()
    await emit(
      runStarted([0, 1]),
      testStarted(0, '', 1),
      testFinished(0, 'failed'),
      retryScheduled(0, 1, { maxAttempts: 2, reason: LONG_REASON }),
      testStarted(1, 'refund', 1),
      testFinished(1, 'failed'),
      retryScheduled(1, 1, { maxAttempts: 2, reason: LONG_REASON }),
    )

    expect(lineTexts()).toEqual([
      '"test 1" failed. Running it again, attempt 2 of 2.',
      '"refund" failed. Running it again, attempt 2 of 2.',
    ])
    for (const line of lines()) {
      expect(line.textContent).not.toContain('Step 3/3')
      expect(line.textContent).not.toContain('11.99')
    }
  })

  it('lets a long test name wrap inside the strip', async () => {
    const longName = `pay ${'with a card that has a very long description '.repeat(6)}`
    await mount()
    await open()
    await emit(
      runStarted([0]),
      testStarted(0, longName, 1),
      testFinished(0, 'failed'),
      retryScheduled(0, 1, { maxAttempts: 2 }),
    )

    const line = lines()[0]
    expect(line?.textContent).toContain(longName)
    expect(line?.className).toContain('min-w-0')
    expect(line?.className).toContain('break-words')
    expect(strip()?.className).toContain('flex-wrap')
  })
})
