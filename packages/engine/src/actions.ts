import { addAbortListener } from 'node:events'
import type { Step } from '@vostride/protocol/cases'
import type { StepResult } from '@vostride/protocol/worker'
import type { Dialog, Download, ElementHandle, Page } from 'playwright-core'
import { activity, isWrite } from './activity.ts'
import { tabFor, type Look, type PageNode, type Person } from './context.ts'
import { all, control, covered } from './controls.ts'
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

async function submission(tab: Tab, view: Look, element: ElementHandle<Element>,
  handles: AsyncDisposableStack, network: ReturnType<typeof activity>) {
  const prior = tab.submissions()
  const observer = handles.use(await element.evaluateHandle(watchForm, tab.javaScript))
  // Start reading the submitter now. A native form can replace the document before the input returns.
  const submitted = ifPresent(observer.evaluate(state => state?.submitted))
  async function stop() { await ifPresent(observer.evaluate(state => state?.stop?.())) }
  handles.defer(stop)
  return async (): Promise<Form> => {
    await stop()
    const submission = await submitted
    if (!submission?.box) return
    const { box, earlier } = submission
    const buttons = all(view.tree).filter(n => n.role === 'button' && boxes.get(n) === box).toArray()
    const button = buttons.length === 1 ? buttons[0]!.name : ''
    if (!button.trim()) return
    const native = tab.submissions() === prior + 1
    if (!native && !tab.javaScript) return
    const replies = network.requests.keys().filter(request => {
      if (request.redirectedFrom() || request.isNavigationRequest() !== native) return false
      if (native) return true
      // A check or autosave can use the same URL as the submission. Match each earlier
      // resource once, in request order, before discarding reads.
      const index = earlier.indexOf(request.url())
      if (index === -1) return isWrite(request)
      earlier.splice(index, 1)
      return false
    }).toArray()
    if (replies.length !== 1) return
    let request = replies[0]!
    for (let next = request.redirectedTo(); next && next.method() === request.method(); next = request.redirectedTo()) {
      request = next
    }
    const { status, failed } = network.requests.get(request) ?? {}
    if (failed || !status || status >= 500) return
    return { path: view.path, button, outcome: status >= 400 ? 'refused' : 'accepted' }
  }
}

async function send(page: Page, signal: AbortSignal, step: BrowserStep | FileStep,
  element?: ElementHandle<Element>, option?: { label: string, value: string }) {
  signal.throwIfAborted()
  switch (step.do) {
    case 'back': return page.goBack({ signal })
    case 'reload': return page.reload({ signal })
    case 'scroll': return page.evaluate(scrollPage, step.y)
    // Unlike keyboard.press, pressing on the focused element waits for native navigation.
    case 'press': return element!.press(step.key, { signal })
    case 'click':
    case 'file': return element!.click({ signal })
    case 'type': return element!.fill(step.text, { signal })
    case 'choose': return element!.selectOption(option!, { signal })
    case 'check':
    case 'uncheck': return element!.setChecked(step.do === 'check', { signal })
  }
}

async function perform(person: Person, step: BrowserStep | FileStep, until?: AbortSignal): Promise<Observation> {
  const tab = await tabFor(person, step.tab, step.do === 'open')
  const { page } = tab
  const signal = until ? AbortSignal.any([tab.signal, until]) : tab.signal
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
      view = await person.open(step.path, step.tab, signal)
      return { outcome: 'done' }
    }
    before = await person.look(step.tab)
    if (step.do === 'scroll' && scrollBefore === step.y) {
      return { outcome: 'not sent', because: 'The page is already at that position.' }
    }
    const target = step.do === 'file' ? step.link : 'role' in step ? step : undefined
    const binding = target && await control(person, step.tab, before, target, handles)
    if (binding && 'because' in binding) return { outcome: 'not sent', ...binding }
    const element = step.do === 'press' ? handles.use(await page.evaluateHandle(focused)) : binding?.element
    using network = activity(page, tab.javaScript, signal)
    const form = step.do === 'click' || step.do === 'press'
      ? await submission(tab, binding?.view ?? before, element!, handles, network) : undefined
    if (tab.visits() !== visits || seen.unexpected || seen.download) {
      return { outcome: 'not sent', because: 'The page changed before the action.' }
    }

    sent = true
    const stopped = binding?.stopped
    try {
      await send(page, stopped ? AbortSignal.any([signal, stopped]) : signal, step, element, binding?.option)
    } catch (error) {
      if (!stopped?.aborted) throw error
    }
    if (stopped?.aborted) return { outcome: 'not sent', ...covered(stopped.reason) }
    const guard = binding?.guard
    if (guard && await ifPresent(guard.evaluate(state => state.stale()))) {
      return { outcome: 'not sent', because: 'The control or its record changed before the action.' }
    }
    await network.settle()
    if (step.do === 'back' && tab.visits() === visits) {
      return { outcome: 'not sent', because: 'There is no earlier page in this tab.' }
    }
    if (network.requests.entries().some(([request, reply]) =>
      (isWrite(request) || request.isNavigationRequest()) && reply.failed)) {
      return { outcome: 'unknown', because: 'The browser did not receive a complete reply.' }
    }
    if (step.do === 'file' && !seen.unexpected) {
      if (!seen.download && tab.documentId() !== initial) {
        return { outcome: 'unknown', because: 'The link opened a page instead of a file.' }
      }
      const download = seen.download ?? await page.waitForEvent('download', { signal })
      // saveAs has no signal. Stop the transfer while leaving the tab open for evidence.
      using _ = addAbortListener(signal, () => { void download.cancel().catch(() => {}) })
      await download.saveAs(step.destination)
    }
    const observed = await form?.()
    return observed ? { outcome: 'done', form: observed } : { outcome: 'done' }
  }

  let result: StepResult
  try {
    result = await execute()
  } catch {
    tab.signal.throwIfAborted()
    result = sent
      ? { outcome: 'unknown', because: page.isClosed() ? 'The page closed during the action.' : 'The browser could not confirm the action.' }
      : { outcome: 'not sent', because: 'The page or control changed before the action.' }
  }
  view ??= await ifPresent(person.look(step.tab))
  const scrollAfter = await ifPresent(page.evaluate(scrollPosition))
  tab.signal.throwIfAborted()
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

export function act(person: Person, step: BrowserStep, until?: AbortSignal) {
  return perform(person, step, until)
}

export function file(person: Person, link: PageNode, destination: string, tab?: string, until?: AbortSignal) {
  if (link.role !== 'link') throw new Error('Expected a download link')
  return perform(person, { do: 'file', link, destination, tab }, until)
}
