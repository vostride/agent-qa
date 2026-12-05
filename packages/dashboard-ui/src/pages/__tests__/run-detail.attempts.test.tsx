// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation, useNavigationType } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  RecordingEntry,
  RunDetailEarlierMember,
  RunDetailMember,
  RunDetailProjection,
  RunDetailStep,
  RunDetailSubAction,
  RunTokenTotals,
} from '@vostride/agent-qa-schema'
import { asRef } from '@vostride/agent-qa-schema'

import RunDetailPage from '@/pages/run-detail'
import { RUN_DETAIL_UNAVAILABLE_LABEL } from '@/lib/run-detail-view'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { fetchRunDetailMock } = vi.hoisted(() => ({ fetchRunDetailMock: vi.fn() }))

vi.mock('@/lib/api', () => ({
  fetchRun: async (id: string) => ({
    run: { id, name: 'Checkout run', status: 'passed', attributes: {}, platform: 'web' },
  }),
  fetchRunDetail: fetchRunDetailMock,
  fetchRunAnalysis: () => Promise.resolve({ runId: '', verdicts: [], sentences: [], clusters: [] }),
  fetchRunKnowledge: () => Promise.resolve({ kind: 'evidence-incomplete', runId: '' }),
  fetchRunArtifact: vi.fn(),
  fetchExecutionLogs: () => Promise.resolve({ logs: [] }),
  fetchRunEvidence: () => Promise.resolve({ kind: 'failed', error: 'No records in this fixture' }),
  triggerRun: vi.fn(),
  markRun: vi.fn(),
  watchPostProcessing: () => () => {},
}))

vi.mock('@/hooks/use-page-title', () => ({ usePageTitle: () => {} }))
vi.mock('@/hooks/use-keyboard-shortcuts', () => ({ useKeyboardShortcuts: () => {} }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/components/page-skeleton', () => ({
  DetailSkeleton: () => <div data-testid="skeleton">Loading...</div>,
}))
vi.mock('@/components/run-detail/run-navbar', () => ({
  RunNavbar: () => <div data-testid="run-navbar" />,
}))

type Recorded = { state: string; ref?: { sha: string } } | undefined
type TimelineProps = { model: { members: { group: { member: { recording?: Recorded } } }[] } }

function shaOf(recording: Recorded): string {
  return recording?.state === 'present' ? (recording.ref?.sha ?? '') : (recording?.state ?? '')
}

vi.mock('@/components/run-detail/tab-panels', () => ({
  TabPanels: ({ step, recording, timeline }: {
    step: { id: string } | null
    recording: Recorded
    timeline: { props: TimelineProps }
  }) => (
    <div
      data-testid="tab-panels"
      data-step-id={step?.id ?? ''}
      data-recording={shaOf(recording)}
      data-timeline={timeline.props.model.members
        .map((entry) => shaOf(entry.group.member.recording))
        .join(',')}
    />
  ),
}))
vi.mock('@/components/ui/tooltip', () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children: ReactNode }) => (
    <div data-testid="member-select">{children}</div>
  ),
  SelectTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectValue: () => <span>member filter</span>,
  SelectContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children, value }: { children: ReactNode; value: string }) => (
    <div data-select-item={value}>{children}</div>
  ),
}))
vi.mock('@/components/ui/resizable', () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => <div />,
}))
vi.mock('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children: ReactNode }) => <div data-scroll-area>{children}</div>,
}))

const suite = { suiteId: 'suite_checkout', suiteName: 'checkout', filePath: 'checkout.yaml' }

function sha(char: string): string {
  return char.repeat(64)
}

function present(char: string): RecordingEntry {
  return {
    state: 'present',
    ref: { id: `recording:${sha(char)}`, sha: sha(char) },
    contentType: 'video/webm',
    byteLength: 100,
    durationMs: 4000,
  }
}

function step(testIndex: number, stepIndex: number, stepText: string): RunDetailStep {
  return {
    testIndex,
    stepIndex,
    stepText,
    cacheStatus: 'miss',
    verifierVerdict: { pass: true, reasoning: 'looks right' },
    selfHealOccurred: false,
    briefDigest: `d${String(testIndex)}${String(stepIndex)}`,
    status: 'passed',
  }
}

function subAction(testIndex: number, stepIndex: number, index: number): RunDetailSubAction {
  return {
    testIndex,
    stepIndex,
    subActionIndex: index,
    plan: `plan ${String(index)}`,
    plannedAction: { type: 'click', ref: asRef('e1') },
    result: { success: true },
    screenStateHash: 'abcdef0123456789'.repeat(4),
  }
}

function measured(prompt: number, completion: number): RunTokenTotals {
  return {
    measuredSteps: 1,
    unmeasuredSteps: 0,
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: prompt + completion,
  }
}

function lastMember(testIndex: number, name: string, char: string): RunDetailMember {
  return {
    ...suite,
    testIndex,
    name,
    attempts: 2,
    attempt: 1,
    outcome: 'passed',
    recording: present(char),
  }
}

function earlier(
  testIndex: number,
  extra: Partial<RunDetailEarlierMember>,
): RunDetailEarlierMember {
  return { testIndex, attempt: 0, ...extra }
}

// A suite of two tests: the second failed in attempt 1, and attempt 2 passed both.
function retriedSuite(): RunDetailProjection {
  return {
    runId: 'run-1',
    members: [lastMember(0, 'Login', 'a'), lastMember(1, 'Pay', 'b')],
    steps: [step(0, 0, 'Open login'), step(0, 1, 'Submit credentials'), step(1, 0, 'Pay now')],
    subActions: [subAction(0, 0, 0), subAction(0, 0, 1)],
    earlierAttempts: {
      members: [
        earlier(0, { outcome: 'passed', recording: present('c') }),
        earlier(1, {
          outcome: 'failed',
          failureSummary: 'no pay button',
          recording: { state: 'absent', reason: 'unsupported' },
        }),
      ],
      steps: [
        { ...step(0, 0, 'Open login, first try'), attempt: 0 },
        { ...step(1, 0, 'Pay now, first try'), status: 'failed', attempt: 0 },
      ],
      subActions: [],
    },
    tokens: measured(9000, 900),
    units: [{
      handle: 0,
      name: 'checkout',
      testIndexes: [0, 1],
      attempts: [
        { attempt: 0, durationMs: 41000, tokens: measured(6100, 500) },
        { attempt: 1, durationMs: 30000, tokens: measured(2900, 400) },
      ],
    }],
    lastAttemptTokens: measured(2900, 400),
  }
}

function LocationProbe() {
  const location = useLocation()
  const type = useNavigationType()
  return <output data-testid="location" data-search={location.search} data-navigation={type} />
}

let container: HTMLDivElement | null = null
let root: Root | null = null

async function flushRender() {
  await act(async () => {
    for (let index = 0; index < 6; index += 1) await Promise.resolve()
  })
}

async function renderAt(url: string) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route
            path="/runs/:id"
            element={
              <>
                <LocationProbe />
                <RunDetailPage />
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    )
  })
  await flushRender()
  return container
}

function params(view: HTMLElement): URLSearchParams {
  const probe = view.querySelector('[data-testid="location"]')
  return new URLSearchParams(probe?.getAttribute('data-search') ?? '')
}

function panels(view: HTMLElement): HTMLElement {
  return view.querySelector<HTMLElement>('[data-testid="tab-panels"]')!
}

function checkedAttempt(view: HTMLElement): string | null | undefined {
  return view.querySelector('[data-attempt][aria-checked="true"]')?.getAttribute('data-attempt')
}

async function pick(view: HTMLElement, number: number) {
  const item = view.querySelector<HTMLButtonElement>(`[data-attempt="${String(number)}"]`)!
  await act(async () => {
    item.click()
  })
  await flushRender()
}

function memberOutcomes(view: HTMLElement): (string | null)[] {
  return [...view.querySelectorAll('[data-member-outcome]')].map((element) =>
    element.getAttribute('data-member-outcome'),
  )
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  fetchRunDetailMock.mockReset()
  fetchRunDetailMock.mockResolvedValue(retriedSuite())
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  container?.remove()
  container = null
  vi.clearAllMocks()
})

describe('the run page of a run with one retried unit', () => {
  it('draws one attempts block first in the tree pane, above the member filter', async () => {
    const view = await renderAt('/runs/run-1')

    const blocks = view.querySelectorAll('[data-attempts-block]')
    expect(blocks).toHaveLength(1)
    const block = blocks[0]!
    const filter = view.querySelector('[data-testid="member-select"]')!
    expect(block.parentElement?.firstElementChild).toBe(block)
    expect(block.compareDocumentPosition(filter) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(checkedAttempt(view)).toBe('2')
  })

  it('keeps the block out of the tree that scrolls', async () => {
    const view = await renderAt('/runs/run-1')

    const block = view.querySelector('[data-attempts-block]')!
    expect(block.closest('[data-scroll-area]')).toBeNull()
    expect(block.className).toContain('shrink-0')
  })

  it('swaps the tree, the recording and the timeline to a pick with no new read', async () => {
    const view = await renderAt('/runs/run-1')
    expect(view.textContent).toContain('Submit credentials')
    expect(panels(view).getAttribute('data-recording')).toBe(sha('a'))
    expect(panels(view).getAttribute('data-timeline')).toBe(`${sha('a')},${sha('b')}`)

    await pick(view, 1)

    expect(checkedAttempt(view)).toBe('1')
    expect(view.textContent).toContain('Open login, first try')
    expect(view.textContent).toContain('Pay now, first try')
    expect(view.textContent).not.toContain('Submit credentials')
    expect(memberOutcomes(view)).toEqual(['passed', 'failed'])
    expect(panels(view).getAttribute('data-recording')).toBe(sha('c'))
    expect(panels(view).getAttribute('data-timeline')).toBe(`${sha('c')},absent`)

    await pick(view, 2)

    expect(view.textContent).toContain('Submit credentials')
    expect(memberOutcomes(view)).toEqual(['passed', 'passed'])
    expect(fetchRunDetailMock).toHaveBeenCalledTimes(1)
  })

  it('writes a pick into the address as a history entry; the last one writes none', async () => {
    const view = await renderAt('/runs/run-1')
    expect(params(view).has('attempt')).toBe(false)

    await pick(view, 1)

    expect(params(view).getAll('attempt')).toEqual(['1'])
    expect(view.querySelector('[data-testid="location"]')?.getAttribute('data-navigation'))
      .toBe('PUSH')

    await pick(view, 2)

    expect(params(view).has('attempt')).toBe(false)
  })

  it('opens the attempt its address names', async () => {
    const view = await renderAt('/runs/run-1?attempt=1')

    expect(checkedAttempt(view)).toBe('1')
    expect(view.textContent).toContain('Open login, first try')
    expect(panels(view).getAttribute('data-recording')).toBe(sha('c'))
    expect(params(view).getAll('attempt')).toEqual(['1'])
  })

  it.each(['9', 'abc', '0'])(
    'opens the last attempt for attempt=%s and drops the value',
    async (value) => {
      const view = await renderAt(`/runs/run-1?attempt=${value}`)

      expect(checkedAttempt(view)).toBe('2')
      expect(view.textContent).toContain('Submit credentials')
      expect(params(view).has('attempt')).toBe(false)
    },
  )

  it('moves the selection by the pick rule, drops sub, and keeps tab and member', async () => {
    const view = await renderAt('/runs/run-1?step=0:0&sub=1&tab=network&member=0')
    expect(panels(view).getAttribute('data-step-id')).toBe('0:0')
    expect(params(view).get('sub')).toBe('1')

    await pick(view, 1)

    const after = params(view)
    expect(after.get('step')).toBe('0:0')
    expect(after.has('sub')).toBe(false)
    expect(after.get('tab')).toBe('network')
    expect(after.get('member')).toBe('0')
    expect(panels(view).getAttribute('data-step-id')).toBe('0:0')
  })

  it("falls to the test's first step when the picked attempt lacks the selected one", async () => {
    const view = await renderAt('/runs/run-1?step=0:1')
    expect(panels(view).getAttribute('data-step-id')).toBe('0:1')

    await pick(view, 1)

    expect(panels(view).getAttribute('data-step-id')).toBe('0:0')
    expect(params(view).get('step')).toBe('0:0')
  })
})

describe("the selected attempt's summary line", () => {
  it('says the time and tokens of the selected attempt, and follows the pick', async () => {
    const view = await renderAt('/runs/run-1')
    const summary = () => view.querySelector<HTMLElement>('[data-attempt-summary]')

    expect(summary()?.textContent).toMatch(/^This attempt: 30s · .+ in · .+ out$/)
    expect(summary()?.className).toContain('tabular-nums')

    await pick(view, 1)

    expect(summary()?.textContent).toMatch(/^This attempt: 41s · .+ in · .+ out$/)
  })

  it('draws no summary line for an attempt with no recorded duration', async () => {
    const run = retriedSuite()
    delete run.units![0]!.attempts[1]!.durationMs
    fetchRunDetailMock.mockResolvedValue(run)

    const view = await renderAt('/runs/run-1')

    expect(view.querySelector('[data-attempts-block]')).not.toBeNull()
    expect(view.querySelector('[data-attempt-summary]')).toBeNull()
  })
})

describe('a run the switcher does not govern', () => {
  it('draws no block for a run with one kept attempt, and leaves its tree as it was', async () => {
    const run = retriedSuite()
    delete run.earlierAttempts
    delete run.units
    fetchRunDetailMock.mockResolvedValue(run)

    const view = await renderAt('/runs/run-1')

    expect(view.querySelector('[data-attempts-block]')).toBeNull()
    expect(view.textContent).toContain('Submit credentials')
    expect(panels(view).getAttribute('data-recording')).toBe(sha('a'))
    expect(params(view).get('step')).toBe('0:0')
  })

  it('draws no block for a run with several units, and shows the last attempt', async () => {
    const run = retriedSuite()
    run.members = [run.members[0]!, { testIndex: 1, name: 'Pay', attempts: 1, outcome: 'passed' }]
    run.units = [{ ...run.units![0]!, testIndexes: [0] }]
    fetchRunDetailMock.mockResolvedValue(run)

    const view = await renderAt('/runs/run-1?attempt=1')

    expect(view.querySelector('[data-attempts-block]')).toBeNull()
    expect(view.textContent).toContain('Submit credentials')
    expect(view.textContent).not.toContain('first try')
  })

  it('shows the skeleton and no block while the detail is loading', async () => {
    fetchRunDetailMock.mockReturnValue(new Promise(() => {}))

    const view = await renderAt('/runs/run-1')

    expect(view.querySelector('[data-testid="skeleton"]')).not.toBeNull()
    expect(view.querySelector('[data-attempts-block]')).toBeNull()
  })

  it('shows the unavailable sentence and no block when the read fails', async () => {
    fetchRunDetailMock.mockRejectedValue(new Error('500 Internal Server Error'))

    const view = await renderAt('/runs/run-1?attempt=1')

    expect(view.textContent).toContain(RUN_DETAIL_UNAVAILABLE_LABEL())
    expect(view.querySelector('[data-attempts-block]')).toBeNull()
  })
})
