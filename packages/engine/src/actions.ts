import type { Step } from '@vostride/protocol/cases'
import type { StepResult } from '@vostride/protocol/worker'
import type { Dialog, Download, ElementHandle, Page } from 'playwright-core'
import { activity } from './activity.ts'
import { tabFor, type Look, type PageNode, type Person } from './context.ts'
import { all, control } from './controls.ts'
import { boxes } from './look.ts'
import { focused, scrollPage, scrollPosition, watchForm } from './page/input.ts'

export { clickable } from './controls.ts'

type BrowserStep = Exclude<Step, { do: 'wait' | 'request' | 'restart' | 'update' }>
type FileStep = { do: 'file', link: PageNode, destination: string, tab?: string }
type Tab = Awaited<ReturnType<typeof tabFor>>
type Observation = { result: StepResult, view?: Look }
type Form = Extract<StepResult, { outcome: 'done' }>['form']

// A navigation can remove the previous document, including its listeners.
async function ifPresent<T>(read: Promise<T>) {
  try {
    return await read
  } catch {
    return
  }
}

function events(page: Page, declared?: 'accept' | 'dismiss') {
  let dialog: StepResult['dialog']
  let unexpected = false
  let download: Download | undefined
  function answer(prompt: Dialog) {
    if (!declared || dialog) unexpected = true
    const answer = unexpected ? 'dismiss' : declared!
    dialog = { text: prompt.message(), answer }
    void (answer === 'accept' ? prompt.accept() : prompt.dismiss()).catch(() => { unexpected = true })
  }
  function received(file: Download) { download = file }
  page.on('dialog', answer).on('download', received)
  return {
    get dialog() { return dialog },
    get unexpected() { return unexpected },
    get download() { return download },
    [Symbol.dispose]() {
      page.off('dialog', answer).off('download', received)
    },
  }
}

async function submission(tab: Tab, view: Look, element: ElementHandle<Element> | undefined, clicked: string | undefined,
  handles: AsyncDisposableStack, network: ReturnType<typeof activity>) {
  const prior = tab.submissions()
  const observer = handles.use(await tab.page.evaluateHandle(watchForm, element))
  const box = await observer.evaluate(state => state?.box)
  if (!box) return
  handles.defer(async () => { await ifPresent(observer.evaluate(state => state?.stop())) })
  const buttons = all(view.tree).filter(n => n.role === 'button' && boxes.get(n) === box).toArray()
  // A click already has the exact name. Its box may have moved when it scrolled into view.
  const button = clicked ?? (buttons.length === 1 ? buttons[0]!.name : '')
  if (!button.trim()) return
  return async (): Promise<Form> => {
    // A native submission may already have destroyed the document. With scripts off only the
    // browser's form navigation event is available. An in-page submission also needs its reply.
    const native = tab.submissions() === prior + 1
    if (!native && !(await ifPresent(observer.evaluate(state => state?.stop())))) return
    const replies = network.requests.entries().filter(([request]) => !request.redirectedFrom() &&
      (native ? request.isNavigationRequest() : !request.isNavigationRequest() && request.method() !== 'GET')).toArray()
    if (replies.length !== 1) return
    const { status, failed } = replies[0]![1]
    if (failed || !status || status >= 500) return
    return { path: view.path, button, outcome: status >= 400 ? 'refused' : 'accepted' }
  }
}

async function send(tab: Tab, step: BrowserStep | FileStep, element?: ElementHandle<Element>, option?: number) {
  const { page, signal } = tab
  signal.throwIfAborted()
  switch (step.do) {
    case 'back': return page.goBack({ signal })
    case 'reload': return page.reload({ signal })
    case 'scroll': return page.evaluate(scrollPage, step.y)
    case 'press': {
      // Unlike keyboard.press, pressing on the focused element waits for native navigation.
      await using active = await page.evaluateHandle(focused)
      return await active.press(step.key, { signal })
    }
    case 'click':
    case 'file': return element!.click({ signal })
    case 'type': return element!.fill(step.text, { signal })
    case 'choose': return element!.selectOption({ index: option! }, { signal })
    case 'check':
    case 'uncheck': return element!.setChecked(step.do === 'check', { signal })
  }
}

async function perform(person: Person, step: BrowserStep | FileStep): Promise<Observation> {
  const tab = await tabFor(person, step.tab, step.do === 'open')
  const { page, signal } = tab
  const initial = tab.documentId()
  const visits = tab.visits()
  const popups = tab.popups()
  const scrollBefore = await page.evaluate(scrollPosition)
  using seen = events(page, 'dialog' in step ? step.dialog : undefined)
  await using handles = new AsyncDisposableStack()
  let before: Look | undefined
  let view: Look | undefined
  let sent = false
  async function execute(): Promise<StepResult> {
    if (step.do === 'open') {
      sent = true
      view = await person.open(step.path, step.tab)
      return { outcome: 'done' }
    }
    before = await person.look(step.tab)
    if (step.do === 'scroll' && scrollBefore === step.y) {
      return { outcome: 'not sent', because: 'The page is already at that position.' }
    }
    const target = step.do === 'file' ? step.link : 'role' in step ? step : undefined
    const binding = target && await control(person, step.tab, before, target, handles)
    if (binding && 'because' in binding) return { outcome: 'not sent', ...binding }
    using network = activity(page, tab.javaScript, signal)
    const form = step.do === 'click' || step.do === 'press' && step.key === 'Enter'
      ? await submission(tab, before, binding?.element, step.do === 'click' ? step.name : undefined, handles, network) : undefined
    if (tab.visits() !== visits || seen.unexpected || seen.download) {
      return { outcome: 'not sent', because: 'The page changed before the action.' }
    }

    sent = true
    await send(tab, step, binding?.element, binding?.option)
    const guard = binding?.guard
    if (guard && step.do !== 'type' && await ifPresent(guard.evaluate(state => state.stale()))) {
      return { outcome: 'not sent', because: 'The control or its record changed before the action.' }
    }
    await network.settle()
    if (step.do === 'back' && tab.visits() === visits) {
      return { outcome: 'not sent', because: 'There is no earlier page in this tab.' }
    }
    if (network.requests.entries().some(([request, reply]) =>
      (request.method() !== 'GET' || request.isNavigationRequest()) && reply.failed)) {
      return { outcome: 'unknown', because: 'The connection was lost before the app finished answering.' }
    }
    if (step.do === 'file' && !seen.unexpected) {
      if (!seen.download && tab.documentId() !== initial) {
        return { outcome: 'unknown', because: 'The link opened a page instead of a file.' }
      }
      const download = seen.download ?? await page.waitForEvent('download', { signal })
      await download.saveAs(step.destination)
    }
    const observed = await form?.()
    return observed ? { outcome: 'done', form: observed } : { outcome: 'done' }
  }

  let result: StepResult
  try {
    result = await execute()
  } catch {
    signal.throwIfAborted()
    result = sent
      ? { outcome: 'unknown', because: page.isClosed() ? 'The page closed during the action.' : 'The browser could not confirm the action.' }
      : { outcome: 'not sent', because: 'The page or control changed before the action.' }
  }
  view ??= await ifPresent(person.look(step.tab))
  const scrollAfter = await ifPresent(page.evaluate(scrollPosition))
  signal.throwIfAborted()
  const loaded = initial !== tab.documentId()
  if (seen.unexpected) result = { outcome: 'unknown', because: 'An unexpected dialog interrupted the action.' }
  else if (!view && sent) result = { outcome: 'unknown', because: 'The page could not be read after the action.' }
  else if (tab.popups() !== popups) result.observed = 'A new tab opened.'
  else if (seen.download) result.observed = 'A download started.'
  if (view) {
    const { path, status, empty, scriptErrors, notLoaded } = view
    result.after = { path, status, empty, scriptErrors, notLoaded }
    result.changed = loaded || before?.text !== view.text
  }
  return { result: { ...result, loaded, scrollBefore, scrollAfter, dialog: seen.dialog }, view }
}

export function act(person: Person, step: BrowserStep) {
  return perform(person, step)
}

export function file(person: Person, link: PageNode, destination: string, tab?: string) {
  if (link.role !== 'link') throw new Error('Expected a download link')
  return perform(person, { do: 'file', link, destination, tab })
}
