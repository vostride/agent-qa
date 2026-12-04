// @vitest-environment jsdom

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse as parseYaml } from 'yaml'

import { TestSettingsPanel } from '@/components/test-settings-panel'
import en from '@/i18n/locales/en'
import { REMOTES_COPY } from '@/lib/config-copy'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}

const targetState = vi.hoisted(() => ({
  targets: {
    'web-app': { platform: 'web', url: 'https://example.com' },
    'mobile-app': { platform: 'android', appPackage: 'com.example.app' },
  },
  globalUse: {
    browser: { name: 'chromium', headless: true, remote: undefined as string | undefined },
    mobile: { appState: 'preserve' },
    retries: undefined as number | undefined,
    video: undefined as 'always' | 'on-failure' | 'never' | undefined,
  },
  remotes: [
    { name: 'grid', protocol: 'playwright' },
    { name: 'lab', protocol: 'cdp' },
  ],
  isLoading: false,
}))

vi.mock('@/hooks/use-target-details', () => ({
  useTargetDetails: () => ({
    targets: targetState.targets,
    globalUse: targetState.globalUse,
    remotes: targetState.remotes,
    isLoading: targetState.isLoading,
  }),
}))

let container: HTMLDivElement
let root: Root
let latestYaml = ''

function renderPanel(initialContent: string, selectedTarget = 'web-app', isTest = true) {
  function Harness() {
    const [content, setContent] = useState(initialContent)
    latestYaml = content
    return (
      <TestSettingsPanel
        content={content}
        onChange={(next) => {
          latestYaml = next
          setContent(next)
        }}
        selectedTarget={selectedTarget}
        isTest={isTest}
      />
    )
  }

  act(() => {
    root.render(<Harness />)
  })
}

function inputById(id: string): HTMLInputElement {
  const input = document.getElementById(id)
  if (!(input instanceof HTMLInputElement)) throw new Error(`Missing input ${id}`)
  return input
}

function switchById(id: string): HTMLButtonElement {
  const button = document.getElementById(id)
  if (!(button instanceof HTMLButtonElement)) throw new Error(`Missing switch ${id}`)
  return button
}

function setInputValue(input: HTMLInputElement, value: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

function click(element: HTMLElement) {
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

function expectSwitchState(id: string, checked: boolean) {
  expect(switchById(id).getAttribute('aria-checked')).toBe(String(checked))
}

beforeEach(() => {
  targetState.globalUse.browser.remote = undefined
  targetState.globalUse.retries = undefined
  targetState.globalUse.video = undefined
  targetState.isLoading = false
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  latestYaml = ''
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
})

describe('TestSettingsPanel auth state controls', () => {
  it('hydrates shorthand auth state with default load and capture values', () => {
    renderPanel('name: Demo\nuse:\n  authState: admin\nsteps: []\n')

    expect(inputById('auth-state-name').value).toBe('admin')
    expectSwitchState('auth-state-load', true)
    expectSwitchState('auth-state-capture', false)
  })

  it('hydrates object-form auth state accurately', () => {
    renderPanel('name: Demo\nuse:\n  authState:\n    name: demo-acc\n    load: false\n    capture: true\nsteps: []\n')

    expect(inputById('auth-state-name').value).toBe('demo-acc')
    expectSwitchState('auth-state-load', false)
    expectSwitchState('auth-state-capture', true)
    expect(document.body.textContent).toContain('Starts without saved auth state')
    expect(document.body.textContent).toContain('Capture creates or replaces')
  })

  it('turning capture on writes object form', () => {
    renderPanel('name: Demo\nuse:\n  authState: admin\nsteps: []\n')

    click(switchById('auth-state-capture'))

    expect(latestYaml).toContain('authState:')
    expect(latestYaml).toContain('name: admin')
    expect(latestYaml).toContain('capture: true')
  })

  it('turning load off writes object form', () => {
    renderPanel('name: Demo\nuse:\n  authState: admin\nsteps: []\n')

    click(switchById('auth-state-load'))

    expect(latestYaml).toContain('authState:')
    expect(latestYaml).toContain('name: admin')
    expect(latestYaml).toContain('load: false')
  })

  it('returning to default load and capture writes shorthand', () => {
    renderPanel('name: Demo\nuse:\n  authState:\n    name: admin\n    capture: true\nsteps: []\n')

    click(switchById('auth-state-capture'))

    expect(latestYaml).toContain('authState: admin')
    expect(latestYaml).not.toContain('capture: true')
    expect(latestYaml).not.toContain('load: false')
  })

  it('clearing auth state name removes use.authState', () => {
    renderPanel('name: Demo\nuse:\n  authState: admin\nsteps: []\n')

    setInputValue(inputById('auth-state-name'), '')

    expect(latestYaml).not.toContain('authState')
    expect(switchById('auth-state-load').disabled).toBe(true)
    expect(switchById('auth-state-capture').disabled).toBe(true)
  })

  it('keeps invalid auth-state YAML empty and disabled', () => {
    renderPanel('name: Demo\nuse:\n  authState: ../admin.json\nsteps: []\n')

    expect(inputById('auth-state-name').value).toBe('')
    expect(switchById('auth-state-load').disabled).toBe(true)
    expect(switchById('auth-state-capture').disabled).toBe(true)
  })

  it('shows a mobile notice instead of producer controls when mobile YAML has authState', () => {
    renderPanel('name: Demo\nuse:\n  authState: admin\n  mobile:\n    appState: preserve\nsteps: []\n', 'mobile-app')

    expect(document.body.textContent).toContain('Web auth state is not available for mobile targets')
    expect(document.getElementById('auth-state-name')).toBeNull()
    expect(document.getElementById('auth-state-load')).toBeNull()
    expect(latestYaml).toContain('authState: admin')
  })
})

// The panel writes a limit only as a positive whole number.
describe('the limit inputs', () => {
  function limitInput(label: string): HTMLInputElement {
    const owner = Array.from(document.querySelectorAll('label')).find((el) => el.textContent === label)
    const input = owner?.parentElement?.querySelector('input')
    if (!(input instanceof HTMLInputElement)) throw new Error(`Missing limit input ${label}`)
    return input
  }

  function plannerOf(yaml: string): Record<string, unknown> | undefined {
    return (parseYaml(yaml) as { use?: { planner?: Record<string, unknown> } } | null)?.use?.planner
  }

  it('a positive whole number is written', () => {
    renderPanel('name: Demo\nsteps: []\n')

    setInputValue(limitInput('Max Actions'), '1')
    expect(plannerOf(latestYaml)?.maxActions).toBe(1)
    setInputValue(limitInput('Max Actions'), '60')
    expect(plannerOf(latestYaml)?.maxActions).toBe(60)

    setInputValue(limitInput('Planner Calls'), '1')
    expect(plannerOf(latestYaml)?.maxPlanningTurns).toBe(1)
    setInputValue(limitInput('Planner Calls'), '45')
    expect(plannerOf(latestYaml)?.maxPlanningTurns).toBe(45)
    expect(limitInput('Max Actions').getAttribute('aria-invalid')).toBeNull()
  })

  it('invalid input is refused in place', () => {
    const initial = 'name: Demo\nuse:\n  planner:\n    maxActions: 60\n    maxPlanningTurns: 12\nsteps: []\n'
    renderPanel(initial)

    for (const label of ['Max Actions', 'Planner Calls']) {
      for (const typed of ['0', '-3', '2.5', '1e9']) {
        setInputValue(limitInput(label), typed)
        const input = limitInput(label)
        expect(plannerOf(latestYaml)?.maxActions).toBe(60)
        expect(plannerOf(latestYaml)?.maxPlanningTurns).toBe(12)
        expect(latestYaml).toBe(initial)
        expect(input.value).toBe(typed)
        expect(input.getAttribute('aria-invalid')).toBe('true')
        const describedBy = input.getAttribute('aria-describedby') ?? ''
        const error = describedBy === '' ? null : document.getElementById(describedBy)
        expect(error?.textContent).toContain(label)
      }
    }
  })

  it('an empty input removes the key', () => {
    renderPanel('name: Demo\nuse:\n  planner:\n    maxActions: 60\n    maxPlanningTurns: 12\nsteps: []\n')

    setInputValue(limitInput('Max Actions'), '')
    expect(plannerOf(latestYaml)).toEqual({ maxPlanningTurns: 12 })
    expect(limitInput('Max Actions').getAttribute('aria-invalid')).toBeNull()
  })
})

describe('the Runs on select', () => {
  function runsOn(): HTMLElement {
    const owner = Array.from(document.querySelectorAll('label')).find((el) => el.textContent === REMOTES_COPY.runsOnLabel)
    const trigger = owner?.parentElement?.querySelector('[role="combobox"]')
    if (!(trigger instanceof HTMLElement)) throw new Error('Missing the Runs on select')
    return trigger
  }

  function open(): HTMLElement[] {
    act(() => {
      runsOn().focus()
      runsOn().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    return Array.from(document.body.querySelectorAll('[role="option"]')) as HTMLElement[]
  }

  function choose(text: string) {
    const option = open().find((item) => item.textContent?.trim() === text)
    if (!option) throw new Error(`Missing option ${text}`)
    act(() => {
      option.focus()
      option.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
  }

  function remoteOf(yaml: string): unknown {
    return (parseYaml(yaml) as { use?: { browser?: { remote?: unknown } } } | null)?.use?.browser?.remote
  }

  it('shows the global default as inherited, and this machine when the config picks none or local', () => {
    targetState.globalUse.browser.remote = 'grid'
    renderPanel('name: Demo\nsteps: []\n')
    expect(runsOn().textContent).toBe('grid (inherited)')

    for (const global of [undefined, 'local']) {
      targetState.globalUse.browser.remote = global
      renderPanel('name: Demo\nsteps: []\n')
      expect(runsOn().textContent).toBe(`${REMOTES_COPY.thisMachine} (inherited)`)
    }
  })

  it('offers the inherited place, this machine and each listed remote with its protocol, each name in mono, and no other name', () => {
    targetState.globalUse.browser.remote = 'grid'
    renderPanel('name: Demo\nsteps: []\n')

    const options = open()
    expect(options.map((option) => option.textContent)).toEqual([
      'grid (inherited)',
      REMOTES_COPY.thisMachine,
      'grid (playwright)',
      'lab (cdp)',
    ])
    expect(options.map((option) => option.querySelector('[data-remote-name]')?.className)).toEqual([
      'font-mono',
      undefined,
      'font-mono',
      'font-mono',
    ])
  })

  it('choosing a listed remote writes its name, and this machine writes local', () => {
    renderPanel('name: Demo\nsteps: []\n')

    choose('lab (cdp)')
    expect(remoteOf(latestYaml)).toBe('lab')
    expect(runsOn().textContent).toBe('lab (cdp)')

    choose(REMOTES_COPY.thisMachine)
    expect(remoteOf(latestYaml)).toBe('local')
    expect(runsOn().textContent).toBe(REMOTES_COPY.thisMachine)
  })

  it('choosing the inherited place deletes use.browser.remote from the file', () => {
    targetState.globalUse.browser.remote = 'grid'
    renderPanel('name: Demo\nuse:\n  browser:\n    remote: lab\nsteps: []\n')
    expect(runsOn().textContent).toBe('lab (cdp)')

    choose('grid (inherited)')

    expect(parseYaml(latestYaml)).toEqual({ name: 'Demo', steps: [] })
    expect(runsOn().textContent).toBe('grid (inherited)')
  })

  it('choosing the inherited place while the file already inherits leaves the file as written', () => {
    targetState.globalUse.browser.remote = 'grid'
    const written = 'steps: []\nname: Demo\nuse: { browser: { name: firefox } }\n'
    renderPanel(written)

    choose('grid (inherited)')

    expect(latestYaml).toBe(written)
    expect(runsOn().textContent).toBe('grid (inherited)')
  })

  it('shows a pick no listed remote matches as not listed, with a hint, rather than an empty box', () => {
    for (const pick of ['gird', 'Grid!']) {
      renderPanel(`name: Demo\nuse:\n  browser:\n    remote: ${JSON.stringify(pick)}\nsteps: []\n`)
      expect(runsOn().textContent).toBe(`${pick} (not listed)`)
      const hint = document.querySelector('[data-remote-pick-unlisted]')
      expect(hint?.textContent).toBe(`${pick} is not listed under the config's remotes.`)
      expect(hint?.className).toContain('text-destructive')
      expect(open().map((option) => option.textContent)).toEqual([
        `${REMOTES_COPY.thisMachine} (inherited)`,
        REMOTES_COPY.thisMachine,
        'grid (playwright)',
        'lab (cdp)',
        `${pick} (not listed)`,
      ])
      act(() => {
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
    }
  })

  it('shows the pick by name with no hint while the config is still loading', () => {
    targetState.isLoading = true
    renderPanel('name: Demo\nuse:\n  browser:\n    remote: grid\nsteps: []\n')
    expect(runsOn().textContent).toBe('grid (playwright)')

    targetState.remotes = []
    try {
      renderPanel('name: Demo\nuse:\n  browser:\n    remote: grid\nsteps: []\n')
      expect(runsOn().textContent).toBe('grid')
      expect(document.querySelector('[data-remote-pick-unlisted]')).toBeNull()
    } finally {
      targetState.remotes = [
        { name: 'grid', protocol: 'playwright' },
        { name: 'lab', protocol: 'cdp' },
      ]
    }
  })

  it("says in a test's settings that a suite's pick wins, and not in a suite's", () => {
    const hint = "When a suite picks where it runs, the suite's choice wins."
    renderPanel('name: Demo\nsteps: []\n')
    expect(document.body.textContent).toContain(hint)

    renderPanel('name: Demo\nsteps: []\n', 'web-app', false)
    expect(document.body.textContent).not.toContain(hint)
  })
})

describe('the Retries field and the Video select', () => {
  function fieldOwner(label: string): HTMLElement | null | undefined {
    const owner = Array.from(document.querySelectorAll('label')).find((el) => el.textContent === label)
    return owner?.parentElement
  }

  function retriesInput(): HTMLInputElement {
    const input = fieldOwner('Retries')?.querySelector('input')
    if (!(input instanceof HTMLInputElement)) throw new Error('Missing the Retries input')
    return input
  }

  function videoSelect(): HTMLElement {
    const trigger = fieldOwner('Video')?.querySelector('[role="combobox"]')
    if (!(trigger instanceof HTMLElement)) throw new Error('Missing the Video select')
    return trigger
  }

  function labelOf(control: HTMLElement): string | null | undefined {
    if (control.id === '') return undefined
    return Array.from(document.querySelectorAll('label')).find((label) => label.htmlFor === control.id)?.textContent
  }

  function open(): HTMLElement[] {
    act(() => {
      videoSelect().focus()
      videoSelect().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    return Array.from(document.body.querySelectorAll('[role="option"]')) as HTMLElement[]
  }

  function choose(text: string) {
    const option = open().find((item) => item.textContent?.trim() === text)
    if (!option) throw new Error(`Missing option ${text}`)
    act(() => {
      option.focus()
      option.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
  }

  it('typing a retry count writes use.retries, and clearing the field removes it', () => {
    renderPanel('name: Demo\nsteps: []\n')

    setInputValue(retriesInput(), '2')
    expect(parseYaml(latestYaml)).toEqual({ name: 'Demo', use: { retries: 2 }, steps: [] })

    setInputValue(retriesInput(), '')
    expect(parseYaml(latestYaml)).toEqual({ name: 'Demo', steps: [] })
  })

  it('a negative or fractional retry count is refused in place, and 0 is written', () => {
    const initial = 'name: Demo\nuse:\n  retries: 2\nsteps: []\n'
    renderPanel(initial)

    for (const typed of ['-1', '1.5']) {
      setInputValue(retriesInput(), typed)
      const input = retriesInput()
      expect(latestYaml).toBe(initial)
      expect(input.value).toBe(typed)
      expect(input.getAttribute('aria-invalid')).toBe('true')
      const describedBy = input.getAttribute('aria-describedby') ?? ''
      const error = describedBy === '' ? null : document.getElementById(describedBy)
      expect(error?.textContent).toContain('Retries')
    }

    setInputValue(retriesInput(), '0')
    expect(parseYaml(latestYaml)).toEqual({ name: 'Demo', use: { retries: 0 }, steps: [] })
    expect(retriesInput().getAttribute('aria-invalid')).toBeNull()
  })

  it("writes a typed retry count equal to the project's", () => {
    targetState.globalUse.retries = 3
    renderPanel('name: Demo\nsteps: []\n')

    setInputValue(retriesInput(), '3')
    expect(parseYaml(latestYaml)).toEqual({ name: 'Demo', use: { retries: 3 }, steps: [] })
  })

  it("shows the project's retry count as inherited, and 0 when the project sets none", () => {
    targetState.globalUse.retries = 3
    renderPanel('name: Demo\nsteps: []\n')
    expect(retriesInput().placeholder).toBe('3 (inherited)')

    targetState.globalUse.retries = undefined
    renderPanel('name: Demo\nsteps: []\n')
    expect(retriesInput().placeholder).toBe('0 (inherited)')
  })

  it('offers the inherited value first, then every test, tests that did not pass and no test', () => {
    renderPanel('name: Demo\nsteps: []\n')

    expect(open().map((option) => option.textContent)).toEqual([
      'Every test (inherited)',
      'Every test',
      'Tests that did not pass',
      'No test',
    ])
  })

  it('choosing tests that did not pass writes use.video: on-failure', () => {
    renderPanel('name: Demo\nsteps: []\n')

    choose('Tests that did not pass')
    expect(parseYaml(latestYaml)).toEqual({ name: 'Demo', use: { video: 'on-failure' }, steps: [] })
    expect(videoSelect().textContent).toBe('Tests that did not pass')
  })

  it("shows the project's video value as inherited, and every test when the project sets none", () => {
    targetState.globalUse.video = 'never'
    renderPanel('name: Demo\nsteps: []\n')
    expect(videoSelect().textContent).toBe('No test (inherited)')

    targetState.globalUse.video = undefined
    renderPanel('name: Demo\nsteps: []\n')
    expect(videoSelect().textContent).toBe('Every test (inherited)')
  })

  it('writes a picked value even when it equals the inherited one', () => {
    targetState.globalUse.video = 'never'
    renderPanel('name: Demo\nsteps: []\n')

    choose('No test')
    expect(parseYaml(latestYaml)).toEqual({ name: 'Demo', use: { video: 'never' }, steps: [] })
    expect(videoSelect().textContent).toBe('No test')
  })

  it('choosing the inherited entry removes use.video from the file', () => {
    renderPanel('name: Demo\nuse:\n  video: on-failure\nsteps: []\n')

    choose('Every test (inherited)')
    expect(parseYaml(latestYaml)).toEqual({ name: 'Demo', steps: [] })
    expect(videoSelect().textContent).toBe('Every test (inherited)')
  })

  it('shows a value outside the three as its own entry, not as inherited', () => {
    for (const held of ['on', 'true']) {
      renderPanel(`name: Demo\nuse:\n  video: ${held}\nsteps: []\n`)
      expect(videoSelect().textContent).toBe(held)
      expect(open().map((option) => option.textContent)).toEqual([
        'Every test (inherited)',
        'Every test',
        'Tests that did not pass',
        'No test',
        held,
      ])
      act(() => {
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
    }
  })

  it('names each control by its label, and gives the Video select a row of its own', () => {
    renderPanel('name: Demo\nsteps: []\n')

    expect(labelOf(retriesInput())).toBe('Retries')
    expect(labelOf(videoSelect())).toBe('Video')
    expect(fieldOwner('Retries')?.parentElement?.contains(videoSelect())).toBe(false)
  })

  it("a suite's settings show both fields and write the same two keys", () => {
    renderPanel('name: Demo\nsteps: []\n', 'web-app', false)

    setInputValue(retriesInput(), '1')
    choose('No test')
    expect(parseYaml(latestYaml)).toEqual({ name: 'Demo', use: { retries: 1, video: 'never' }, steps: [] })
  })

  const retriesHint = en['editor.settings.retriesSuiteHint']

  it("says under a test's Retries field that a suite does not use the count and retries on its own", () => {
    expect(retriesHint).toBe(
      'Inside a suite this count does not apply: the suite is retried as a whole, on its own count.',
    )
    renderPanel('name: Demo\nsteps: []\n')

    const block = fieldOwner('Retries')?.parentElement
    const hint = Array.from(block?.querySelectorAll('p') ?? []).find((p) => p.textContent === retriesHint)
    expect(hint).toBeDefined()
    expect(retriesInput().compareDocumentPosition(hint!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("shows the Retries field in a suite's settings without the hint about suites", () => {
    renderPanel('name: Demo\nsteps: []\n', 'web-app', false)

    expect(retriesInput()).toBeDefined()
    expect(document.body.textContent).not.toContain(retriesHint)
  })
})
