// @vitest-environment jsdom

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_VIDEO_MODE, VIDEO_MODES } from '@vostride/agent-qa-schema'

import { VideoSection } from '@/components/config-manager/video-section'
import { ConfigAutosaveProvider, useConfigAutosave } from '@/hooks/use-config-autosave'
import { applyConfigChanges, fetchConfig, fetchConfigRevision } from '@/lib/api'
import { VIDEO_FIELD_HELP, VIDEO_FIELD_LABELS, VIDEO_MODE_LABELS } from '@/lib/config-copy'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  fetchConfig: vi.fn(),
  fetchConfigRevision: vi.fn(),
  applyConfigChanges: vi.fn(),
  undoConfigAction: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

const VIDEO = ['use', 'video']

let container: HTMLDivElement | null = null
let root: Root | null = null

function Harness({ children }: { children: ReactNode }) {
  const autosave = useConfigAutosave()
  if (autosave.load.kind !== 'ready') return null
  return <ConfigAutosaveProvider value={autosave}>{children}</ConfigAutosaveProvider>
}

async function flush() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
}

async function renderSection(config: Record<string, unknown>) {
  vi.mocked(fetchConfig).mockResolvedValue({
    config,
    provider: null,
    revision: 'rev-1',
    file: { path: '/work/agent-qa.config.yaml', lines: [] },
  } as never)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(
      <Harness>
        <VideoSection />
      </Harness>,
    )
  })
  await flush()
  return { view: container }
}

function triggerOf(view: HTMLElement) {
  const trigger = view.querySelector<HTMLElement>('[data-field-path="use.video"] [role="combobox"]')
  expect(trigger, 'the video select').not.toBeNull()
  return trigger!
}

async function openSelect(trigger: HTMLElement) {
  await act(async () => {
    trigger.focus()
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  await flush()
  return Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]'))
}

async function chooseOption(trigger: HTMLElement, text: string) {
  const option = (await openSelect(trigger)).find((item) => item.textContent?.trim() === text)
  expect(option, text).toBeDefined()
  await act(async () => {
    option!.focus()
    option!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  await flush()
}

function writeCalls() {
  return vi.mocked(applyConfigChanges).mock.calls.map((call) => call[0])
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  vi.mocked(fetchConfigRevision).mockResolvedValue({ revision: 'rev-1' })
  vi.mocked(applyConfigChanges).mockResolvedValue({ revision: 'rev-2' } as never)
})

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  root = null
  container?.remove()
  container = null
  vi.clearAllMocks()
  vi.useRealTimers()
  localStorage.clear()
})

describe('VideoSection', () => {
  it('renders one select on use.video with its label, its help and the three modes in order', async () => {
    const { view } = await renderSection({})

    const fields = view.querySelectorAll('[data-field-path]')
    expect(Array.from(fields).map((field) => field.getAttribute('data-field-path'))).toEqual([
      'use.video',
    ])
    expect(fields[0]!.querySelector('label')?.textContent).toBe(VIDEO_FIELD_LABELS.mode)
    expect(view.textContent).toContain(VIDEO_FIELD_HELP.mode)

    const options = await openSelect(triggerOf(view))
    expect(options.map((option) => option.textContent?.trim())).toEqual(
      VIDEO_MODES.map((mode) => VIDEO_MODE_LABELS[mode]),
    )
  })

  it('choosing the label for on-failure writes on-failure to use.video', async () => {
    const { view } = await renderSection({})

    await chooseOption(triggerOf(view), VIDEO_MODE_LABELS['on-failure'])

    expect(writeCalls()).toEqual([[{ op: 'set', path: VIDEO, value: 'on-failure' }]])
  })

  it('shows the default mode as its placeholder while unset, and focus and blur write nothing', async () => {
    const { view } = await renderSection({})
    const trigger = triggerOf(view)

    expect(trigger.textContent).toBe(VIDEO_MODE_LABELS[DEFAULT_VIDEO_MODE])
    expect(trigger.hasAttribute('data-placeholder')).toBe(true)

    await act(async () => {
      trigger.focus()
      trigger.blur()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })

    expect(applyConfigChanges).not.toHaveBeenCalled()
  })

  it('shows the label of a mode the config sets', async () => {
    const { view } = await renderSection({ use: { video: 'never' } })
    const trigger = triggerOf(view)

    expect(trigger.textContent).toBe(VIDEO_MODE_LABELS.never)
    expect(trigger.hasAttribute('data-placeholder')).toBe(false)
  })
})
