// Playwright serializes this function into the page, so every helper lives in its body, and the
// element arrives untyped and is checked, since the exported signature names no DOM type.
// The generation of its frame's document is read first so that, given `generation`, the read
// returns it alone, before it reads or scrolls anything, when it is not the expected one or the
// caller already knows the check refuses.
// An offset point is judged only in an alignment where it is in the view and the target is in the
// page's stack there: one a scroll pane clips is not on the target, and Playwright's own action
// scrolls to the point itself. A target that takes no pointer input, by its own `pointer-events` or
// outside the top native modal dialog, is in no stack, so it is judged wherever the point is in the
// view.
// Each arm registers the witness's one counting function again: the browser keeps it as one
// listener, and that restores it after `document.open()` removed it.
export function readTargetState(
  target: unknown,
  args: {
    role: string
    kind?: 'pointer' | 'hover' | 'entry' | 'select' | 'focus'
    offset?: { x: number; y: number }
    generation?: { expected?: number; candidate: number; refused: boolean }
    textBound: number
  },
) {
  let generation: number | null = null
  try {
    const getter = Object.getOwnPropertyDescriptor(Performance.prototype, 'timeOrigin')?.get
    const native: unknown = getter ? getter.call(performance) : null
    if (typeof native === 'number' && Number.isFinite(native)) generation = native
  } catch {
    // The page replaced its `performance` or its `Performance`.
  }
  if (generation === null) {
    try {
      const key = Symbol.for('agent-qa.document-generation')
      const held = Object.getOwnPropertyDescriptor(document, key)
      const value: unknown = held?.value
      const candidate = args.generation?.candidate
      if (held === undefined && typeof candidate === 'number' && Number.isFinite(candidate)) {
        Object.defineProperty(document, key, { value: candidate })
        generation = candidate
      } else if (typeof value === 'number' && Number.isFinite(value)) {
        generation = value
      }
    } catch {
      // A document that takes no new property has no generation.
    }
  }
  const expected = args.generation
  if (
    expected !== undefined
    && (expected.refused || generation === null || generation !== expected.expected)
  ) {
    return { generation }
  }
  if (!(target instanceof Element)) return { generation }
  const ARIA_DISABLED_ROLES = [
    'application', 'button', 'composite', 'gridcell', 'group', 'input', 'link', 'menuitem',
    'scrollbar', 'separator', 'tab', 'checkbox', 'columnheader', 'combobox', 'grid', 'listbox',
    'menu', 'menubar', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'radiogroup', 'row',
    'rowheader', 'searchbox', 'select', 'slider', 'spinbutton', 'switch', 'tablist', 'textbox',
    'toolbar', 'tree', 'treegrid', 'treeitem',
  ]
  const NATIVE_CONTROLS = ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'OPTGROUP']

  const parentOf = (node: Element): Element | null =>
    node.parentElement ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null)

  const editable = (el: Element): boolean => el instanceof HTMLElement && el.isContentEditable
  const controlOf = (node: Element): Element => {
    let el = node
    if (!el.matches('input, textarea, select') && !editable(el)) {
      el = el.closest('button, [role=button], [role=checkbox], [role=radio]') ?? el
    }
    const control = 'a, input, textarea, button, select, [role=link], [role=button], '
      + '[role=checkbox], [role=radio]'
    if (!el.matches(control) && !editable(el)) {
      const label = el.closest('label')
      if (label?.control) el = label.control
    }
    return el
  }

  const nativelyDisabled = (el: Element): boolean => {
    if (!NATIVE_CONTROLS.includes(el.tagName)) return false
    if (el.hasAttribute('disabled')) return true
    if (el.tagName === 'OPTION' && el.closest('optgroup[disabled]')) return true
    const fieldset = el.closest('fieldset[disabled]')
    if (!fieldset) return false
    const legend = fieldset.querySelector(':scope > legend')
    return !legend || !legend.contains(el)
  }

  const ariaDisabledInChain = (el: Element): boolean => {
    for (let node: Element | null = el; node; node = parentOf(node)) {
      const value = (node.getAttribute('aria-disabled') ?? '').toLowerCase()
      if (value === 'true') return true
      if (value === 'false') return false
    }
    return false
  }

  // The entry's role stands for the target itself; a control it was retargeted to is read by its
  // own role attribute, or as a native control.
  const supportsAriaDisabled = (el: Element): boolean => {
    if (el === target) return ARIA_DISABLED_ROLES.includes(args.role)
    const explicit = el.getAttribute('role')?.trim().split(/\s+/)[0]
    if (explicit) return ARIA_DISABLED_ROLES.includes(explicit)
    return NATIVE_CONTROLS.includes(el.tagName)
  }

  const control = controlOf(target)
  const disabled = nativelyDisabled(control)
    || (supportsAriaDisabled(control) && ariaDisabledInChain(control))
  const rect = target.getBoundingClientRect()
  const visibleOf = (el: Element): boolean => {
    const r = el.getBoundingClientRect()
    return el.checkVisibility()
      && window.getComputedStyle(el).visibility === 'visible'
      && r.width > 0
      && r.height > 0
  }
  const visible = visibleOf(target)

  const flatParentOf = (node: Element): Element | null =>
    node.assignedSlot ?? node.parentElement
      ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null)
  let inert = false
  for (let node: Element | null = target; node && !inert; node = flatParentOf(node)) {
    inert = node.hasAttribute('inert')
  }

  // Read-only as Playwright's editable check reads it, on the control the element stands for.
  const READONLY_ROLES = [
    'checkbox', 'combobox', 'grid', 'gridcell', 'listbox', 'radiogroup', 'slider', 'spinbutton',
    'textbox', 'columnheader', 'rowheader', 'searchbox', 'switch', 'treegrid',
  ]
  const textKind = args.kind === 'entry' || args.kind === 'select' || args.kind === 'focus'
  const readOnlyOf = (el: Element): boolean => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) return el.hasAttribute('readonly')
    const role = el === target ? args.role : el.getAttribute('role')?.trim().split(/\s+/)[0] ?? ''
    return READONLY_ROLES.includes(role) && el.getAttribute('aria-readonly') === 'true'
  }
  const readOnly = textKind && readOnlyOf(control)

  // The frame elements up to the top frame, innermost first, while each parent is of this origin:
  // a parent of another origin gives no frame element.
  const frames: Element[] = []
  let top = true
  try {
    for (let view: Window = window; view !== view.top;) {
      const frame = view.frameElement
      const parent = frame?.ownerDocument.defaultView
      if (!frame || !parent) {
        top = false
        break
      }
      frames.push(frame)
      view = parent
    }
  } catch {
    top = false
  }
  // Up the flat tree in any frame: an element of a parent frame is no instance of this frame's
  // classes, so a shadow root is found as the root that is not the document.
  const upAcross = (node: Element): Element | null => {
    if (node.assignedSlot) return node.assignedSlot
    if (node.parentElement) return node.parentElement
    const root = node.getRootNode()
    return root !== node.ownerDocument && 'host' in root ? (root as ShadowRoot).host : null
  }
  const origin = (): { x: number; y: number } | null => {
    if (!top) return null
    let x = 0
    let y = 0
    for (const frame of frames) {
      const view = frame.ownerDocument.defaultView
      if (!view) return null
      const style = view.getComputedStyle(frame)
      const r = frame.getBoundingClientRect()
      x += r.left + frame.clientLeft + (Number.parseFloat(style.paddingLeft) || 0)
      y += r.top + frame.clientTop + (Number.parseFloat(style.paddingTop) || 0)
    }
    return { x, y }
  }

  const boxOf = (r: DOMRect) => ({ x: r.x, y: r.y, width: r.width, height: r.height })
  const facts = { generation, disabled, visible, inert, ...(textKind ? { readOnly } : {}) }
  if (
    !visible
    || inert
    || (disabled && args.kind !== 'hover')
    || (readOnly && args.kind === 'entry')
  ) {
    return { box: boxOf(rect), origin: origin(), ...facts, scrolled: false }
  }

  const within = (container: Element, node: Element): boolean => {
    for (let at: Element | null = node; at; at = flatParentOf(at)) {
      if (at === container) return true
    }
    return false
  }
  const ours = (el: Element) => el.closest('[data-agent-qa-internal]') !== null
  const tidy = (text: string | null) =>
    (text ?? '').replace(/\s+/g, ' ').trim().slice(0, args.textBound)
  const roleOf = (el: Element): string => {
    const explicit = el.getAttribute('role')?.trim().split(/\s+/)[0]
    if (explicit) return explicit.slice(0, args.textBound)
    return el.localName === 'dialog' ? 'dialog' : el.localName.slice(0, args.textBound)
  }
  const shownText = (el: Element): string => (el instanceof HTMLElement ? tidy(el.innerText) : '')
  const labelOf = (el: Element): string => {
    const own = tidy(el.getAttribute('aria-label'))
    if (own) return own
    const ids = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean)
    const root = el.getRootNode()
    const scope = root instanceof Document || root instanceof ShadowRoot ? root : document
    return tidy(ids.map((id) => scope.getElementById(id)?.textContent ?? '').join(' '))
  }
  const named = (el: Element, name: string) =>
    name ? { role: roleOf(el), name } : { role: roleOf(el) }

  // Every element of this frame that matches, through open shadow roots, in tree order.
  const allOf = (selector: string): Element[] => {
    const found: Element[] = []
    const visit = (root: Document | ShadowRoot) => {
      for (const el of Array.from(root.querySelectorAll('*'))) {
        if (el.matches(selector)) found.push(el)
        if (el.shadowRoot) visit(el.shadowRoot)
      }
    }
    visit(document)
    return found
  }

  // Outside the top native modal dialog, everything is inert to the browser, a popover shown from
  // outside it included. With several open, the top one is the one the page answers with at a
  // dialog's middle, since inert content is never hit; the page is asked from the document down
  // through each open shadow root the answer holds.
  const deepHitAt = (x: number, y: number): Element | null => {
    let root: Document | ShadowRoot = document
    let found: Element | null = null
    for (;;) {
      const inner: Element | undefined = root.elementsFromPoint(x, y).find((el) => !ours(el))
      if (!inner) break
      found = inner
      if (!inner.shadowRoot || inner.shadowRoot === root) break
      root = inner.shadowRoot
    }
    return found
  }
  const topNativeModal = (): Element | undefined => {
    const open = allOf('dialog:modal')
    if (open.length <= 1) return open[0]
    for (const dialog of open) {
      const r = dialog.getBoundingClientRect()
      const x = Math.min(Math.max(Math.round(r.left + r.width / 2), 0), window.innerWidth - 1)
      const y = Math.min(Math.max(Math.round(r.top + r.height / 2), 0), window.innerHeight - 1)
      const hit = deepHitAt(x, y)
      if (!hit) continue
      for (let index = open.length - 1; index >= 0; index--) {
        if (within(open[index], hit)) return open[index]
      }
    }
    return open[open.length - 1]
  }
  if (textKind) {
    const modal = topNativeModal()
    if (modal && !within(modal, target)) {
      return {
        box: boxOf(rect),
        origin: origin(),
        ...facts,
        scrolled: false,
        outsideModal: true,
        blocker: named(modal, labelOf(modal)),
      }
    }
  }

  const offsets = (): number[] => {
    const noted = [window.scrollX, window.scrollY]
    for (let node = flatParentOf(target); node; node = flatParentOf(node)) {
      noted.push(node.scrollLeft, node.scrollTop)
    }
    for (const frame of frames) {
      const view = frame.ownerDocument.defaultView
      if (view) noted.push(view.scrollX, view.scrollY)
      for (let node = upAcross(frame); node; node = upAcross(node)) {
        noted.push(node.scrollLeft, node.scrollTop)
      }
    }
    return noted
  }
  const before = offsets()

  // Playwright's first try: the protocol's scroll-into-view-if-needed, which Chromium's own
  // `scrollIntoViewIfNeeded` matches; elsewhere the nearest edge, which also leaves a target in
  // the view where it is.
  const ifNeeded: unknown = Reflect.get(target, 'scrollIntoViewIfNeeded')
  if (typeof ifNeeded === 'function') ifNeeded.call(target, true)
  else target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })

  // The point the action would press: the middle of the first box of the target inside the view,
  // or the corner of its padding box plus the action's offset.
  const pointOf = (): { x: number; y: number } | null => {
    if (args.offset) {
      const r = target.getBoundingClientRect()
      return {
        x: Math.round(r.left + target.clientLeft + args.offset.x),
        y: Math.round(r.top + target.clientTop + args.offset.y),
      }
    }
    for (const r of Array.from(target.getClientRects())) {
      const left = Math.max(r.left, 0)
      const top = Math.max(r.top, 0)
      const right = Math.min(r.right, window.innerWidth)
      const bottom = Math.min(r.bottom, window.innerHeight)
      if (right - left > 0.99 && bottom - top > 0.99) {
        return { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) }
      }
    }
    return null
  }

  // The roots from the target's side up to the document, asked from the document down, as
  // Playwright's own hit test asks them; agent-qa's own elements are left out.
  const roots: Array<Document | ShadowRoot> = []
  for (let node: Element | null = target; node;) {
    const root = node.getRootNode()
    if (root instanceof Document) {
      roots.push(root)
      break
    }
    if (!(root instanceof ShadowRoot)) break
    roots.push(root)
    node = root.host
  }
  const hitAt = (at: { x: number; y: number }): Element | null => {
    let found: Element | null = null
    for (let index = roots.length - 1; index >= 0; index--) {
      const inner = roots[index].elementsFromPoint(at.x, at.y).find((el) => !ours(el))
      if (!inner) break
      found = inner
      if (index > 0) {
        const next = roots[index - 1]
        if (!(next instanceof ShadowRoot) || inner !== next.host) break
      }
    }
    return found
  }

  const ownLabelOf = (el: Element): Element | null => {
    const label = el.closest('label')
    if (!(label instanceof HTMLLabelElement)) return null
    return label.control === control || label.contains(target) ? label : null
  }
  const judge = (at: { x: number; y: number } | null) => {
    if (!at) return { hit: 'none' as const, cover: null }
    const found = hitAt(at)
    if (!found) return { hit: 'none' as const, cover: null }
    if (found === target) return { hit: 'target' as const, cover: found }
    for (let node = flatParentOf(found); node; node = flatParentOf(node)) {
      if (node === target) return { hit: 'inside' as const, cover: found }
    }
    if (ownLabelOf(found)) return { hit: 'label' as const, cover: found }
    return { hit: 'other' as const, cover: found }
  }

  let hit: 'target' | 'inside' | 'label' | 'other' | 'none' | undefined
  let point: { x: number; y: number } | null = null
  let blocker: { role: string; name?: string; ownLabel?: true } | undefined
  let outsideModal = false
  if (args.kind === 'pointer' || args.kind === 'hover') {
    const ALIGNMENTS = [null, 'end', 'center', 'start'] as const
    const inView = (at: { x: number; y: number }) =>
      at.x >= 0 && at.y >= 0 && at.x < window.innerWidth && at.y < window.innerHeight
    const onTarget = (at: { x: number; y: number }) =>
      roots[0]?.elementsFromPoint(at.x, at.y).some((el) => el === target || within(target, el))
        === true
    const modal = args.offset ? topNativeModal() : undefined
    const takesNoInput = args.offset !== undefined && (
      window.getComputedStyle(target).pointerEvents === 'none'
      || (modal !== undefined && !within(modal, target))
    )
    let judged: ReturnType<typeof judge> | undefined
    for (const alignment of ALIGNMENTS) {
      if (alignment !== null) {
        target.scrollIntoView({ block: alignment, inline: alignment, behavior: 'instant' })
      }
      const at = pointOf()
      if (args.offset && at && (!inView(at) || (!takesNoInput && !onTarget(at)))) continue
      point = at
      judged = judge(at)
      if (judged.hit === 'target' || judged.hit === 'inside') break
    }
    hit = judged?.hit

    const DIALOG = 'dialog, [role=dialog], [role=alertdialog]'
    // The dialog the hit is in, else a dialog it holds, else the nearest name the page states
    // outright, else the text the hit shows; the target's own label is named as itself.
    const nameCover = (cover: Element) => {
      const label = ownLabelOf(cover)
      if (label) return { ...named(label, tidy(label.textContent)), ownLabel: true as const }
      for (let node: Element | null = cover; node; node = parentOf(node)) {
        if (node.matches(DIALOG)) return named(node, labelOf(node))
      }
      const held = cover.querySelector(DIALOG)
      if (held) return named(held, labelOf(held))
      for (let node: Element | null = cover; node; node = parentOf(node)) {
        if (node.hasAttribute('aria-label') || node.hasAttribute('aria-labelledby')) {
          const name = labelOf(node)
          if (name) return named(node, name)
        }
      }
      return named(cover, shownText(cover))
    }
    if ((hit === 'label' || hit === 'other') && judged?.cover) blocker = nameCover(judged.cover)
  } else if (textKind) {
    // The top `aria-modal` dialog is the last visible one in tree order. A target outside it is
    // still reachable where the page answers at its own point with it, something inside it or its
    // label, as in a popup the dialog opened; behind the dialog's backdrop it is not. The point is
    // asked after the scroll, since the page answers only inside the view.
    const dialogs = allOf('[aria-modal="true"]').filter((el) =>
      (roleOf(el) === 'dialog' || roleOf(el) === 'alertdialog') && visibleOf(el))
    const dialog = dialogs[dialogs.length - 1]
    if (dialog && !within(dialog, target)) {
      const answered = judge(pointOf()).hit
      if (answered !== 'target' && answered !== 'inside' && answered !== 'label') {
        outsideModal = true
        blocker = named(dialog, labelOf(dialog))
      }
    }
  }

  const after = offsets()
  const scrolled = after.length !== before.length || after.some((value, i) => value !== before[i])

  let witness = false
  try {
    const key = Symbol.for('agent-qa.input-witness')
    if (Object.getOwnPropertyDescriptor(window, key) === undefined) {
      const made = {
        count: 0,
        tally: () => {
          made.count += 1
        },
      }
      Object.defineProperty(window, key, { value: made, configurable: true })
    }
    const counter: unknown = Object.getOwnPropertyDescriptor(window, key)?.value
    if (counter && typeof counter === 'object') {
      const tally: unknown = Reflect.get(counter, 'tally')
      if (typeof tally === 'function' && typeof Reflect.get(counter, 'count') === 'number') {
        const INPUT_EVENTS = [
          'pointermove', 'mousemove', 'pointerdown', 'mousedown', 'mouseup', 'click', 'dblclick',
          'contextmenu', 'keydown', 'keyup', 'beforeinput', 'input', 'change', 'focusin',
        ]
        for (const type of INPUT_EVENTS) {
          window.addEventListener(type, tally as EventListener, { capture: true, passive: true })
        }
        witness = Reflect.set(counter, 'count', 0)
      }
    }
  } catch {
    // A window that takes no new property has no witness.
  }

  return {
    box: boxOf(target.getBoundingClientRect()),
    origin: origin(),
    ...facts,
    scrolled,
    witness,
    ...(textKind ? { outsideModal } : {}),
    ...(hit !== undefined ? { hit, point } : {}),
    ...(blocker !== undefined ? { blocker } : {}),
  }
}

// In a parent frame, on the iframe element that holds a pointer target's frame: is the page's
// answer at the point the action would press that iframe? The point arrives in the child frame's
// viewport and is converted by the iframe's box plus its border and padding, then rounded. The
// page is asked through the root chain from the iframe's side, with agent-qa's own elements left
// out, as the target's own read asks it. Anything else there is named as that read names a cover.
// A point outside this frame's view cannot be judged and answers null, as does one where the iframe
// is not in the page's stack, as where a scroll pane clips it, while the iframe could take pointer
// input. One that takes none (its `pointer-events`, an `inert` ancestor, or outside the top native
// modal dialog) is in no stack, so its point is judged. It scrolls nothing.
export function readFrameHit(
  frameElement: unknown,
  args: { point: { x: number; y: number }; textBound: number },
) {
  if (!(frameElement instanceof Element)) return null
  const el = frameElement
  const { point } = args
  const style = window.getComputedStyle(el)
  const r = el.getBoundingClientRect()
  const at = {
    x: Math.round(point.x + r.left + el.clientLeft + (Number.parseFloat(style.paddingLeft) || 0)),
    y: Math.round(point.y + r.top + el.clientTop + (Number.parseFloat(style.paddingTop) || 0)),
  }
  if (at.x < 0 || at.y < 0 || at.x >= window.innerWidth || at.y >= window.innerHeight) return null

  const parentOf = (node: Element): Element | null =>
    node.parentElement ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null)
  const roots: Array<Document | ShadowRoot> = []
  for (let node: Element | null = el; node;) {
    const root = node.getRootNode()
    if (root instanceof Document) {
      roots.push(root)
      break
    }
    if (!(root instanceof ShadowRoot)) break
    roots.push(root)
    node = root.host
  }
  const ours = (found: Element) => found.closest('[data-agent-qa-internal]') !== null
  if (!roots[0]?.elementsFromPoint(at.x, at.y).includes(el)) {
    const flatParentOf = (node: Element): Element | null =>
      node.assignedSlot ?? node.parentElement
        ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null)
    const within = (container: Element, node: Element): boolean => {
      for (let up: Element | null = node; up; up = flatParentOf(up)) {
        if (up === container) return true
      }
      return false
    }
    let inert = false
    for (let node: Element | null = el; node && !inert; node = flatParentOf(node)) {
      inert = node.hasAttribute('inert')
    }
    const open: Element[] = []
    const visit = (root: Document | ShadowRoot) => {
      for (const node of Array.from(root.querySelectorAll('*'))) {
        if (node.matches('dialog:modal')) open.push(node)
        if (node.shadowRoot) visit(node.shadowRoot)
      }
    }
    visit(document)
    // With several open, the top one is the one the page answers with at a dialog's middle.
    const deepHitAt = (x: number, y: number): Element | null => {
      let root: Document | ShadowRoot = document
      let hit: Element | null = null
      for (;;) {
        const inner: Element | undefined = root.elementsFromPoint(x, y).find((node) => !ours(node))
        if (!inner) break
        hit = inner
        if (!inner.shadowRoot || inner.shadowRoot === root) break
        root = inner.shadowRoot
      }
      return hit
    }
    const topModal = (): Element | undefined => {
      if (open.length <= 1) return open[0]
      for (const dialog of open) {
        const box = dialog.getBoundingClientRect()
        const x = Math.min(Math.max(Math.round(box.left + box.width / 2), 0), window.innerWidth - 1)
        const y = Math.min(Math.max(Math.round(box.top + box.height / 2), 0), window.innerHeight - 1)
        const hit = deepHitAt(x, y)
        if (!hit) continue
        for (let index = open.length - 1; index >= 0; index--) {
          if (within(open[index], hit)) return open[index]
        }
      }
      return open[open.length - 1]
    }
    const modal = topModal()
    const takesNoInput = style.pointerEvents === 'none'
      || inert
      || (modal !== undefined && !within(modal, el))
    if (!takesNoInput) return null
  }
  let found: Element | null = null
  for (let index = roots.length - 1; index >= 0; index--) {
    const inner = roots[index].elementsFromPoint(at.x, at.y).find((candidate) => !ours(candidate))
    if (!inner) break
    found = inner
    if (index > 0) {
      const next = roots[index - 1]
      if (!(next instanceof ShadowRoot) || inner !== next.host) break
    }
  }
  if (found === el) return { hit: true, point: at }
  if (!found) return { hit: false, point: at }

  const tidy = (text: string | null) =>
    (text ?? '').replace(/\s+/g, ' ').trim().slice(0, args.textBound)
  const roleOf = (node: Element): string => {
    const explicit = node.getAttribute('role')?.trim().split(/\s+/)[0]
    if (explicit) return explicit.slice(0, args.textBound)
    return node.localName === 'dialog' ? 'dialog' : node.localName.slice(0, args.textBound)
  }
  const labelOf = (node: Element): string => {
    const own = tidy(node.getAttribute('aria-label'))
    if (own) return own
    const ids = (node.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean)
    const root = node.getRootNode()
    const scope = root instanceof Document || root instanceof ShadowRoot ? root : document
    return tidy(ids.map((id) => scope.getElementById(id)?.textContent ?? '').join(' '))
  }
  const named = (node: Element, name: string) =>
    name ? { role: roleOf(node), name } : { role: roleOf(node) }
  const DIALOG = 'dialog, [role=dialog], [role=alertdialog]'
  // The dialog the hit is in, else a dialog it holds, else the nearest name the page states
  // outright, else the text the hit shows.
  const nameCover = (cover: Element) => {
    for (let node: Element | null = cover; node; node = parentOf(node)) {
      if (node.matches(DIALOG)) return named(node, labelOf(node))
    }
    const held = cover.querySelector(DIALOG)
    if (held) return named(held, labelOf(held))
    for (let node: Element | null = cover; node; node = parentOf(node)) {
      if (node.hasAttribute('aria-label') || node.hasAttribute('aria-labelledby')) {
        const name = labelOf(node)
        if (name) return named(node, name)
      }
    }
    return named(cover, cover instanceof HTMLElement ? tidy(cover.innerText) : '')
  }
  return { hit: false, point: at, blocker: nameCover(found) }
}
