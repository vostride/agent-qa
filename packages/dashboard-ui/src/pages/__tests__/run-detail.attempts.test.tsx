// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useNavigationType,
  type NavigateFunction,
} from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  RecordingEntry,
  RunDetailEarlierMember,
  RunDetailMember,
  RunDetailMemberMark,
  RunDetailProjection,
  RunDetailStep,
  RunDetailSubAction,
  RunTokenTotals,
} from '@vostride/agent-qa-schema'
import { asRef, RunsMarkPreviewResultSchema } from '@vostride/agent-qa-schema'
import { generateTestId } from '@vostride/agent-qa-ids'

import i18n from '@/i18n'
import RunDetailPage from '@/pages/run-detail'
import { PREVIEW_DEBOUNCE_MS } from '@/lib/feedback-view'
import { RUN_DETAIL_UNAVAILABLE_LABEL } from '@/lib/run-detail-view'
import type { ExecutionLogEntry } from '@/lib/api'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const {
  fetchRunDetailMock,
  fetchRunMock,
  fetchRunAnalysisMock,
  fetchExecutionLogsMock,
  fetchMarkPreviewMock,
} = vi.hoisted(() => ({
  fetchRunDetailMock: vi.fn(),
  fetchRunMock: vi.fn(),
  fetchRunAnalysisMock: vi.fn(),
  fetchExecutionLogsMock: vi.fn(),
  fetchMarkPreviewMock: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  fetchRun: fetchRunMock,
  fetchRunDetail: fetchRunDetailMock,
  fetchRunAnalysis: fetchRunAnalysisMock,
  fetchRunKnowledge: () => Promise.resolve({ kind: 'evidence-incomplete', runId: '' }),
  fetchRunArtifact: vi.fn(),
  fetchExecutionLogs: fetchExecutionLogsMock,
  fetchRunEvidence: () => Promise.resolve({ kind: 'failed', error: 'No records in this fixture' }),
  fetchMarkPreview: fetchMarkPreviewMock,
  fetchMarksHistory: () => Promise.resolve({ kind: 'failed', reason: 'network' }),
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
  RunNavbar: ({ outcome, feedbackEntry, onOpenVerdict }: {
    outcome?: { flaky: boolean; infrastructure: boolean; hint: readonly string[] }
    feedbackEntry?: { onOpen: (opener: HTMLElement) => void }
    onOpenVerdict?: () => void
  }) => (
    <div
      data-testid="run-navbar"
      data-header-flaky={outcome?.flaky}
      data-header-infrastructure={outcome?.infrastructure}
      data-header-hint={outcome?.hint.join('\n')}
    >
      {feedbackEntry === undefined ? null : (
        <button
          type="button"
          data-navbar-feedback
          onClick={(event) => feedbackEntry.onOpen(event.currentTarget)}
        />
      )}
      {onOpenVerdict === undefined ? null : (
        <button type="button" data-navbar-verdict onClick={onOpenVerdict} />
      )}
    </div>
  ),
}))

type Recorded = { state: string; ref?: { sha: string } } | undefined
type TimelineProps = { model: { members: { group: { member: { recording?: Recorded } } }[] } }

function shaOf(recording: Recorded): string {
  return recording?.state === 'present' ? (recording.ref?.sha ?? '') : (recording?.state ?? '')
}

type KnowledgeLink = {
  onSelect: (address: { testIndex: number; stepIndex: number; stepText: string }) => void
}

vi.mock('@/components/run-detail/tab-panels', () => ({
  TabPanels: ({ step, recording, timeline, knowledgeStepRefs, evidenceAttempt }: {
    step: { id: string } | null
    recording: Recorded
    timeline: { props: TimelineProps }
    knowledgeStepRefs?: KnowledgeLink
    evidenceAttempt?: number
  }) => (
    <div
      data-testid="tab-panels"
      data-step-id={step?.id ?? ''}
      data-evidence-attempt={evidenceAttempt ?? ''}
      data-recording={shaOf(recording)}
      data-timeline={timeline.props.model.members
        .map((entry) => shaOf(entry.group.member.recording))
        .join(',')}
    >
      {[0, 1].map((stepIndex) => (
        <button
          key={stepIndex}
          type="button"
          data-knowledge-step={`0:${String(stepIndex)}`}
          onClick={() => knowledgeStepRefs?.onSelect({ testIndex: 0, stepIndex, stepText: '' })}
        />
      ))}
    </div>
  ),
}))
vi.mock('@/components/ui/tooltip', () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false
}
if (!Element.prototype.releasePointerCapture) {
  Element.prototype.releasePointerCapture = () => {}
}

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

let navigateTo: NavigateFunction | undefined

function LocationProbe() {
  const location = useLocation()
  const type = useNavigationType()
  navigateTo = useNavigate()
  return (
    <output
      data-testid="location"
      data-path={location.pathname}
      data-search={location.search}
      data-navigation={type}
    />
  )
}

async function go(to: string | number) {
  await act(async () => {
    if (typeof to === 'number') await navigateTo!(to)
    else await navigateTo!(to)
  })
  await flushRender()
}

let container: HTMLDivElement | null = null
let root: Root | null = null

async function flushRender() {
  await act(async () => {
    for (let index = 0; index < 6; index += 1) await Promise.resolve()
  })
}

// Radix returns the focus to the trigger on a later task.
async function nextTask() {
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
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

function pickerTrigger(view: HTMLElement): HTMLElement {
  const trigger = view.querySelector<HTMLElement>('[data-attempt-switcher]')
  expect(trigger, 'the picker trigger').not.toBeNull()
  return trigger!
}

function checkedAttempt(view: HTMLElement): string | null | undefined {
  return view.querySelector('[data-attempt-switcher]')?.getAttribute('data-attempt-selected')
}

async function press(target: HTMLElement, key: string) {
  await act(async () => {
    target.focus()
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
  await flushRender()
}

// Rows exist only while the list is open, in a portal under the body.
async function openList(trigger: HTMLElement): Promise<HTMLElement[]> {
  await press(trigger, 'Enter')
  return [...document.body.querySelectorAll<HTMLElement>('[role="option"]')]
}

async function pickFrom(trigger: HTMLElement, number: number) {
  const row = (await openList(trigger)).find(
    (option) => option.getAttribute('data-attempt') === String(number),
  )
  expect(row, `the row of attempt ${String(number)}`).toBeDefined()
  await press(row!, 'Enter')
}

async function pick(view: HTMLElement, number: number) {
  await pickFrom(pickerTrigger(view), number)
}

// What the attempts block holds, in order.
function blockParts(block: Element): string[] {
  return [...block.children].map((child) =>
    child.hasAttribute('title')
      ? `name: ${child.textContent ?? ''}, title: ${child.getAttribute('title') ?? ''}`
      : child.hasAttribute('data-attempt-switcher')
      ? 'picker'
      : child.hasAttribute('data-member-filter')
        ? 'member filter'
        : child.getAttribute('role') === 'status'
          ? `announcement: ${child.textContent ?? ''}`
          : child.outerHTML,
  )
}

function classesOf(element: Element): string[] {
  return element.className.split(/\s+/)
}

function memberOutcomes(view: HTMLElement): (string | null)[] {
  return [...view.querySelectorAll('[data-member-outcome]')].map((element) =>
    element.getAttribute('data-member-outcome'),
  )
}

function runRow(status = 'passed', extra: Record<string, unknown> = {}) {
  return {
    run: { id: 'run-1', name: 'Checkout run', status, attributes: {}, platform: 'web', ...extra },
  }
}

const RUN_SENTENCE = 'The run stopped on the pay step.'
const ERROR_LOG = 'TimeoutError: waited 30000ms for the pay button'

function failedRun() {
  return runRow('failed', { failureSummary: RUN_SENTENCE, errorLog: ERROR_LOG })
}

function verdictOn(testIndex: number) {
  return {
    runId: 'run-1',
    verdicts: [{
      perTest: testIndex,
      testId: generateTestId(),
      class: 'unknown',
      producer: 'deterministic-classifier',
      confidence: 0,
    }],
    sentences: [{ perTest: testIndex, testId: generateTestId(), sentence: 'Pay never loaded.' }],
    clusters: [],
  }
}

function stepMark(stepIndex: number): RunDetailMemberMark {
  return {
    markId: `mark_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`,
    kind: 'false-fail',
    ordinal: 1,
    stepIndex,
    disposition: {
      kind: 'no-draftable-fix',
      checked: { servedRecords: 0, procedureReads: 0, assertionDrift: false },
    },
  }
}

function banners(view: HTMLElement): { text: string; tone: string | null }[] {
  return [...view.querySelectorAll('[data-failure-banner]')].map((banner) => ({
    text: banner.querySelector('[data-failure-banner-text]')?.textContent ?? '',
    tone: banner.getAttribute('data-failure-banner-tone'),
  }))
}

async function click(view: HTMLElement, selector: string) {
  await act(async () => {
    view.querySelector<HTMLElement>(selector)!.click()
  })
  await flushRender()
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  fetchRunDetailMock.mockReset()
  fetchRunDetailMock.mockResolvedValue(retriedSuite())
  fetchRunMock.mockReset()
  fetchRunMock.mockResolvedValue(runRow())
  fetchRunAnalysisMock.mockReset()
  fetchRunAnalysisMock.mockResolvedValue({ runId: '', verdicts: [], sentences: [], clusters: [] })
  fetchExecutionLogsMock.mockReset()
  fetchExecutionLogsMock.mockResolvedValue({ logs: [] })
  fetchMarkPreviewMock.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
  if (root) act(() => root!.unmount())
  root = null
  container?.remove()
  container = null
  vi.clearAllMocks()
})

describe('the run page of a run with one retried unit', () => {
  it("draws the picker first in the pane's toolbar row, the member filter after it", async () => {
    const view = await renderAt('/runs/run-1')

    const blocks = view.querySelectorAll('[data-attempts-block]')
    expect(blocks).toHaveLength(1)
    const block = blocks[0]!
    expect(block.parentElement?.firstElementChild).toBe(block)
    expect(classesOf(block)).toEqual(expect.arrayContaining(['border-b', 'shrink-0']))
    expect(blockParts(block)).toEqual(['picker', 'member filter', 'announcement: '])
    expect(classesOf(block.querySelector('[data-member-filter]')!))
      .toEqual(expect.arrayContaining(['min-w-40', 'flex-1', 'h-8', 'text-xs']))
    expect(checkedAttempt(view)).toBe('2')
    expect(pickerTrigger(view).textContent).toContain('Latest')
  })

  it('keeps the member filter of a run with no retried unit in that row alone', async () => {
    const run = retriedSuite()
    delete run.earlierAttempts
    delete run.units
    run.members = run.members.map((member) => ({ ...member, attempts: 1, attempt: 0 }))
    fetchRunDetailMock.mockResolvedValue(run)

    const view = await renderAt('/runs/run-1')

    const filter = view.querySelector('[data-member-filter]')!
    const row = filter.parentElement!
    expect(row.parentElement?.firstElementChild).toBe(row)
    expect(row.getAttributeNames()).toEqual(['class'])
    expect(classesOf(row)).toEqual(expect.arrayContaining([
      'flex', 'flex-wrap', 'items-center', 'gap-2', 'border-b', 'shrink-0',
    ]))
    expect([...row.children]).toEqual([filter])
    expect(classesOf(filter)).toEqual(expect.arrayContaining(['min-w-40', 'flex-1']))
  })

  it('marks an earlier attempt on the trigger after a pick and keeps focus on it', async () => {
    const view = await renderAt('/runs/run-1')

    await pick(view, 1)

    const trigger = pickerTrigger(view)
    expect(trigger.getAttribute('data-attempt-selected')).toBe('1')
    expect(trigger.getAttribute('data-attempt-earlier')).toBe('')
    await nextTask()
    expect(document.activeElement).toBe(trigger)
  })

  it("puts an earlier attempt's sentence right under the block, the tree under it", async () => {
    fetchRunMock.mockResolvedValue(failedRun())
    const view = await renderAt('/runs/run-1')

    await pick(view, 1)

    const block = view.querySelector('[data-attempts-block]')!
    const banner = block.nextElementSibling!
    expect(banner.querySelector('[data-failure-banner-text]')?.textContent).toBe('no pay button')
    expect(banner.getAttribute('data-failure-banner-tone')).toBe('fail')
    expect(banner.nextElementSibling?.hasAttribute('data-scroll-area')).toBe(true)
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

  it('announces the attempt Back returns to', async () => {
    const view = await renderAt('/runs/run-1')
    const announcement = () =>
      view.querySelector('[data-attempts-block] [role="status"]')?.textContent

    await pick(view, 1)
    expect(announcement()).toBe('Showing attempt 1')

    await go(-1)

    expect(checkedAttempt(view)).toBe('2')
    expect(announcement()).toBe('Showing attempt 2')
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

describe('the address of a run left and come back to', () => {
  it('keeps the selected attempt in the address when going back from another run', async () => {
    const other = retriedBeforeKept()
    other.runId = 'run-2'
    other.members = other.members.map((member) => ({ ...member, attempts: 1 }))
    fetchRunDetailMock.mockImplementation(async (id: string) =>
      id === 'run-2' ? other : retriedSuite(),
    )
    fetchRunMock.mockImplementation(async (id: string) => runRow('passed', { id }))
    const view = await renderAt('/runs/run-1?attempt=1')
    expect(checkedAttempt(view)).toBe('1')
    const probe = () => view.querySelector('[data-testid="location"]')

    await go('/runs/run-2')

    expect(probe()?.getAttribute('data-path')).toBe('/runs/run-2')
    expect(params(view).has('attempt')).toBe(false)

    await go(-1)

    expect(probe()?.getAttribute('data-path')).toBe('/runs/run-1')
    expect(params(view).getAll('attempt')).toEqual(['1'])
    expect(checkedAttempt(view)).toBe('1')
    expect(view.textContent).toContain('Open login, first try')
  })
})

describe('what the attempts block holds', () => {
  it('holds the picker and the member filter on the last and on an earlier attempt', async () => {
    const view = await renderAt('/runs/run-1')
    const block = () => view.querySelector('[data-attempts-block]')!

    expect(blockParts(block())).toEqual(['picker', 'member filter', 'announcement: '])

    await pick(view, 1)

    expect(blockParts(block()))
      .toEqual(['picker', 'member filter', 'announcement: Showing attempt 1'])
  })

  it("keeps each attempt's time in its row of the list, empty with none recorded", async () => {
    const run = retriedSuite()
    delete run.units![0]!.attempts[1]!.durationMs
    fetchRunDetailMock.mockResolvedValue(run)
    const view = await renderAt('/runs/run-1')

    const rows = await openList(pickerTrigger(view))

    expect(rows.map((row) => [
      row.getAttribute('data-attempt'),
      row.querySelector('.tabular-nums')?.textContent,
    ])).toEqual([['2', ''], ['1', '41s']])
  })
})

describe('the run page under an earlier attempt', () => {
  it("shows an earlier attempt's sentence in the fail tone and the run's on the last", async () => {
    fetchRunMock.mockResolvedValue(failedRun())
    const view = await renderAt('/runs/run-1')
    expect(banners(view)).toEqual([{ text: RUN_SENTENCE, tone: 'fail' }])

    await pick(view, 1)

    expect(banners(view)).toEqual([{ text: 'no pay button', tone: 'fail' }])

    await pick(view, 2)

    expect(banners(view)).toEqual([{ text: RUN_SENTENCE, tone: 'fail' }])
  })

  it('shows the sentence of an earlier attempt of a run whose last attempt passed', async () => {
    const view = await renderAt('/runs/run-1')
    expect(banners(view)).toEqual([])

    await pick(view, 1)

    expect(banners(view)).toEqual([{ text: 'no pay button', tone: 'fail' }])
  })

  it('shows no banner for an earlier attempt with no recorded sentence', async () => {
    const run = retriedSuite()
    delete run.earlierAttempts!.members[1]!.failureSummary
    fetchRunDetailMock.mockResolvedValue(run)
    fetchRunMock.mockResolvedValue(failedRun())
    const view = await renderAt('/runs/run-1')

    await pick(view, 1)

    expect(banners(view)).toEqual([])
  })

  it('draws no verdict block or Error Details, and the block holds only its controls', async () => {
    fetchRunMock.mockResolvedValue(failedRun())
    fetchRunAnalysisMock.mockResolvedValue(verdictOn(1))
    const view = await renderAt('/runs/run-1')
    const block = () => view.querySelector('[data-attempts-block]')!
    expect(view.querySelector('[data-verdict-block]')).not.toBeNull()
    expect(view.textContent).toContain('Error Details')

    await pick(view, 1)

    expect(blockParts(block()))
      .toEqual(['picker', 'member filter', 'announcement: Showing attempt 1'])
    expect(view.querySelector('[data-verdict-block]')).toBeNull()
    expect(view.querySelector('[data-member-has-verdict]')).toBeNull()
    expect(view.textContent).not.toContain('Error Details')

    await pick(view, 2)

    expect(blockParts(block()))
      .toEqual(['picker', 'member filter', 'announcement: Showing attempt 2'])
    expect(view.querySelector('[data-verdict-block]')).not.toBeNull()
    expect(view.textContent).toContain('Error Details')
  })

  it('draws no mark glyph or step feedback door under an earlier attempt', async () => {
    const run = retriedSuite()
    run.members = [{ ...run.members[0]!, marks: [stepMark(1)] }, run.members[1]!]
    fetchRunDetailMock.mockResolvedValue(run)
    const view = await renderAt('/runs/run-1?step=0:0')
    expect(view.querySelector('[data-step-id="0:1"] [data-feedback-mark-glyph="step"]'))
      .not.toBeNull()
    expect(view.querySelector('[data-step-id="0:0"] [data-feedback-entry="step"]')).not.toBeNull()

    await pick(view, 1)

    expect(panels(view).getAttribute('data-step-id')).toBe('0:0')
    expect(view.querySelector('[data-feedback-mark-glyph]')).toBeNull()
    expect(view.querySelector('[data-feedback-entry="step"]')).toBeNull()
  })

  it("shows each member's did-not-run body and sentence for an attempt with no steps", async () => {
    const run = retriedSuite()
    run.earlierAttempts = {
      members: [
        earlier(0, { outcome: 'failed', failureSummary: 'setup hook exited 1' }),
        earlier(1, { outcome: 'skipped' }),
      ],
      steps: [],
      subActions: [],
    }
    fetchRunDetailMock.mockResolvedValue(run)
    const view = await renderAt('/runs/run-1')

    await pick(view, 1)

    expect([...view.querySelectorAll('[data-member-note]')].map((node) => node.textContent))
      .toEqual(['did not run', 'did not run'])
    expect(view.querySelector('[data-member-failure-summary]')?.textContent)
      .toBe('setup hook exited 1')
    expect(memberOutcomes(view)).toEqual(['failed', 'skipped'])
    expect(view.querySelector('[data-member="1"] [data-member-outcome]')?.textContent)
      .toBe('Skipped')
    expect(banners(view)).toEqual([{ text: 'setup hook exited 1', tone: 'fail' }])
    expect(panels(view).getAttribute('data-step-id')).toBe('')
  })

  it.each(['0:0', '0:1'])(
    'follows a link to step %s of the last attempt by selecting the last attempt first',
    async (stepId) => {
      const view = await renderAt('/runs/run-1')
      await pick(view, 1)
      expect(checkedAttempt(view)).toBe('1')

      await click(view, `[data-knowledge-step="${stepId}"]`)

      expect(checkedAttempt(view)).toBe('2')
      expect(view.textContent).toContain('Submit credentials')
      expect(panels(view).getAttribute('data-step-id')).toBe(stepId)
      expect(params(view).has('attempt')).toBe(false)
      expect(params(view).get('step')).toBe(stepId)
    },
  )
})

const TEST_ID = generateTestId()

// One test that failed attempt 1 at its third step and passed attempt 2.
function retriedTest(outcome: 'passed' | 'failed' = 'passed'): RunDetailProjection {
  return {
    runId: 'run-1',
    members: [{
      testIndex: 0,
      testId: TEST_ID,
      name: 'Checkout',
      attempts: 2,
      attempt: 1,
      outcome,
      marks: [],
    }],
    steps: [step(0, 0, 'Open cart'), step(0, 1, 'Fill address'), step(0, 2, 'Pay')],
    subActions: [],
    earlierAttempts: {
      members: [earlier(0, { outcome: 'failed', failureSummary: 'no pay button' })],
      steps: [
        { ...step(0, 0, 'Open cart, first try'), attempt: 0 },
        { ...step(0, 1, 'Fill address, first try'), attempt: 0 },
        { ...step(0, 2, 'Pay, first try'), status: 'failed', attempt: 0 },
      ],
      subActions: [],
    },
    tokens: measured(4000, 400),
    units: [{
      handle: 0,
      testIndexes: [0],
      attempts: [
        { attempt: 0, durationMs: 20000, tokens: measured(2000, 200) },
        { attempt: 1, durationMs: 18000, tokens: measured(2000, 200) },
      ],
    }],
    lastAttemptTokens: measured(2000, 200),
  }
}

const PREVIEW_OF_STEP_3 = RunsMarkPreviewResultSchema.parse({
  kind: 'consequences',
  runId: 'run-1',
  prospective: true,
  markKind: 'false-fail',
  member: { testIndex: 0, testId: TEST_ID },
  resolvedStep: { stepIndex: 2, reason: 'failing-step' },
  latest: { kind: 'first' },
  basis: { ledgerOrdinal: 0 },
  knowledge: {
    servedRecordIds: [],
    appendsEvidence: false,
    records: [],
    evidence: { confirmed: 0, overturned: 0 },
  },
  draft: {
    kind: 'no-draftable-fix',
    checked: { servedRecords: 0, procedureReads: 0, assertionDrift: false },
  },
})

function composerTarget(view: HTMLElement): string | null | undefined {
  return view.querySelector('[data-feedback-composer]')?.getAttribute('data-feedback-target')
}

describe('feedback under an earlier attempt', () => {
  beforeEach(() => {
    fetchRunDetailMock.mockResolvedValue(retriedTest())
  })

  it("offers no switch of an open composer to a step of an earlier attempt", async () => {
    const view = await renderAt('/runs/run-1?step=0:0')
    await click(view, '[data-step-id="0:0"] [data-feedback-entry="step"]')
    expect(composerTarget(view)).toBe('0:0')

    await pick(view, 1)
    await click(view, '[data-step-id="0:2"] button')

    expect(panels(view).getAttribute('data-step-id')).toBe('0:2')
    expect(view.textContent).toContain('Pay, first try')
    expect(composerTarget(view)).toBe('0:0')
    expect(view.querySelector('[data-feedback-pinned]')).toBeNull()
    expect(view.querySelector('[data-feedback-switch]')).toBeNull()

    await pick(view, 2)
    await click(view, '[data-step-id="0:1"] button')

    expect(panels(view).getAttribute('data-step-id')).toBe('0:1')
    expect(view.querySelector('[data-feedback-switch]')).not.toBeNull()
  })

  it('opens the step on the last attempt from Show step under an earlier attempt', async () => {
    fetchMarkPreviewMock.mockResolvedValue({ kind: 'read', result: PREVIEW_OF_STEP_3 })
    const view = await renderAt('/runs/run-1')
    await click(view, '[data-navbar-feedback]')
    expect(composerTarget(view)).toBe('0:run')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await click(view, '[data-feedback-choice] [role="radio"]')
    await act(async () => { vi.advanceTimersByTime(PREVIEW_DEBOUNCE_MS) })
    vi.useRealTimers()
    await flushRender()
    await pick(view, 1)
    expect(view.querySelector('[data-feedback-show-step]')).not.toBeNull()

    await click(view, '[data-feedback-show-step]')

    expect(checkedAttempt(view)).toBe('2')
    expect(panels(view).getAttribute('data-step-id')).toBe('0:2')
    expect(view.textContent).not.toContain('first try')
    expect(params(view).has('attempt')).toBe(false)
    expect(params(view).get('step')).toBe('0:2')
    expect(composerTarget(view)).toBe('0:run')
  })
})

// Two tests, each retried on its own count, both failing both attempts.
function twoRetriedTests(): RunDetailProjection {
  const names = ['Checkout', 'Refund']
  return {
    runId: 'run-1',
    members: names.map((name, testIndex) => ({
      testIndex,
      testId: generateTestId(),
      name,
      attempts: 2,
      attempt: 1,
      outcome: 'failed',
      marks: [],
    })),
    steps: names.map((name, testIndex) => ({ ...step(testIndex, 0, name), status: 'failed' })),
    subActions: [],
    earlierAttempts: {
      members: names.map((_, testIndex) =>
        earlier(testIndex, { outcome: 'failed', failureSummary: 'no pay button' }),
      ),
      steps: names.map((name, testIndex) => ({
        ...step(testIndex, 0, `${name}, first try`),
        status: 'failed',
        attempt: 0,
      })),
      subActions: [],
    },
    tokens: measured(8000, 800),
    units: names.map((_, testIndex) => ({
      handle: testIndex,
      testIndexes: [testIndex],
      attempts: [
        { attempt: 0, durationMs: 20000, tokens: measured(2000, 200) },
        { attempt: 1, durationMs: 18000, tokens: measured(2000, 200) },
      ],
    })),
    lastAttemptTokens: measured(4000, 400),
  }
}

function verdictsOn(...testIndexes: number[]) {
  const each = testIndexes.map(verdictOn)
  return {
    runId: 'run-1',
    verdicts: each.flatMap((analysis) => analysis.verdicts),
    sentences: each.flatMap((analysis) => analysis.sentences),
    clusters: [],
  }
}

describe("the header's verdict door under an earlier attempt", () => {
  it('verdict door selects the last attempt and shows the verdict', async () => {
    fetchRunDetailMock.mockResolvedValue(retriedTest('failed'))
    fetchRunMock.mockResolvedValue(failedRun())
    fetchRunAnalysisMock.mockResolvedValue(verdictOn(0))
    const view = await renderAt('/runs/run-1?attempt=1')
    expect(checkedAttempt(view)).toBe('1')
    expect(view.querySelector('[data-verdict-block]')).toBeNull()

    await click(view, '[data-navbar-verdict]')

    expect(checkedAttempt(view)).toBe('2')
    expect(params(view).has('attempt')).toBe(false)
    expect(view.querySelector('[data-testid="location"]')?.getAttribute('data-navigation'))
      .toBe('PUSH')
    const block = view.querySelector('[data-verdict-block]')
    expect(block).not.toBeNull()
    expect(document.activeElement).toBe(block)
    expect(block!.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' })
  })

  it('announces the attempt the verdict door selects', async () => {
    fetchRunDetailMock.mockResolvedValue(retriedTest('failed'))
    fetchRunMock.mockResolvedValue(failedRun())
    fetchRunAnalysisMock.mockResolvedValue(verdictOn(0))
    const view = await renderAt('/runs/run-1?attempt=1')
    const announcement = () =>
      view.querySelector('[data-attempts-block] [role="status"]')?.textContent
    expect(announcement()).toBe('')

    await click(view, '[data-navbar-verdict]')

    expect(checkedAttempt(view)).toBe('2')
    expect(announcement()).toBe('Showing attempt 2')
  })

  it('verdict door selects the last attempt of the unit holding the verdict only', async () => {
    fetchRunDetailMock.mockResolvedValue(twoSuites())
    fetchRunMock.mockResolvedValue(failedRun())
    fetchRunAnalysisMock.mockResolvedValue(verdictOn(2))
    const view = await renderAt('/runs/run-1?attempt=0:1&attempt=2:1')

    await click(view, '[data-navbar-verdict]')

    expect(checkedIn(view, 0)).toBe('1')
    expect(checkedIn(view, 2)).toBe('2')
    expect(params(view).getAll('attempt')).toEqual(['0:1'])
    const block = view.querySelector('[data-member="2"] [data-verdict-block]')
    expect(block).not.toBeNull()
    expect(document.activeElement).toBe(block)
  })

  it('verdict door reveals the first verdict on one press when two units are behind', async () => {
    fetchRunDetailMock.mockResolvedValue(twoRetriedTests())
    fetchRunMock.mockResolvedValue(failedRun())
    fetchRunAnalysisMock.mockResolvedValue(verdictsOn(0, 1))
    const view = await renderAt('/runs/run-1?attempt=0:1&attempt=1:1')

    await click(view, '[data-navbar-verdict]')

    expect(checkedIn(view, 0)).toBe('2')
    expect(checkedIn(view, 1)).toBe('1')
    expect(params(view).getAll('attempt')).toEqual(['1:1'])
    const block = view.querySelector('[data-member="0"] [data-verdict-block]')
    expect(block).not.toBeNull()
    expect(document.activeElement).toBe(block)
    expect(block!.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' })

    vi.mocked(Element.prototype.scrollIntoView).mockClear()
    const trigger = triggerOf(view, 1)
    await pickFrom(trigger, 2)
    await nextTask()

    expect(checkedIn(view, 1)).toBe('2')
    expect(document.activeElement).toBe(trigger)
    const scrolled = vi.mocked(Element.prototype.scrollIntoView).mock.contexts as Element[]
    expect(new Set(scrolled.map((element) => element.getAttribute('role')))).toEqual(
      new Set(['option']),
    )
  })

  it('verdict door reveals the verdict of a unit on its last attempt and moves no unit', async () => {
    fetchRunDetailMock.mockResolvedValue(twoRetriedTests())
    fetchRunMock.mockResolvedValue(failedRun())
    fetchRunAnalysisMock.mockResolvedValue(verdictsOn(0, 1))
    const view = await renderAt('/runs/run-1?attempt=1:1')

    await click(view, '[data-navbar-verdict]')

    expect(checkedIn(view, 0)).toBe('2')
    expect(checkedIn(view, 1)).toBe('1')
    expect(params(view).getAll('attempt')).toEqual(['1:1'])
    const block = view.querySelector('[data-member="0"] [data-verdict-block]')
    expect(block).not.toBeNull()
    expect(document.activeElement).toBe(block)
  })

  it("verdict door under a member filter shows the drawn test's verdict on one press with both units behind", async () => {
    fetchRunDetailMock.mockResolvedValue(twoRetriedTests())
    fetchRunMock.mockResolvedValue(failedRun())
    fetchRunAnalysisMock.mockResolvedValue(verdictsOn(0, 1))
    const view = await renderAt('/runs/run-1?member=1&attempt=0:1&attempt=1:1')

    await click(view, '[data-navbar-verdict]')

    expect(params(view).getAll('attempt')).toEqual(['0:1'])
    expect(params(view).get('member')).toBe('1')
    expect(checkedIn(view, 1)).toBe('2')
    const block = view.querySelector('[data-member="1"] [data-verdict-block]')
    expect(block).not.toBeNull()
    expect(document.activeElement).toBe(block)
    expect(block!.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' })
  })

  it("verdict door under a member filter reveals the drawn test's verdict on its last attempt and moves no unit", async () => {
    fetchRunDetailMock.mockResolvedValue(twoRetriedTests())
    fetchRunMock.mockResolvedValue(failedRun())
    fetchRunAnalysisMock.mockResolvedValue(verdictsOn(0, 1))
    const view = await renderAt('/runs/run-1?member=1&attempt=0:1')

    await click(view, '[data-navbar-verdict]')

    expect(params(view).getAll('attempt')).toEqual(['0:1'])
    expect(params(view).get('member')).toBe('1')
    expect(checkedIn(view, 1)).toBe('2')
    const block = view.querySelector('[data-member="1"] [data-verdict-block]')
    expect(block).not.toBeNull()
    expect(document.activeElement).toBe(block)
  })
})

describe('the flaky marker under a selected attempt', () => {
  function headerOutcome(view: HTMLElement) {
    const navbar = view.querySelector('[data-testid="run-navbar"]')
    return {
      flaky: navbar?.getAttribute('data-header-flaky'),
      infrastructure: navbar?.getAttribute('data-header-infrastructure'),
      hint: navbar?.getAttribute('data-header-hint'),
    }
  }

  function rowBadge(view: HTMLElement, testIndex: number): Element | null {
    return view.querySelector(`[data-member="${String(testIndex)}"] [data-member-outcome]`)
  }

  const runIsFlaky = {
    flaky: 'true',
    infrastructure: 'false',
    hint: 'Flaky: 1 test failed, then passed on a retry',
  }

  it("keeps the header's flaky outcome under every attempt, the row's flaky icon on the last", async () => {
    const view = await renderAt('/runs/run-1')
    expect(headerOutcome(view)).toEqual(runIsFlaky)
    expect(rowBadge(view, 1)?.getAttribute('data-member-outcome')).toBe('passed')
    expect(rowBadge(view, 1)?.getAttribute('data-outcome-qualifier')).toBe('flaky')

    await pick(view, 1)

    expect(headerOutcome(view)).toEqual(runIsFlaky)
    expect(rowBadge(view, 1)?.getAttribute('data-member-outcome')).toBe('failed')
    expect(rowBadge(view, 1)?.hasAttribute('data-outcome-qualifier')).toBe(false)

    await pick(view, 2)

    expect(headerOutcome(view)).toEqual(runIsFlaky)
    expect(rowBadge(view, 1)?.getAttribute('data-member-outcome')).toBe('passed')
    expect(rowBadge(view, 1)?.getAttribute('data-outcome-qualifier')).toBe('flaky')
  })

  it('reads the header hint in the new language after the language changes', async () => {
    const view = await renderAt('/runs/run-1')
    expect(headerOutcome(view).hint).toBe(runIsFlaky.hint)
    i18n.addResourceBundle('fr', 'translation', {
      'runDetail.navbar.flakyHint_one': 'Instable : {{count}} test a échoué puis réussi',
      'runDetail.navbar.flakyHint_other': 'Instable : {{count}} tests ont échoué puis réussi',
    })
    try {
      await act(async () => {
        await i18n.changeLanguage('fr')
      })
      expect(headerOutcome(view).hint).toBe('Instable : 1 test a échoué puis réussi')
      expect(fetchRunDetailMock).toHaveBeenCalledTimes(1)

      await act(async () => {
        await i18n.changeLanguage('en')
      })
      expect(headerOutcome(view).hint).toBe(runIsFlaky.hint)
    } finally {
      await act(async () => {
        await i18n.changeLanguage('en')
      })
      i18n.removeResourceBundle('fr', 'translation')
    }
  })
})

function hookLog(
  id: string,
  phase: 'setup' | 'teardown',
  attempt?: number,
  testIndex?: number,
): ExecutionLogEntry {
  return {
    id,
    runId: 'run-1',
    stepId: null,
    type: 'hook',
    name: `${phase} hook`,
    phase,
    status: 'passed',
    duration: 120,
    stdout: null,
    stderr: null,
    returnData: null,
    variables: null,
    createdAt: '2026-12-05T10:00:00.000Z',
    ...(attempt === undefined ? {} : { attempt }),
    ...(testIndex === undefined ? {} : { testIndex }),
  }
}

function hookIds(view: HTMLElement): (string | null)[] {
  return [...view.querySelectorAll('[data-hook-id]')].map((row) => row.getAttribute('data-hook-id'))
}

describe('the hook rows of the selected attempt', () => {
  it('shows the hook rows of the selected attempt only, one row per hook', async () => {
    fetchExecutionLogsMock.mockResolvedValue({
      logs: [
        hookLog('run-1:0:setup', 'setup', 0),
        hookLog('run-1:1:setup', 'setup', 1),
        hookLog('run-1:0:teardown', 'teardown', 0),
        hookLog('run-1:1:teardown', 'teardown', 1),
      ],
    })
    const view = await renderAt('/runs/run-1')
    expect(hookIds(view)).toEqual(['run-1:1:setup', 'run-1:1:teardown'])

    await pick(view, 1)

    expect(hookIds(view)).toEqual(['run-1:0:setup', 'run-1:0:teardown'])

    await pick(view, 2)

    expect(hookIds(view)).toEqual(['run-1:1:setup', 'run-1:1:teardown'])
  })

  it('reads the hook rows of the selected attempt once across two picks', async () => {
    fetchExecutionLogsMock.mockResolvedValue({
      logs: [hookLog('run-1:0:setup', 'setup', 0), hookLog('run-1:1:setup', 'setup', 1)],
    })
    const view = await renderAt('/runs/run-1')

    await pick(view, 1)
    await pick(view, 2)

    expect(fetchExecutionLogsMock).toHaveBeenCalledTimes(1)
  })

  it('shows hook rows of the selected attempt that carry none only under the last', async () => {
    fetchExecutionLogsMock.mockResolvedValue({
      logs: [hookLog('run-1:setup', 'setup'), hookLog('run-1:teardown', 'teardown')],
    })
    const view = await renderAt('/runs/run-1')
    expect(hookIds(view)).toEqual(['run-1:setup', 'run-1:teardown'])

    await pick(view, 1)

    expect(hookIds(view)).toEqual([])
  })

  it('keeps hook rows of the selected attempt as they were with one kept attempt', async () => {
    const run = retriedSuite()
    delete run.earlierAttempts
    delete run.units
    fetchRunDetailMock.mockResolvedValue(run)
    fetchExecutionLogsMock.mockResolvedValue({
      logs: [hookLog('run-1:setup', 'setup'), hookLog('run-1:0:teardown', 'teardown', 0)],
    })

    const view = await renderAt('/runs/run-1')

    expect(hookIds(view)).toEqual(['run-1:setup', 'run-1:0:teardown'])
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

// A retried suite recorded before earlier attempts were kept: attempts 2, one attempt's rows.
function retriedBeforeKept(): RunDetailProjection {
  const run = retriedSuite()
  delete run.earlierAttempts
  delete run.units
  delete run.lastAttemptTokens
  return run
}

const unavailable = { state: 'absent', reason: 'unavailable' } as const

// Also recorded before evidence was kept, so the page's evidence notice shows as well.
function retriedBeforeEvidence(): RunDetailProjection {
  const run = retriedBeforeKept()
  return {
    ...run,
    members: run.members.map((member) => ({ ...member, recording: { ...unavailable } })),
    steps: run.steps.map((entry) => ({
      ...entry,
      evidence: {
        variables: { kind: 'variables', ...unavailable },
        network: { kind: 'network', ...unavailable },
        console: { kind: 'console', ...unavailable },
        a11y: { kind: 'a11y', ...unavailable },
      },
    })),
    subActions: run.subActions.map((entry) => ({
      ...entry,
      ariaEvidence: { kind: 'aria', ...unavailable },
    })),
  }
}

const NOT_KEPT =
  'This run was retried. Its earlier attempts were not kept, so only the last attempt is shown.'

describe('a retried run whose earlier attempts were not kept', () => {
  beforeEach(() => {
    sessionStorage.clear()
  })

  it('shows one status strip under the header saying only the last attempt is shown', async () => {
    fetchRunDetailMock.mockResolvedValue(retriedBeforeKept())

    const view = await renderAt('/runs/run-1')

    const strips = view.querySelectorAll('[data-attempts-not-kept]')
    expect(strips).toHaveLength(1)
    const strip = strips[0]!
    expect(strip.getAttribute('role')).toBe('status')
    expect(strip.textContent).toBe(NOT_KEPT)
    expect(strip.querySelector('svg.lucide-info')?.getAttribute('aria-hidden')).toBe('true')
    expect(strip.querySelector('button')?.getAttribute('aria-label')).toBe('Dismiss notice')
    const navbar = view.querySelector('[data-testid="run-navbar"]')!
    expect(navbar.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('draws no switcher, ignores an attempt value and drops it from the address', async () => {
    fetchRunDetailMock.mockResolvedValue(retriedBeforeKept())

    const view = await renderAt('/runs/run-1?attempt=1')

    expect(view.querySelector('[data-attempts-block]')).toBeNull()
    expect(view.querySelector('[data-attempt-switcher]')).toBeNull()
    expect(view.textContent).toContain('Submit credentials')
    expect(view.textContent).not.toContain('first try')
    expect(panels(view).getAttribute('data-recording')).toBe(sha('a'))
    expect(params(view).getAll('attempt')).toEqual([])
  })

  it('shows no such strip for a run that kept its attempts or that nobody retried', async () => {
    const kept = await renderAt('/runs/run-1')
    expect(kept.querySelector('[data-attempts-not-kept]')).toBeNull()
    act(() => root!.unmount())
    container!.remove()

    const once = retriedBeforeKept()
    once.members = once.members.map((member) => ({ ...member, attempts: 1 }))
    fetchRunDetailMock.mockResolvedValue(once)
    const view = await renderAt('/runs/run-1')
    expect(view.querySelector('[data-attempts-not-kept]')).toBeNull()
  })

  it('comes second when the evidence notice is also shown', async () => {
    fetchRunDetailMock.mockResolvedValue(retriedBeforeEvidence())

    const view = await renderAt('/runs/run-1')

    const evidence = view.querySelector('[data-run-notice]')!
    const notKept = view.querySelector('[data-attempts-not-kept]')!
    expect(evidence).not.toBeNull()
    expect(notKept).not.toBeNull()
    const order = evidence.compareDocumentPosition(notKept)
    expect(order & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('stays dismissed for the session under a key of its own', async () => {
    fetchRunDetailMock.mockResolvedValue(retriedBeforeEvidence())

    const view = await renderAt('/runs/run-1')
    await click(view, '[data-attempts-not-kept] button')

    expect(view.querySelector('[data-attempts-not-kept]')).toBeNull()
    expect(view.querySelector('[data-run-notice]')).not.toBeNull()
    act(() => root!.unmount())
    container!.remove()

    const again = await renderAt('/runs/run-1')
    expect(again.querySelector('[data-attempts-not-kept]')).toBeNull()
    expect(again.querySelector('[data-run-notice]')).not.toBeNull()
  })
})

const billing = { suiteId: 'suite_billing', suiteName: 'billing', filePath: 'billing.yaml' }

// The checkout suite of retriedSuite, then a billing suite of one test, retried on its own count.
function twoSuites(): RunDetailProjection {
  const run = retriedSuite()
  const earlierRows = run.earlierAttempts!
  return {
    ...run,
    members: [
      ...run.members,
      {
        ...billing,
        testIndex: 2,
        name: 'Invoice',
        attempts: 2,
        attempt: 1,
        outcome: 'passed',
        recording: present('d'),
      },
    ],
    steps: [...run.steps, step(2, 0, 'Open invoice')],
    earlierAttempts: {
      members: [
        ...earlierRows.members,
        earlier(2, { outcome: 'failed', failureSummary: 'no invoice', recording: present('e') }),
      ],
      steps: [
        ...earlierRows.steps,
        { ...step(2, 0, 'Open invoice, first try'), status: 'failed', attempt: 0 },
      ],
      subActions: [],
    },
    units: [
      ...run.units!,
      {
        handle: 2,
        name: 'billing',
        testIndexes: [2],
        attempts: [
          { attempt: 0, durationMs: 12000, tokens: measured(800, 80) },
          { attempt: 1, durationMs: 9000, tokens: measured(700, 70) },
        ],
      },
    ],
  }
}

function switcherHandles(view: HTMLElement): (string | null)[] {
  return [...view.querySelectorAll('[data-attempt-switcher]')].map((node) =>
    node.getAttribute('data-attempt-switcher'),
  )
}

function triggerOf(view: HTMLElement, handle: number): HTMLElement {
  const trigger = view.querySelector<HTMLElement>(`[data-attempt-switcher="${String(handle)}"]`)
  expect(trigger, `the picker trigger of unit ${String(handle)}`).not.toBeNull()
  return trigger!
}

function checkedIn(view: HTMLElement, handle: number): string | null | undefined {
  return view
    .querySelector(`[data-attempt-switcher="${String(handle)}"]`)
    ?.getAttribute('data-attempt-selected')
}

async function pickIn(view: HTMLElement, handle: number, number: number) {
  await pickFrom(triggerOf(view, handle), number)
}

describe('a run of several units, each retried unit with its own switcher', () => {
  beforeEach(() => {
    fetchRunDetailMock.mockResolvedValue(twoSuites())
  })

  it("heads each retried suite with its picker; the pane's row holds the filter", async () => {
    const view = await renderAt('/runs/run-1')

    const filter = view.querySelector('[data-member-filter]')!
    const row = filter.parentElement!
    expect(row.getAttributeNames()).toEqual(['class'])
    expect([...row.children]).toEqual([filter])
    expect(switcherHandles(view)).toEqual(['0', '2'])
    const units = [...view.querySelectorAll('[data-attempt-unit]')]
    expect(units.map((unit) => unit.firstElementChild?.hasAttribute('data-attempts-block')))
      .toEqual([true, true])
    expect(units.map((unit) => blockParts(unit.firstElementChild!))).toEqual([
      ['name: checkout, title: checkout', 'picker', 'announcement: '],
      ['name: billing, title: billing', 'picker', 'announcement: '],
    ])
    for (const unit of units) {
      expect(classesOf(unit.lastElementChild!))
        .toEqual(expect.arrayContaining(['ml-2', 'border-l']))
    }
    expect(checkedIn(view, 0)).toBe('2')
    expect(checkedIn(view, 2)).toBe('2')
    expect(triggerOf(view, 2).getAttribute('aria-label')).toBe('Attempts of billing')
  })

  it("picks in its own switcher: that suite's members swap and the other suite stays", async () => {
    const view = await renderAt('/runs/run-1?step=1:0')

    await pickIn(view, 2, 1)

    expect(checkedIn(view, 2)).toBe('1')
    expect(checkedIn(view, 0)).toBe('2')
    expect(view.textContent).toContain('Open invoice, first try')
    expect(view.textContent).toContain('Submit credentials')
    expect(view.textContent).not.toContain('Open login, first try')
    expect(memberOutcomes(view)).toEqual(['passed', 'passed', 'failed'])
    expect(params(view).getAll('attempt')).toEqual(['2:1'])
    expect(view.querySelector('[data-testid="location"]')?.getAttribute('data-navigation'))
      .toBe('PUSH')
  })

  it('announces a pick in its own switcher with the name of its unit', async () => {
    const view = await renderAt('/runs/run-1')

    await pickIn(view, 2, 1)

    expect(view.querySelector('[data-attempt-unit="2"] [role="status"]')?.textContent)
      .toBe('Showing attempt 1 of billing')
  })

  it('opens every unit on the attempt its own switcher value in the address names', async () => {
    const view = await renderAt('/runs/run-1?attempt=0:1&attempt=2:1')

    expect(checkedIn(view, 0)).toBe('1')
    expect(checkedIn(view, 2)).toBe('1')
    expect(view.textContent).toContain('Open login, first try')
    expect(view.textContent).toContain('Open invoice, first try')
    expect(params(view).getAll('attempt')).toEqual(['0:1', '2:1'])
  })

  it('selects nothing for a bare attempt value when each unit has its own switcher', async () => {
    const view = await renderAt('/runs/run-1?attempt=1')

    expect(checkedIn(view, 0)).toBe('2')
    expect(checkedIn(view, 2)).toBe('2')
    expect(view.textContent).not.toContain('first try')
    expect(params(view).has('attempt')).toBe(false)
  })

  it('draws the one retried suite of two with its own switcher inside the tree', async () => {
    const run = retriedSuite()
    run.members = [
      run.members[0]!,
      { ...billing, testIndex: 1, name: 'Invoice', attempts: 1, outcome: 'passed' },
    ]
    run.units = [{ ...run.units![0]!, testIndexes: [0] }]
    fetchRunDetailMock.mockResolvedValue(run)

    const view = await renderAt('/runs/run-1')

    const blocks = view.querySelectorAll('[data-attempts-block]')
    expect(blocks).toHaveLength(1)
    expect(blocks[0]!.closest('[data-attempt-unit]')?.getAttribute('data-attempt-unit')).toBe('0')
    expect(view.querySelector('[data-member="1"]')?.closest('[data-attempt-unit]')).toBeNull()
  })

  it("keeps the pane's banner the run's and puts its own switcher's sentence below", async () => {
    fetchRunMock.mockResolvedValue(failedRun())
    const view = await renderAt('/runs/run-1')
    expect(banners(view)).toEqual([{ text: RUN_SENTENCE, tone: 'fail' }])

    await pickIn(view, 2, 1)

    expect(banners(view)).toEqual([
      { text: RUN_SENTENCE, tone: 'fail' },
      { text: 'no invoice', tone: 'fail' },
    ])
    const [pane, unit] = [...view.querySelectorAll('[data-failure-banner]')]
    expect(pane!.closest('[data-attempt-unit]')).toBeNull()
    expect(unit!.closest('[data-attempt-unit]')?.getAttribute('data-attempt-unit')).toBe('2')
    expect(view.textContent).toContain('Error Details')
  })

  it("hides the verdict of a unit on an earlier attempt in its own switcher only", async () => {
    const verdicts = verdictOn(1)
    const second = verdictOn(2)
    fetchRunAnalysisMock.mockResolvedValue({
      ...verdicts,
      verdicts: [...verdicts.verdicts, ...second.verdicts],
      sentences: [...verdicts.sentences, ...second.sentences],
    })
    const view = await renderAt('/runs/run-1')
    const hasVerdict = (handle: number) =>
      view.querySelector(`[data-member="${String(handle)}"] [data-member-has-verdict]`) !== null
    expect([hasVerdict(1), hasVerdict(2)]).toEqual([true, true])

    await pickIn(view, 2, 1)

    expect([hasVerdict(1), hasVerdict(2)]).toEqual([true, false])
    const blockOf = (handle: number) =>
      view.querySelector(`[data-attempt-unit="${String(handle)}"] [data-attempts-block]`)!
    expect(blockParts(blockOf(2))).toEqual([
      'name: billing, title: billing',
      'picker',
      'announcement: Showing attempt 1 of billing',
    ])
    expect(blockParts(blockOf(0)))
      .toEqual(['name: checkout, title: checkout', 'picker', 'announcement: '])
  })

  it("reads a step's hook rows and evidence through its own switcher's attempt", async () => {
    fetchExecutionLogsMock.mockResolvedValue({
      logs: [
        hookLog('run-1:0:checkout', 'setup', 0, 0),
        hookLog('run-1:1:checkout', 'setup', 1, 0),
        hookLog('run-1:0:billing', 'setup', 0, 2),
        hookLog('run-1:1:billing', 'setup', 1, 2),
        hookLog('run-1:run', 'teardown'),
      ],
    })
    const view = await renderAt('/runs/run-1?step=2:0')
    expect(hookIds(view)).toEqual(['run-1:1:checkout', 'run-1:1:billing', 'run-1:run'])
    expect(panels(view).getAttribute('data-evidence-attempt')).toBe('')

    await pickIn(view, 2, 1)

    expect(hookIds(view)).toEqual(['run-1:1:checkout', 'run-1:0:billing', 'run-1:run'])
    expect(panels(view).getAttribute('data-step-id')).toBe('2:0')
    expect(panels(view).getAttribute('data-evidence-attempt')).toBe('0')

    await click(view, '[data-step-id="0:0"] button')

    expect(panels(view).getAttribute('data-step-id')).toBe('0:0')
    expect(panels(view).getAttribute('data-evidence-attempt')).toBe('')
  })

  it("plays the recording of the selected step's attempt in its own switcher", async () => {
    const view = await renderAt('/runs/run-1?attempt=2:1&step=2:0')

    expect(panels(view).getAttribute('data-recording')).toBe(sha('e'))
    expect(panels(view).getAttribute('data-timeline')).toBe(`${sha('a')},${sha('b')},${sha('e')}`)

    await click(view, '[data-step-id="0:0"] button')

    expect(panels(view).getAttribute('data-recording')).toBe(sha('a'))
  })

  it('announces the last attempt a step link selects', async () => {
    const view = await renderAt('/runs/run-1?attempt=0:1&attempt=2:1')
    const announcements = () =>
      [0, 2].map((handle) =>
        view.querySelector(`[data-attempt-unit="${String(handle)}"] [role="status"]`)
          ?.textContent,
      )
    expect(announcements()).toEqual(['', ''])

    await click(view, '[data-knowledge-step="0:1"]')

    expect(checkedIn(view, 0)).toBe('2')
    expect(announcements()).toEqual(['Showing attempt 2 of checkout', ''])
  })

  it("follows a link to the last attempt by picking it in that step's own switcher", async () => {
    const view = await renderAt('/runs/run-1?attempt=0:1&attempt=2:1')

    await click(view, '[data-knowledge-step="0:1"]')

    expect(checkedIn(view, 0)).toBe('2')
    expect(checkedIn(view, 2)).toBe('1')
    expect(panels(view).getAttribute('data-step-id')).toBe('0:1')
    expect(params(view).getAll('attempt')).toEqual(['2:1'])
  })
})
