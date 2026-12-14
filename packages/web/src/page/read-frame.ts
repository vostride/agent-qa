interface ReadFrameBox {
  x: number
  y: number
  width: number
  height: number
}

interface ReadFrameNode {
  role: string
  box: ReadFrameBox | null
  // For a node whose box is all zero: the index of the first node under it whose box is not.
  descendant?: number
}

export interface ReadFramePayload {
  nodes: ReadFrameNode[]
  // The element the call is handed is the node's own: its record is the one returned.
  handed?: boolean
  // The frame's snapshot starts at the document element; otherwise at the body, as a child
  // frame's does.
  documentRoot?: boolean
  // What the read stores as the document's token where the native generation read gives none.
  candidate?: number
}

interface ReadOption {
  label: string
  value: string
}

export interface FrameRecord {
  tag: string
  inputType: string | null
  autocomplete: string[]
  enabled: boolean
  focused: boolean
  visible: boolean
  testId: string | null
  ariaLabel: string | null
  placeholder: string | null
  title: string | null
  valuenow: string | null
  valuemin: string | null
  valuemax: string | null
  value?: string
  selectedOptions?: ReadOption[]
  multiple?: boolean
  valuetext?: string
  ariaChecked: string | null
  ariaPressed: string | null
  ariaExpanded: string | null
  ariaSelected: string | null
  checked?: boolean
  indeterminate?: boolean
  selected?: boolean
  open?: boolean
  // An input or a textarea whose display computes inline: Playwright prints no space after its
  // value.
  inline?: boolean
  // A native modal dialog, or a shown dialog or alertdialog with aria-modal="true"; only when true.
  modal?: boolean
  setSize?: string
  rowCount?: string
  colCount?: string
  // Busy includes this element. holdsBusy covers only its descendants in the walk.
  busy?: true
  holdsBusy?: true
  inset?: { x: number; y: number }
}

interface FrameRead {
  records: (FrameRecord | null)[]
  elementCount: number
  busyRegions: number
  // The frame's document: its `performance.timeOrigin`, or where that gives no finite number the
  // token agent-qa keeps on the document; compared for equality only.
  generation: number | null
}

// One record per payload node, in order, and null for a node the walk could not match; with a
// payload that says so, the one record of the element a locator's evaluate hands it. Beside the
// records, the generation of the document the call ran in. Self-contained, because Playwright
// sends its source into the frame. A locator's evaluate hands the element first, so the payload is
// always the last argument.
export function readFrame(...args: [ReadFramePayload] | [unknown, ReadFramePayload]): FrameRead {
  const payload = args.length === 2 ? args[1] : args[0]
  // Through the prototype's getter, so a page that shadows the property cannot make two of its
  // documents read alike; where that gives no finite number, the token kept on the document,
  // stored from the payload's candidate when it has none. The read never ends the page read.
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
      const candidate: unknown = payload.candidate
      const key = Symbol.for('agent-qa.document-generation')
      const held = Object.getOwnPropertyDescriptor(document, key)
      const value: unknown = held?.value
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

  const TAGS: Record<string, string[]> = {
    button: ['BUTTON', 'INPUT', 'SUMMARY'], link: ['A', 'AREA'], textbox: ['INPUT', 'TEXTAREA'],
    searchbox: ['INPUT'], checkbox: ['INPUT'], radio: ['INPUT'], switch: ['INPUT'],
    slider: ['INPUT'], spinbutton: ['INPUT'], combobox: ['SELECT', 'INPUT'],
    listbox: ['SELECT', 'DATALIST'], option: ['OPTION'],
    heading: ['H1', 'H2', 'H3', 'H4', 'H5', 'H6'], listitem: ['LI'], row: ['TR'],
    cell: ['TD', 'TH'], gridcell: ['TD', 'TH'], columnheader: ['TH'], rowheader: ['TH'],
    iframe: ['IFRAME', 'FRAME'], dialog: ['DIALOG'], navigation: ['NAV'], article: ['ARTICLE'],
    region: ['SECTION'], progressbar: ['PROGRESS'], list: ['UL', 'OL', 'MENU'],
    table: ['TABLE'], img: ['IMG', 'SVG'], paragraph: ['P'],
    group: ['DETAILS', 'FIELDSET', 'OPTGROUP'], separator: ['HR'], document: ['HTML'],
  }
  const hasRole = (role: string, el: Element): boolean =>
    (el.getAttribute('role') ?? '').split(/\s+/).includes(role)
  // An element can give a role through its tag or its role attribute; a role with no tag
  // listed fits every element.
  const fits = (role: string, el: Element): boolean => {
    if (hasRole(role, el)) return true
    if (!Object.hasOwn(TAGS, role)) return true
    if (role === 'textbox' && el instanceof HTMLElement && el.isContentEditable) return true
    return TAGS[role].includes(el.tagName.toUpperCase())
  }

  // An input is told by its namespace and its local name: one made in another document and moved
  // into this one is no instance of this frame's classes.
  const isInput = (el: Element): el is HTMLInputElement =>
    el.namespaceURI === 'http://www.w3.org/1999/xhtml' && el.localName === 'input'
  const isSlot = (el: Element): el is HTMLSlotElement =>
    el.namespaceURI === 'http://www.w3.org/1999/xhtml' && el.localName === 'slot'

  // A field built from another element shows its value as its text, and rendered text never
  // holds an input's value. A native field and editable content are read as such.
  const customField = (el: Element): boolean => {
    const role = (el.getAttribute('role') ?? '').trim().split(/\s+/)[0]
    if (isInput(el) || el instanceof HTMLTextAreaElement) return false
    if (el instanceof HTMLSelectElement) return false
    if (el instanceof HTMLElement && el.isContentEditable) return false
    if (role === 'combobox' || role === 'textbox' || role === 'searchbox') return true
    return (role === 'spinbutton' || role === 'slider')
      && !el.hasAttribute('aria-valuenow')
      && !el.hasAttribute('aria-valuetext')
  }

  const busy = new Set<Element>()
  const holdsBusy = new Set<Element>()
  let busyRegions = 0
  const active = document.activeElement
  const read = (el: Element): FrameRecord => {
    const attr = (name: string): string | null => el.getAttribute(name)
    const r = el.getBoundingClientRect()
    const style = getComputedStyle(el)
    const hidden = style.visibility === 'hidden' || style.display === 'none'
    const disabled = ('disabled' in el && el.disabled === true)
      || el.hasAttribute('disabled')
      || attr('aria-disabled') === 'true'
    const input = isInput(el) ? el : null
    const inputType = input ? input.type : null
    const isRange = inputType === 'range'
    const isNumber = inputType === 'number'
    // A progress bar with no value attribute is indeterminate and has no value.
    const progress = el instanceof HTMLProgressElement ? el : null
    const progressValue = progress?.hasAttribute('value') ? String(progress.value) : null
    const autocomplete = (attr('autocomplete') ?? '').split(/\s+/).filter(Boolean)

    let value: string | undefined
    let selectedOptions: ReadOption[] | undefined
    let multiple: boolean | undefined
    if (input) {
      if (input.type !== 'checkbox' && input.type !== 'radio' && input.type !== 'file') {
        value = input.value
      }
    } else if (el instanceof HTMLTextAreaElement) {
      value = el.value
    } else if (el instanceof HTMLSelectElement) {
      selectedOptions = Array.from(el.selectedOptions, (o) => ({ label: o.label, value: o.value }))
      multiple = el.multiple
    } else if (
      el instanceof HTMLElement && el.isContentEditable && !el.parentElement?.isContentEditable
    ) {
      value = el.innerText
    } else if (attr('aria-valuenow') !== null) {
      value = attr('aria-valuenow') ?? undefined
    } else if (progressValue !== null) {
      value = progressValue
    } else if (customField(el)) {
      value = el instanceof HTMLElement ? el.innerText : el.textContent ?? ''
    }

    const record: FrameRecord = {
      tag: el.tagName.toLowerCase(),
      inputType,
      autocomplete,
      enabled: !disabled,
      focused: el === active,
      visible: r.width > 0 && r.height > 0 && !hidden,
      testId: attr('data-testid'),
      ariaLabel: attr('aria-label'),
      placeholder: attr('placeholder'),
      title: attr('title'),
      valuenow: attr('aria-valuenow')
        ?? (input && (isRange || isNumber) ? String(input.value) : null)
        ?? progressValue,
      valuemin: attr('aria-valuemin')
        ?? (input && isRange ? input.min || '0' : input && isNumber ? input.min || null : null)
        ?? (progress ? '0' : null),
      valuemax: attr('aria-valuemax')
        ?? (input && isRange ? input.max || '100' : input && isNumber ? input.max || null : null)
        ?? (progress ? String(progress.max) : null),
      ariaChecked: attr('aria-checked'),
      ariaPressed: attr('aria-pressed'),
      ariaExpanded: attr('aria-expanded'),
      ariaSelected: attr('aria-selected'),
    }
    if (value !== undefined) record.value = value
    if (selectedOptions !== undefined) record.selectedOptions = selectedOptions
    if (multiple !== undefined) record.multiple = multiple
    const valuetext = attr('aria-valuetext')
    if (valuetext !== null) record.valuetext = valuetext
    if (input && (input.type === 'checkbox' || input.type === 'radio')) {
      record.checked = input.checked
      record.indeterminate = input.indeterminate
    }
    if ((input || el instanceof HTMLTextAreaElement) && style.display === 'inline') {
      record.inline = true
    }
    if (el instanceof HTMLOptionElement) record.selected = el.selected
    if (el instanceof HTMLDetailsElement) record.open = el.open
    const parent = el.parentElement
    if (
      el.tagName === 'SUMMARY'
      && parent instanceof HTMLDetailsElement
      && Array.from(parent.children).find((child) => child.tagName === 'SUMMARY') === el
    ) {
      record.open = parent.open
    }
    // The two shapes the check before each action counts as an open modal dialog. Shown is that
    // check's rule, not the record's own `visible`.
    let nativeModal = false
    try {
      nativeModal = el.matches('dialog:modal')
    } catch {
      // A browser that does not know the selector has no native modal to report.
    }
    const explicitRole = attr('role')?.trim().split(/\s+/)[0]
    const role = explicitRole || (el.localName === 'dialog' ? 'dialog' : '')
    const shown = (): boolean => el.checkVisibility()
      && style.visibility === 'visible'
      && r.width > 0
      && r.height > 0
    if (
      nativeModal
      || (attr('aria-modal') === 'true' && (role === 'dialog' || role === 'alertdialog') && shown())
    ) {
      record.modal = true
    }
    const setSize = attr('aria-setsize')
    if (setSize !== null) record.setSize = setSize
    const rowCount = attr('aria-rowcount')
    if (rowCount !== null) record.rowCount = rowCount
    const colCount = attr('aria-colcount')
    if (colCount !== null) record.colCount = colCount
    if (busy.has(el)) record.busy = true
    if (holdsBusy.has(el)) record.holdsBusy = true
    if (TAGS.iframe.includes(el.tagName.toUpperCase())) {
      record.inset = {
        x: el.clientLeft + parseFloat(style.paddingLeft),
        y: el.clientTop + parseFloat(style.paddingTop),
      }
    }
    return record
  }

  // The order Playwright builds its tree in: light children that are not slotted, then the
  // shadow root's, a slot's assigned nodes in the slot's place, aria-owns targets last.
  const order: Element[] = []
  // The walk index just past each element's subtree.
  const ends: number[] = []
  const visited = new Set<Element>()
  const visit = (el: Element, insideBusy = false): void => {
    if (visited.has(el)) return
    visited.add(el)
    if (el.hasAttribute('data-agent-qa-internal')) return
    const at = order.length
    order.push(el)
    // The snapshot can omit a busy wrapper or all its children. Count it in the walk itself.
    const ownBusy = el.getAttribute('aria-busy') === 'true'
    if (ownBusy) busyRegions++
    const inBusy = insideBusy || ownBusy
    if (inBusy) busy.add(el)
    const beforeChildren = busyRegions
    const owned: Element[] = []
    const owns = el.getAttribute('aria-owns')
    if (owns !== null) {
      for (const id of owns.split(/\s+/)) {
        const target = id === '' ? null : el.ownerDocument.getElementById(id)
        if (target) owned.push(target)
      }
    }
    // Nothing here is told by a class of this frame: an element made in another document is no
    // instance of them, and neither is a slot the walk first reaches through one.
    const assigned = isSlot(el) ? el.assignedNodes() : []
    if (assigned.length > 0) {
      for (const child of assigned) {
        if (child.nodeType === Node.ELEMENT_NODE) visit(child as Element, inBusy)
      }
    } else {
      for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
        if (!child.assignedSlot) visit(child, inBusy)
      }
      if (el.shadowRoot) {
        const root = el.shadowRoot
        for (let child = root.firstElementChild; child; child = child.nextElementSibling) {
          visit(child, inBusy)
        }
      }
    }
    for (const target of owned) visit(target, inBusy)
    if (busyRegions > beforeChildren) holdsBusy.add(el)
    ends[at] = order.length
  }
  visit(payload.documentRoot === true
    ? document.documentElement
    : document.body ?? document.documentElement)

  const frame = { generation, elementCount: order.length, busyRegions }
  if (payload.handed === true) {
    const handed = args.length === 2 ? args[0] : undefined
    return { ...frame, records: [handed instanceof Element ? read(handed) : null] }
  }

  const boxes: (number[] | undefined)[] = []
  const boxAt = (q: number): number[] => {
    const known = boxes[q]
    if (known) return known
    const r = order[q].getBoundingClientRect()
    const box = [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]
    boxes[q] = box
    return box
  }
  const sameBox = (q: number, box: ReadFrameBox): boolean => {
    const at = boxAt(q)
    return at[0] === box.x && at[1] === box.y && at[2] === box.width && at[3] === box.height
  }

  const boxesEqual = (a: ReadFrameBox | null, b: ReadFrameBox): boolean =>
    a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

  // An element with display:none, or inside one, has the all-zero box and locates nothing. Content
  // of a closed details, content under content-visibility:hidden, which hidden="until-found" uses,
  // and an element with visibility:hidden or collapse keep a real box, where the next shown element
  // starts. Playwright leaves most of them out of its tree, but it keeps a text-only
  // display:contents button inside a closed details, with a ref and no box, since its text still
  // measures a rectangle; the walk mirrors that, and the lookup reads the button's own element.
  // Chromium lays a closed details' content out only once its geometry is asked for, so the first
  // rectangle read of it can be all zero and the next a real one. A candidate is therefore taken
  // only when Playwright's own test keeps it.
  const located = (box: ReadFrameBox | null): box is ReadFrameBox =>
    box !== null && (box.x !== 0 || box.y !== 0 || box.width !== 0 || box.height !== 0)

  const styles = new Map<Element, CSSStyleDeclaration>()
  const styleOf = (el: Element): CSSStyleDeclaration => {
    let style = styles.get(el)
    if (!style) {
      style = getComputedStyle(el)
      styles.set(el, style)
    }
    return style
  }
  const styleVisible = (el: Element): boolean =>
    el.checkVisibility() && styleOf(el).visibility === 'visible'
  const range = document.createRange()
  const textShown = (node: Node): boolean => {
    range.selectNode(node)
    const r = range.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }
  // A display:contents element has no box: it is kept by what its direct children are.
  const someChild = (el: Element, keeps: (child: Element) => boolean): boolean => {
    for (let child = el.firstChild; child; child = child.nextSibling) {
      if (child instanceof Element && keeps(child)) return true
      if (child.nodeType === Node.TEXT_NODE && textShown(child)) return true
    }
    return false
  }
  const underHidden = new Map<Element, boolean>()
  const inHiddenSubtree = (el: Element): boolean => {
    const known = underHidden.get(el)
    if (known !== undefined) return known
    let hidden = (el.parentElement?.shadowRoot != null && !el.assignedSlot)
      || styleOf(el).display === 'none'
      || el.getAttribute('aria-hidden')?.toLowerCase() === 'true'
    if (!hidden) {
      const parent = el.parentElement
        ?? (el.parentNode instanceof ShadowRoot ? el.parentNode.host : null)
      if (parent) hidden = inHiddenSubtree(parent)
    }
    underHidden.set(el, hidden)
    return hidden
  }
  const hiddenForAria = (el: Element): boolean => {
    if (['STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE'].includes(el.tagName.toUpperCase())) return true
    const slot = el.nodeName === 'SLOT'
    if (styleOf(el).display === 'contents' && !slot) {
      return !someChild(el, (child) => !hiddenForAria(child))
    }
    const optionInSelect = el.nodeName === 'OPTION' && el.closest('select') !== null
    if (!optionInSelect && !slot && !styleVisible(el)) return true
    return inHiddenSubtree(el)
  }
  const boxVisible = (el: Element): boolean => {
    if (styleOf(el).display === 'contents') return someChild(el, boxVisible)
    if (!styleVisible(el)) return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }
  // Playwright's ai-mode tree keeps an element not hidden for aria or visible by its box.
  const kept = (q: number): boolean => !hiddenForAria(order[q]) || boxVisible(order[q])

  // When the element fits only because no tag gives the role, an element inside it with its box
  // could be the node instead: Playwright leaves a wrapper out of its tree. One that carries the
  // role in its attribute is the node. Otherwise, while such elements outnumber the snapshot
  // nodes that follow with the same box, which one is the node cannot be told, and none is read.
  const settle = (q: number, i: number, role: string, box: ReadFrameBox): number => {
    if (Object.hasOwn(TAGS, role) || hasRole(role, order[q])) return q
    const inside: number[] = []
    for (let r = q + 1; r < ends[q]; r++) {
      if (sameBox(r, box) && fits(role, order[r]) && kept(r)) inside.push(r)
    }
    const explicit = inside.find((r) => hasRole(role, order[r]))
    if (explicit !== undefined) return explicit
    let following = 0
    while (boxesEqual(payload.nodes[i + following + 1]?.box ?? null, box)) following++
    return inside.length > following ? -1 : q
  }

  // A node takes the next element, at or after the last match, with its box and a fitting tag that
  // Playwright's tree keeps; a node whose box is all zero takes none.
  let pointer = 0
  const matched: (Element | null)[] = []
  payload.nodes.forEach((node, i) => {
    let found: Element | null = null
    const box = node.box
    if (located(box)) {
      for (let q = pointer; q < order.length; q++) {
        if (sameBox(q, box) && fits(node.role, order[q]) && kept(q)) {
          const at = settle(q, i, node.role, box)
          if (at >= 0) {
            found = order[at]
            pointer = at + 1
          }
          break
        }
      }
    }
    matched.push(found)
  })

  // A node with no box, a display:contents element, is the element around its first located
  // descendant's that is display:contents, fits its role and is kept by Playwright's tree, ancestry
  // read from the walk's own tree. Its own element is always among those, so more than one leaves
  // it to its own ref.
  const place = new Map<Element, number>()
  order.forEach((el, q) => place.set(el, q))
  payload.nodes.forEach((node, i) => {
    if (located(node.box) || node.descendant === undefined) return
    const inner = matched[node.descendant]
    const p = inner ? place.get(inner) : undefined
    if (p === undefined) return
    const around: number[] = []
    for (let q = 0; q < p; q++) {
      if (
        ends[q] > p
        && getComputedStyle(order[q]).display === 'contents'
        && fits(node.role, order[q])
        && kept(q)
      ) {
        around.push(q)
      }
    }
    if (around.length === 1) matched[i] = order[around[0]]
  })

  return { ...frame, records: matched.map((el) => (el === null ? null : read(el))) }
}
