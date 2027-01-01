import { isDeepStrictEqual } from 'node:util'
import type { Step } from '@vostride/protocol/cases'
import type { ElementHandle, JSHandle, Page } from 'playwright-core'
import { tabFor, type Look, type PageNode, type Person } from './context.ts'
import { boxes } from './look.ts'
import { atBox, guardBinding, obstruction, optionFor, saveScroll } from './page/controls.ts'
import { nodes as all, noRow, scope } from './scope.ts'

export { all }

type Action = Extract<Step, { role: string }>
type Role = Parameters<Page['getByRole']>[0]
type ElementRef = ElementHandle<Element>
export type Guard = JSHandle<ReturnType<typeof guardBinding>>
export type Previous = JSHandle<Pick<ReturnType<typeof guardBinding>, 'initial' | 'original' | 'pointed'>>
export const controlTimeout = 5000
export const controlChanged = { because: 'The control or its record changed before the action.' }

// Only a candidate for the second reading. The browser must also confirm
// that the extra words came from a hint or another button.
function retains(before?: string, after?: string) {
  if (before === after) return true
  if (!before || !after || after.length <= before.length) return false
  let from = 0
  for (const word of before.split(' ')) {
    const at = after.indexOf(word, from)
    if (at === -1) return false
    from = at + word.length
  }
  return true
}

// Adapted from agent-qa 0.3.16's strict-match and binding checks.
function same(a: PageNode, b: PageNode, pointed = false) {
  if (a.role !== b.role || a.url !== b.url || !isDeepStrictEqual(a.headings, b.headings)) return false
  return pointed ? retains(a.name, b.name) && retains(a.record, b.record) : a.name === b.name && a.record === b.record
}

function select(view: Look, target: Action | PageNode) {
  if (!('do' in target)) return all(view.tree).filter(n => same(n, target)).take(2).toArray()
  const place = scope(view.tree, target.in)
  if (place.because !== undefined) return { because: place.because }
  const found = all(view.tree).filter(n => n.role === target.role && n.name === target.name && place.matches(n)).take(2).toArray()
  if (!found.length && target.in?.record && !all(view.tree).some(place.matches)) return { because: noRow(target.in.record), missing: true }
  return found
}

function reselect(view: Look, target: Action | PageNode, node: PageNode, pointed: boolean) {
  const found = select(view, target)
  if ('because' in found) {
    if (!found.missing) return
  } else if (found.length) {
    if (found.length === 1 && same(node, found[0]!, pointed)) return found[0]
    return
  }
  if (!pointed) return
  // A hint can become part of the name, or the whole list item used as a selector.
  const place = 'do' in target ? target.in : undefined
  const whole = 'because' in found && place?.record !== undefined && place.record === node.record
  const within = scope(view.tree, whole ? { heading: place.heading } : place)
  if (within.because !== undefined) return
  const [match, other] = all(view.tree).filter(current => within.matches(current) && same(node, current, true)).take(2)
  if (!match || other) return
  // The expanded name or record must still be unique.
  const fresh = select(view, 'do' in target
    ? { ...target, name: match.name, in: whole ? { ...place, record: match.record } : place }
    : match)
  if (!('because' in fresh) && fresh.length === 1 && fresh[0] === match) return match
}

// Reading order can differ from DOM order. Pin the actual element, never an index for later lookup.
async function pin(page: Page, node: PageNode, handles: AsyncDisposableStack) {
  const elements = await page.getByRole(node.role as Role, { name: node.name, exact: true }).elementHandles() as ElementRef[]
  handles.defer(async () => { await Promise.all(elements.map(element => element.dispose())) })
  const index = await page.evaluate(atBox, { elements, box: boxes.get(node) })
  return elements[index]
}

// Two matches are ambiguous even if both are disabled until the reply arrives.
export async function unavailable(page: Page, view: Look, target: Action, handles: AsyncDisposableStack) {
  const found = select(view, target)
  if ('because' in found) return !!found.missing
  if (found.length !== 1) return !found.length
  const node = found[0]!
  if (node.disabled) return true
  // A list can stay enabled when just one option goes away. A read-only field also looks enabled.
  if (target.do !== 'choose' && target.do !== 'type') return false
  const element = await pin(page, node, handles)
  if (!element) return false
  if (target.do === 'type') return !(await element.isEditable())
  const choice = await element.evaluate(optionFor, target.option)
  return !!choice.offered || !!choice.disabled
}

function already(node: PageNode, step: Action | PageNode) {
  if (!('do' in step)) return
  if (step.do === 'type' && node.value === step.text) return 'The field already has that value.'
  if (step.do === 'check' && node.checked === true) return 'The control is already checked.'
  if (step.do === 'uncheck' && node.checked === false) return 'The control is already unchecked.'
}

function covered(blockedBy: string) {
  return { because: 'The control is covered by ' + blockedBy + '.', blockedBy }
}

export function refusal(block: NonNullable<ReturnType<typeof guardBinding>['blocked']>, guard: Guard) {
  if (block === 'detached') return { retry: guard }
  return block === 'changed' ? controlChanged : covered(block.blockedBy)
}

async function reachable(element: ElementRef, cover: JSHandle<ReturnType<typeof obstruction>>, signal: AbortSignal, trial: boolean) {
  try {
    if (!(await element.isEnabled())) return { because: 'The control is disabled.' }
    const blockedBy = await cover.evaluate(read => read())
    if (blockedBy) return covered(blockedBy)
    // Even a trial click moves the pointer and can fire the app's hover handlers.
    if (trial) await element.scrollIntoViewIfNeeded({ timeout: controlTimeout, signal })
    else await element.hover({ timeout: controlTimeout, signal })
  } catch {
    signal.throwIfAborted()
    const blockedBy = await cover.evaluate(read => read())
    if (blockedBy) return covered(blockedBy)
    return { because: 'The control could not be reached.' }
  }
}

// A reading may ask for each of several buttons. Each node comes straight from that reading's tree.
export async function clickable(person: Person, node: PageNode, tab?: string) {
  const { page, signal } = await tabFor(person, tab)
  await using handles = new AsyncDisposableStack()
  const element = await pin(page, node, handles)
  if (!element) throw new Error('The control changed while reading it.')
  const saved = handles.use(await element.evaluateHandle(saveScroll))
  handles.defer(async () => { await saved.evaluate(restore => restore()) })
  const cover = handles.use(await element.evaluateHandle(obstruction))
  const problem = await reachable(element, cover, signal, true)
  const view = await person.look(tab)
  const box = await element.evaluate(node => {
    const { x, y, width, height } = node.getBoundingClientRect()
    return [x, y, width, height].map(Math.round).join()
  })
  if (!all(view.tree).some(current => same(current, node) && boxes.get(current) === box)) {
    throw new Error('The control changed while reading it.')
  }
  const blockedBy = problem && 'blockedBy' in problem ? problem.blockedBy : await cover.evaluate(read => read())
  if (problem || blockedBy || !(await element.isVisible())) return { clickable: false, blockedBy }
  return { clickable: true }
}

export async function control(person: Person, tab: string | undefined, before: Look, target: Action | PageNode,
  handles: AsyncDisposableStack, previous?: Previous) {
  const found = select(before, target)
  if ('because' in found) return { because: found.because }
  const what = target.role + ' “' + target.name + '”'
  if (!found.length) return { because: 'There is no matching ' + what + '.' }
  if (found.length > 1) return { because: 'More than one ' + what + ' matches.' }
  const node = found[0]!
  const reason = already(node, target)
  if (reason) return { because: reason }
  const { page, signal } = await tabFor(person, tab)
  // Both a moved control and a replacement need a fresh, unique match to the first reading.
  async function locate(view: Look, pointed: boolean) {
    const limit = AbortSignal.timeout(700)
    for (;;) {
      if (view.path !== before.path) return
      const match = view === before ? node : reselect(view, target, node, pointed)
      if (!match) return
      const element = await pin(page, match, handles)
      if (element) return { view, element, match }
      if (limit.aborted) return
      view = await person.look(tab)
    }
  }
  const first = await locate(previous ? await person.look(tab) : before, !!previous)
  if (!first) return controlChanged
  const { element } = first
  const cover = handles.use(await element.evaluateHandle(obstruction))
  const guard = handles.use(await element.evaluateHandle(guardBinding, { coveredBy: cover, previous }))
  handles.defer(async () => {
    try {
      await guard.evaluate(state => state.stop())
    } catch {
      // Navigation already removed the listener.
    }
  })
  if (await guard.evaluate(state => state.unclear)) {
    await page.mouse.move(-1, -1)
    await guard.evaluate(state => state.compare())
  }
  // If the pointer is still on the replacement, moving it again can cause another refresh.
  if (!previous || !await guard.evaluate(state => state.hovered())) {
    const problem = await reachable(element, cover, signal, false)
    if (problem) {
      if ('blockedBy' in problem || await element.evaluate(node => node.isConnected)) return problem
      return { retry: guard }
    }
  }

  // Scrolling and hovering can reveal a cover, change a heading or put another row in this one's place.
  const blocked = await guard.evaluate(state => {
    state.watch()
    return state.blocked
  })
  if (blocked) return refusal(blocked, guard)
  const current = await locate(await person.look(tab), true)
  if (!current) return controlChanged
  const { view, match: fresh } = current
  const comparison = { first: element, now: current.element, extra: !same(node, fresh) }
  const block = await guard.evaluate((state, { first, now, extra }) =>
    state.blocked ?? (first !== now || extra && !state.revealed() ? 'changed' : undefined), comparison)
  if (block) return refusal(block, guard)
  const blockedBy = await cover.evaluate(read => read())
  if (blockedBy) return covered(blockedBy)
  const achieved = already(fresh, target)
  if (achieved) return { because: achieved }
  if (fresh.disabled) return { because: 'The control is disabled.' }
  if (await guard.evaluate(state => state.stale())) {
    // Perhaps the row has only moved away from the pointer, and an icon that needs it is gone. Point at it again.
    const lost = await reachable(element, cover, signal, false)
    const block = await guard.evaluate(state => state.blocked)
    if (block) return refusal(block, guard)
    if (lost) return lost
    if (await guard.evaluate(state => state.stale())) return controlChanged
  }
  const used = () => guard.evaluate(state => state.used)
  if ('do' in target) {
    if (target.do === 'choose') {
      const choice = await element.evaluate(optionFor, target.option)
      if (choice.because) return {
        because: choice.because,
        ...(choice.offered && { absentUnder: target.name, optionKeys: choice.offered }),
      }
      return { element, used, option: choice.option }
    }
    if (target.do === 'type') {
      if (!(await element.isEditable())) return { because: 'The field is not editable.' }
      // A private field has no readable value, even when empty. Check both snapshots in case the type changed.
      return { element, used, visibleInput: node.value !== undefined && fresh.value !== undefined }
    }
    if ((target.do === 'check' || target.do === 'uncheck') && node.checked === undefined) {
      return { because: 'The control cannot be checked.' }
    }
  }
  // Playwright waits for a hidden or covered control to return. Stop at the first refusal.
  const stopped = new AbortController()
  void guard.evaluate(state => state.stopped).then(reason => {
    if (reason && reason !== 'detached') stopped.abort(reason)
  }, () => {}) // A navigation removes the observer.
  return { element, used, guard, view, stopped: stopped.signal }
}
