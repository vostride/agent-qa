import { addAbortListener } from 'node:events'
import type { AppStep } from '@vostride/protocol/cases'
import { downloadStarted, type StepParams, type StepReply, type StepResult } from '@vostride/protocol/worker'
import { errors, type Dialog, type Download, type ElementHandle, type Page, type Request } from 'playwright-core'
import { isWrite, type Exchange } from './activity.ts'
import { pageState, tabFor, type Look, type PageNode, type Person } from './context.ts'
import { all, control, controlChanged, controlTimeout, refusal, unavailable, type Guard, type Previous } from './controls.ts'
import { boxes } from './look.ts'
import { afterTyping, privateFields } from './page/fields.ts'
import { focused, scrollPage, scrollPosition, watchForm } from './page/input.ts'
import { doubleClick } from './twice.ts'

export { clickable } from './controls.ts'

export type Timing = {
  acting(): Promise<unknown>
  observe(requests: Iterable<[Request, Exchange]>, live: boolean): void
}
type BrowserStep = Exclude<AppStep, { do: 'wait' | 'request' | 'restart' | 'update' }> & Pick<StepParams, 'privateInput' | 'twice'> & { timing?: Timing }
type FileStep = { do: 'file', link: PageNode, destination: string, tab?: string }
type Tab = Awaited<ReturnType<typeof tabFor>>
export type Observation = {
  result: StepReply, view?: Look, requested?: boolean, live?: boolean, retryable?: boolean, dialogForCheck?: StepResult['dialog']
}
type Form = Extract<StepResult, { outcome: 'done' }>['form']
type Activity = ReturnType<Tab['begin']>
const unanswered = 'The browser did not receive a complete reply.'
const interrupted = { outcome: 'unknown', mismatch: true, because: 'An unexpected dialog interrupted the action.' } as const

// A navigation can remove the previous document, including its listeners.
async function ifPresent<T>(read: Promise<T>) {
  try {
    return await read
  } catch {
    return
  }
}

// A later action has used the same page. What it broke is not the effect of this one.
function without<T>(errors: T[], later: T[], own: T[]) {
  const key = (error: T) => JSON.stringify(error)
  const others = new Set(later.map(key)).difference(new Set(own.map(key)))
  return errors.filter(error => !others.has(key(error)))
}

function events(tab: Tab, step: BrowserStep | FileStep, signal: AbortSignal, handles: AsyncDisposableStack) {
  const { page } = tab
  const declared = 'dialog' in step ? step.dialog : undefined
  const dialogs: NonNullable<StepResult['dialog']>[] = []
  let repeated = false
  let unexpected = false
  let download: Download | undefined
  function answer(prompt: Dialog) {
    // A page can say that it is still busy when somebody clicks again. An alert leaves no choice, so nobody has to expect it.
    const told = repeated && prompt.type() === 'alert'
    if (dialogs.length > (repeated ? 1 : 0) || !declared && !told) unexpected = true
    // Who clicked twice by mistake turns the second question down.
    const answer = unexpected || dialogs.length || !declared ? 'dismiss' : declared
    dialogs.push({ text: prompt.message(), answer })
    void (answer === 'accept' ? prompt.accept() : prompt.dismiss()).catch(() => { unexpected = true })
  }
  function received(file: Download) {
    download = file
    // The transfer can start while the click is still settling. saveAs has no signal.
    if (step.do === 'file') handles.use(addAbortListener(signal, () => { void file.cancel().catch(() => {}) }))
  }
  function listen() {
    page.on('dialog', answer).on('download', received)
    return { [Symbol.dispose]() { page.off('dialog', answer).off('download', received) } }
  }
  // The journal gets the shared version. A check can read what the page showed unless the input was withheld.
  function masked(dialog: StepResult['dialog'], shared: boolean) {
    if (!dialog) return
    let { text } = dialog
    for (const value of tab.masked(shared)) text = text.replaceAll(value, '[private]')
    return { text, answer: dialog.answer }
  }
  return {
    listen,
    dialog: (shared: boolean) => masked(dialogs.at(-1), shared),
    // What each of two clicks asked. A single alert that the step doesn't expect is the answer to the second one.
    both: () => (!declared && dialogs.length === 1 ? [undefined, ...dialogs] : dialogs).map(dialog => masked(dialog, true)),
    again() { repeated = true },
    get asked() { return dialogs.length > 0 },
    get unexpected() { return unexpected },
    get download() { return download },
  }
}

async function submission(tab: Tab, view: Look, element: ElementHandle<Element>,
  handles: AsyncDisposableStack, network: Activity, twice: boolean) {
  const { requests } = network.step
  const prior = tab.submissions()
  let box: string | undefined
  let earlier = 0
  // Count requests at the last submit event. A draft saved on blur can use the
  // same URL and never appear in resource timings if the page ignores the body.
  function submitted(button?: string) {
    // The first of two clicks can already move the button, such as with a note that the page is busy.
    if (twice && box) return
    box = button
    earlier = requests.size
  }
  const observer = handles.use(await element.evaluateHandle(watchForm,
    tab.javaScript ? submitted : undefined, { exposeFunctions: true }))
  if (!tab.javaScript) box = await observer.evaluate(state => state?.box)
  else handles.defer(async () => { await ifPresent(observer.evaluate(state => state?.stop?.())) })
  return () => {
    if (!box) return
    const buttons = all(view.tree).filter(n => n.role === 'button' && boxes.get(n) === box).toArray()
    const button = buttons.length === 1 ? buttons[0]!.name : ''
    if (!button.trim()) return
    const submissions = tab.submissions() - prior
    const native = submissions === 1 || twice && submissions === 2
    if (!native && !tab.javaScript) return
    // Keep this submitter even when a later click submits another form. A
    // lookup can still cause the first form's write when its reply arrives.
    const start = native ? 0 : earlier
    return (): Form => {
      const replies = requests.keys().drop(start).filter(request => !request.redirectedFrom() &&
        (native ? request.isNavigationRequest() : !request.isNavigationRequest() && isWrite(request.method()))).toArray()
      const address = (request: Request) => request.method() + ' ' + request.url()
      // Each of two clicks can send the form, and the page then shows the answer to the second one.
      if (!replies.length || replies.length > (twice ? 2 : 1) || new Set(replies.map(address)).size > 1) return
      let request = replies.at(-1)!
      for (let next = request.redirectedTo(); next && next.method() === request.method(); next = request.redirectedTo()) {
        request = next
      }
      const reply = requests.get(request)
      const status = reply?.status ?? reply?.held?.status
      if (reply?.failed === 'lost' || !status || status >= 500) return
      return { path: view.path, button, outcome: status >= 400 ? 'refused' : 'accepted' }
    }
  }
}

async function send(page: Page, options: { signal: AbortSignal, timeout: number | undefined }, step: BrowserStep | FileStep,
  element?: ElementHandle<Element>, option?: { label: string, value: string }) {
  options.signal.throwIfAborted()
  switch (step.do) {
    case 'back': return page.goBack(options)
    case 'reload': return page.reload(options)
    case 'scroll': return page.evaluate(scrollPage, step.y)
    // Unlike keyboard.press, pressing on the focused element waits for native navigation.
    case 'press': return element!.press(step.key, options)
    case 'click':
    case 'file': return element!.click(options)
    case 'type': return element!.fill(step.text, options)
    case 'choose': return element!.selectOption(option!, options)
    case 'check':
    case 'uncheck': return element!.setChecked(step.do === 'check', options)
  }
}

async function perform(person: Person, step: BrowserStep | FileStep, until?: AbortSignal): Promise<Observation> {
  const tab = await tabFor(person, step.tab, step.do === 'open')
  const { page, typed } = tab
  const signal = until ? AbortSignal.any([tab.signal, until]) : tab.signal
  const initial = tab.documentId()
  const visits = tab.visits()
  const popups = tab.popups()
  const scrollBefore = await page.evaluate(scrollPosition)
  await using handles = new AsyncDisposableStack()
  const seen = events(tab, step, signal, handles)
  using _ = seen.listen()
  let before: Look | undefined
  let view: Look | undefined
  let sent = false
  let optionKeys: string[] | undefined
  let network: Activity | undefined
  let formOutcome: (() => Form) | undefined
  let double: ReturnType<typeof doubleClick> | undefined
  const timing = step.do === 'file' ? undefined : step.timing
  const twice = 'twice' in step && !!step.twice
  const begin = () => handles.use(tab.begin(signal, { typing: step.do === 'type', timed: !!timing, twice }))
  let waiting = false
  async function startInput(visit: Activity) {
    waiting = true
    await timing!.acting()
    waiting = false
    signal.throwIfAborted()
    visit.start()
  }
  async function execute(input: AsyncDisposableStack, previous?: Previous): Promise<StepReply | { retry: Guard }> {
    if (step.do === 'open') {
      network = begin()
      if (timing) await startInput(network)
      sent = true
      await network.navigate(step.path)
      if (!timing) view = await person.look(step.tab, signal)
      return { outcome: 'done' }
    }
    before ??= await person.look(step.tab)
    if (step.do === 'scroll' && scrollBefore === step.y) {
      return { outcome: 'not sent', because: 'The page is already at that position.' }
    }
    const target = step.do === 'file' ? step.link : 'role' in step ? step : undefined
    const binding = target && await control(person, step.tab, before, target, input, previous)
    if (binding && 'retry' in binding) return binding
    if (binding && 'because' in binding) return { outcome: 'not sent', ...binding }
    if (binding?.option) optionKeys = [binding.option.label, binding.option.value]
    const element = step.do === 'press' ? input.use(await page.evaluateHandle(focused)) : binding?.element
    const starting = !network
    network ??= begin()
    const form = step.do === 'click' || step.do === 'press'
      ? await submission(tab, binding?.view ?? before, element!, input, network, twice) : undefined

    if (step.do === 'back') {
      // Each tab starts on a blank page, which is not part of the app.
      const { currentIndex, entries } = await tab.session.send('Page.getNavigationHistory')
      const earlier = entries[currentIndex - 1]
      if (!earlier || earlier.url === 'about:blank') return { outcome: 'not sent', because: 'There is no earlier page in this tab.' }
    }

    if (timing && starting) await startInput(network)
    if (tab.visits() !== visits || seen.unexpected || seen.download) {
      return { outcome: 'not sent', because: 'The page changed before the action.' }
    }
    const open = step.do === 'type' && !step.privateInput && binding?.visibleInput
    function hide(text: string) {
      // Show password can change the label, and Back can restore the value in a new document.
      typed.hidden.add(text)
      if (step.do === 'type' && step.privateInput === 'withheld') typed.withheld.add(text)
    }
    if (step.do === 'type' && !open) hide(step.text)
    sent = true
    const stopped = binding?.stopped
    // In a group only a reply that we hold may bring the control back, so don't wait for it until the end of the run.
    const limited = binding && network.timeout === 0
    const options = { signal: stopped ? AbortSignal.any([signal, stopped]) : signal, timeout: limited ? controlTimeout : network.timeout }
    let failure: unknown
    try {
      if (twice) {
        double = doubleClick(tab, network.step.requests, seen)
        await double.click(element!, () => ifPresent(binding!.used()), input, options)
      } else await send(page, options, step, element, binding?.option)
    } catch (error) {
      failure = error
    }
    const guard = binding?.guard
    // A prevented check throws because the box stayed as it was. The guard also knows
    // whether the page replaced the control before any input reached it.
    if (guard) {
      const block = await ifPresent(guard.evaluate(state => state.blocked)) ?? stopped?.reason
      if (block) {
        const problem = refusal(block, guard)
        if ('retry' in problem) return problem
        return { outcome: 'not sent', ...problem }
      }
    }
    if (failure) {
      if (!limited) throw failure
      if (await ifPresent(binding.used()) === false) return { outcome: 'not sent', because: 'The control could not be reached.' }
      // An input that has arrived can still wait for the next page or keep this one busy.
      if (!(failure instanceof errors.TimeoutError)) throw failure
    }
    await network.settle()
    if (network.unconfirmed()) return { outcome: 'unknown', because: unanswered }
    if (step.do === 'file' && !seen.unexpected) {
      if (!seen.download && tab.documentId() !== initial) {
        return { outcome: 'unknown', mismatch: true, because: 'The link opened a page instead of a file.' }
      }
      const download = seen.download ?? await page.waitForEvent('download', { signal })
      await download.saveAs(step.destination)
    }
    if (step.do === 'type') {
      // The app can hide the field while somebody types, or put another in its place. Its label or row can change with the text.
      const after = await ifPresent(element!.evaluate(afterTyping, privateFields))
      if (!open || !after?.visible) {
        if (open) hide(step.text)
        if (after?.length && after.length < step.text.length) hide(step.text.slice(0, after.length))
        return { outcome: 'done' }
      }
      typed.open.add(step.text)
      return { outcome: 'done', visibleInput: true }
    }
    formOutcome = form?.()
    const observed = formOutcome?.()
    return observed ? { outcome: 'done', form: observed } : { outcome: 'done' }
  }

  let result: StepReply
  try {
    let limit: AbortSignal | undefined
    let previous: Previous | undefined
    for (;;) {
      await using input = new AsyncDisposableStack()
      const attempt = await execute(input, previous)
      if (!('retry' in attempt)) {
        result = attempt
        break
      }
      sent = false
      limit ??= AbortSignal.timeout(controlTimeout)
      if (limit.aborted || signal.aborted || tab.visits() !== visits || seen.unexpected || seen.download) {
        result = { outcome: 'not sent', ...controlChanged }
        break
      }
      // Release the detached rows and their listeners. Only the original comparison
      // stays in the page, including any field values that must never leave it.
      previous = handles.use(await attempt.retry.evaluateHandle(({ initial, original, pointed }) => ({ initial, original, pointed })))
    }
  } catch (error) {
    if (waiting) throw error
    tab.signal.throwIfAborted()
    result = sent
      ? { outcome: 'unknown', because: page.isClosed() ? 'The page closed during the action.' : 'The browser could not confirm the action.' }
      : { outcome: 'not sent', because: 'The page or control changed before the action.' }
  }
  if (timing && sent && network) timing.observe(network.requests(), network.step.live)
  view ??= await ifPresent(person.look(step.tab, signal))
  const scrollAfter = await ifPresent(page.evaluate(scrollPosition))
  tab.signal.throwIfAborted()
  const loaded = initial !== tab.documentId()
  // A download can be the first thing in a tab, with no previous page to read.
  if (!view && sent) result = { outcome: 'unknown', because: 'The page could not be read after the action.' }
  if (seen.unexpected) result = { ...interrupted }
  else if (view && tab.popups() !== popups) result.observed = 'A new tab opened.'
  else if (seen.download) result.observed = downloadStarted
  if (view) {
    result.after = pageState(view, network?.step.requests, twice)
    result.changed = loaded || before?.text !== view.text
  }
  if (optionKeys) result.optionKeys = optionKeys
  let dialog = seen.dialog(true)
  if (double?.over && !seen.unexpected) {
    const [asked, next] = seen.both()
    result.first = { outcome: 'done', dialog: asked }
    result.unproven = double.unproven
    dialog = next
  }
  const reply: Observation = {
    result: { ...result, loaded, scrollBefore, scrollAfter, dialog }, view, dialogForCheck: seen.dialog(false),
    requested: network?.step.requested ?? false, live: network?.step.live ?? false,
    // A clock beside the control says nothing about it. Only whether it can be used now counts.
    retryable: result.outcome === 'not sent' && tab.late.waiting &&
      (!!result.blockedBy || !!view && 'role' in step && await ifPresent(unavailable(page, view, step, handles)) === true),
  }
  tab.onArrival(view, seen.listen, async (delivered, last = view) => {
    if (!view || !last || reply.result.outcome !== 'done') return reply
    const final = delivered ? await ifPresent(person.look(step.tab, signal)) : view
    tab.signal.throwIfAborted()
    const { form, visibleInput, ...details } = reply.result
    if (!final) return { ...reply, view: undefined, result: { ...details, outcome: 'unknown', because: 'The page could not be read after the action.' } }
    // The first action owns its immediate effect and any change on delivery, excluding the actions in between.
    const loaded = details.loaded || delivered && last.documentNumber !== final.documentNumber
    const changed = loaded || details.changed || delivered && last.text !== final.text
    const notLoaded = without(final.notLoaded, last.notLoaded, view.notLoaded)
    const scriptErrors = without(final.scriptErrors, last.scriptErrors, view.scriptErrors)
    const effect = { ...details, loaded, changed, dialog: seen.dialog(true), after: pageState({ ...final, notLoaded, scriptErrors }, network?.step.requests) }
    if (seen.unexpected) return { ...reply, view: final, result: { ...effect, ...interrupted } }
    if (network?.unconfirmed()) return { ...reply, view: final, result: { ...effect, outcome: 'unknown', because: unanswered } }
    const observed = formOutcome?.()
    return { ...reply, view: final, dialogForCheck: seen.dialog(false),
      result: { ...effect, ...(visibleInput && { visibleInput }), ...(observed && { form: observed }) } }
  })
  return reply
}

export function act(person: Person, step: BrowserStep, until?: AbortSignal) {
  return perform(person, step, until)
}

export function file(person: Person, link: PageNode, destination: string, tab?: string, until?: AbortSignal) {
  if (link.role !== 'link') throw new Error('Expected a download link')
  return perform(person, { do: 'file', link, destination, tab }, until)
}
