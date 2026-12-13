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
  // The frame's names and its text strings, each once, to search for the values of its inputs of
  // type password.
  names?: string[]
  texts?: string[]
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
  password: boolean
  // A password field's record holds no value, only whether the field holds one.
  holdsValue?: boolean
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
}

interface FrameRead {
  records: (FrameRecord | null)[]
  // The frame's document: its `performance.timeOrigin`, or where that gives no finite number the
  // token agent-qa keeps on the document; compared for equality only.
  generation: number | null
  // For each handed string from which the search cut the value of one of the frame's inputs of type
  // password, its index in its list and what is left; absent when no string changed.
  cleaned?: { names: [number, string][]; texts: [number, string][] }
}

// One record per payload node, in order, and null for a node the walk could not match; with a
// payload that says so, the one record of the element a locator's evaluate hands it, and nothing
// searched. Beside the records, the generation of the document the call ran in, and, where the
// payload hands the frame's names and text strings, each of those from which the search cut the
// value of one of the frame's inputs of type password, with what is left. That answer holds no
// value where the search cuts one, no field and no count; the snapshot itself carries every field's
// value to the Node side. Self-contained, because Playwright sends its source into the frame. A
// locator's evaluate hands the element first, so the payload is always the last argument.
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
  // `fits` without the role attribute: one of the role's tags, or editable content for a textbox.
  const fitsWithoutAttribute = (role: string, el: Element): boolean =>
    (role === 'textbox' && el instanceof HTMLElement && el.isContentEditable)
    || TAGS[role].includes(el.tagName.toUpperCase())
  // Playwright's own list of the roles a role attribute can give (`validRoles` in the page script
  // of playwright-core), copied in its order, since this function holds everything it uses.
  const VALID_ROLES = [
    'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button', 'caption',
    'cell', 'checkbox', 'code', 'columnheader', 'combobox', 'complementary', 'contentinfo',
    'definition', 'deletion', 'dialog', 'directory', 'document', 'emphasis', 'feed', 'figure',
    'form', 'generic', 'grid', 'gridcell', 'group', 'heading', 'img', 'insertion', 'link', 'list',
    'listbox', 'listitem', 'log', 'main', 'mark', 'marquee', 'math', 'meter', 'menu', 'menubar',
    'menuitem', 'menuitemcheckbox', 'menuitemradio', 'navigation', 'none', 'note', 'option',
    'paragraph', 'presentation', 'progressbar', 'radio', 'radiogroup', 'region', 'row', 'rowgroup',
    'rowheader', 'scrollbar', 'search', 'searchbox', 'separator', 'slider', 'spinbutton', 'status',
    'strong', 'subscript', 'superscript', 'switch', 'tab', 'table', 'tablist', 'tabpanel', 'term',
    'textbox', 'time', 'timer', 'toolbar', 'tooltip', 'tree', 'treegrid', 'treeitem',
  ]
  // An element's first valid role token, read as Playwright reads an explicit role: the attribute
  // split on single spaces, each piece trimmed and compared with the list as written.
  const firstValidRole = (el: Element): string | null =>
    (el.getAttribute('role') || '').split(' ').map((token) => token.trim())
      .find((token) => VALID_ROLES.includes(token)) || null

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

  const passwordToken = (el: Element): boolean => {
    const tokens = (el.getAttribute('autocomplete') ?? '').toLowerCase().split(/\s+/)
    return tokens.includes('current-password') || tokens.includes('new-password')
  }
  // Input types that hold nothing typed.
  const UNTYPED = ['checkbox', 'radio', 'file', 'submit', 'button', 'reset', 'image']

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
    // A password token makes a password field only of an element that can hold a value: a host or
    // a wrapper that carries one holds page text, not what was typed, and an input that holds
    // nothing typed is no password field either, whatever else it carries.
    const untyped = input !== null && UNTYPED.includes(input.type)
    const canHoldValue = !untyped && (
      input !== null
      || el instanceof HTMLTextAreaElement
      || el instanceof HTMLSelectElement
      || (el instanceof HTMLElement && el.isContentEditable)
      || customField(el)
    )
    const password = inputType === 'password' || (passwordToken(el) && canHoldValue)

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
        ?? (input && !password && (isRange || isNumber) ? String(input.value) : null)
        ?? progressValue,
      valuemin: attr('aria-valuemin')
        ?? (input && isRange ? input.min || '0' : input && isNumber ? input.min || null : null)
        ?? (progress ? '0' : null),
      valuemax: attr('aria-valuemax')
        ?? (input && isRange ? input.max || '100' : input && isNumber ? input.max || null : null)
        ?? (progress ? String(progress.max) : null),
      password,
      ariaChecked: attr('aria-checked'),
      ariaPressed: attr('aria-pressed'),
      ariaExpanded: attr('aria-expanded'),
      ariaSelected: attr('aria-selected'),
    }
    if (password) {
      record.holdsValue = (value !== undefined && value.length > 0)
        || (selectedOptions !== undefined && selectedOptions.length > 0)
    } else {
      if (value !== undefined) record.value = value
      if (selectedOptions !== undefined) record.selectedOptions = selectedOptions
      if (multiple !== undefined) record.multiple = multiple
      const valuetext = attr('aria-valuetext')
      if (valuetext !== null) record.valuetext = valuetext
    }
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
    return record
  }

  const handed = args.length === 2 ? args[0] : undefined
  if (payload.handed === true) {
    return { records: [handed instanceof Element ? read(handed) : null], generation }
  }

  // The order Playwright builds its tree in: light children that are not slotted, then the
  // shadow root's, a slot's assigned nodes in the slot's place, aria-owns targets last.
  const order: Element[] = []
  // The walk index just past each element's subtree.
  const ends: number[] = []
  const visited = new Set<Element>()
  const visit = (el: Element): void => {
    if (visited.has(el)) return
    visited.add(el)
    if (el.hasAttribute('data-agent-qa-internal')) return
    const at = order.length
    order.push(el)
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
        if (child.nodeType === Node.ELEMENT_NODE) visit(child as Element)
      }
    } else {
      for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
        if (!child.assignedSlot) visit(child)
      }
      if (el.shadowRoot) {
        const root = el.shadowRoot
        for (let child = root.firstElementChild; child; child = child.nextElementSibling) {
          visit(child)
        }
      }
    }
    for (const target of owned) visit(target)
    ends[at] = order.length
  }
  visit(payload.documentRoot === true
    ? document.documentElement
    : document.body ?? document.documentElement)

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

  // Playwright leaves a wrapper out of its tree, so a candidate with the node's box can be a
  // wrapper around the node's element, an element inside it with that box. A candidate that
  // carries the role in its attribute is the node. One that fits only because no tag gives the
  // role yields to an element inside that carries the role in its attribute; failing that, while
  // the elements inside that fit outnumber the snapshot nodes directly after this one with the same
  // box, which one is the node cannot be told, and none is read. One whose tag gives the role
  // counts, of the elements inside with its box, one whose first valid role token is the role, and
  // one whose tag fits the role, or that is editable content where the role is textbox, and whose
  // first valid role token is absent, none or presentation. Playwright gives an element whose first
  // valid role token is any other role that role, so such an element is not counted. On the other
  // side it counts the later snapshot nodes of the role and box, wherever they stand. While the
  // counted elements outnumber those nodes, the wrapper is taken to have no node of its own, and it
  // yields to the first counted element whose first valid role token is the role. The nodes are
  // counted by role and box alone, so another element of the role laid exactly over a wrapper that
  // has no node, whose node comes later in the frame, counts as the wrapper's own: the wrapper
  // keeps the record, and the node of the element inside it gets the wrapper's. An element counted
  // by its tag that has no node, such as a cell of a presentation table, or one with the none or
  // the presentation role that Playwright gives no node, counts as one that has: a wrapper that has
  // a node and holds such an element and the one that carries the role gives its node the record of
  // the one that carries the role, whose own node gets none. The list of valid roles is a copy of
  // Playwright's and can fall behind it when Playwright adds a role: an element whose first token
  // is such a role is then read as if it did not carry that token, by a later valid token or by its
  // tag. Not for an image: Playwright also leaves out an image with no name, so there the count
  // cannot tell which one has no node, and the candidate is the node.
  const settle = (q: number, i: number, role: string, box: ReadFrameBox): number => {
    if (hasRole(role, order[q])) return q
    const inside: number[] = []
    for (let r = q + 1; r < ends[q]; r++) {
      if (sameBox(r, box) && fits(role, order[r]) && kept(r)) inside.push(r)
    }
    const explicit = inside.find((r) => hasRole(role, order[r]))
    if (Object.hasOwn(TAGS, role)) {
      const counted = inside.filter((r) => {
        const given = firstValidRole(order[r])
        return given === role
          || ((given === null || given === 'none' || given === 'presentation')
            && fitsWithoutAttribute(role, order[r]))
      })
      const carries = counted.find((r) => firstValidRole(order[r]) === role)
      if (carries === undefined || role === 'img') return q
      let later = 0
      for (let n = i + 1; n < payload.nodes.length && later < counted.length; n++) {
        if (payload.nodes[n].role === role && boxesEqual(payload.nodes[n].box, box)) later++
      }
      return counted.length > later ? carries : q
    }
    let following = 0
    while (boxesEqual(payload.nodes[i + following + 1]?.box ?? null, box)) following++
    if (explicit !== undefined) return explicit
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

  const records = matched.map((el) => (el === null ? null : read(el)))
  const names = payload.names ?? []
  const texts = payload.texts ?? []
  if (names.length === 0 && texts.length === 0) return { records, generation }

  // Each value an input of type password of the frame holds or carries in its value attribute,
  // normalised as Playwright normalises a string, and whether it is cut wherever it occurs: the
  // value of a field whose display computes inline, around which Playwright puts no space, and of
  // a field whose own text Playwright can print as more than its value, one with content before or
  // after it, one that carries aria-owns or one that holds a child node, whatever the node is. The
  // inputs are collected from the document element down, open shadow roots included and agent-qa's
  // own elements left out, so one a script put outside a child frame's body is found too, where the
  // walk starts at the body. A text input or a textarea that is a password field by a password
  // token alone keeps its own value withheld and is not looked for: pages also put the token on
  // ordinary fields to turn a browser's autofill off, and the words typed into those are the page's
  // own.
  const normal = (text: string): string =>
    text.replace(/[\u200b\u00ad]/g, '').trim().replace(/\s+/g, ' ')
  // As in Playwright's own test, an empty content string is no content.
  const hasContent = (el: Element, pseudo: string): boolean => {
    const content = getComputedStyle(el, pseudo).content
    return content !== '' && content !== 'none' && content !== 'normal' && content !== '""'
  }
  const fields: HTMLInputElement[] = []
  const collect = (el: Element): void => {
    if (el.hasAttribute('data-agent-qa-internal')) return
    if (isInput(el) && el.type === 'password') fields.push(el)
    for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
      collect(child)
    }
    const root = el.shadowRoot
    if (root) {
      for (let child = root.firstElementChild; child; child = child.nextElementSibling) {
        collect(child)
      }
    }
  }
  collect(document.documentElement)
  const joined = new Map<string, boolean>()
  for (const el of fields) {
    const tight = styleOf(el).display === 'inline'
      || hasContent(el, '::before')
      || hasContent(el, '::after')
      || el.hasAttribute('aria-owns')
      || el.firstChild !== null
    for (const held of [el.value, el.getAttribute('value') ?? '']) {
      const value = normal(held)
      if (value !== '') joined.set(value, joined.get(value) === true || tight)
    }
  }
  if (joined.size === 0) return { records, generation }
  const values = [...joined].sort(([a], [b]) => b.length - a.length)

  // A field's value reaches a text as the whole of the field's own text, or before what it owns,
  // its content before or after it, or, under a role other than textbox, a text node it holds:
  // Playwright prints such a field's own text as its value followed by the rest, with a space
  // between where the field's display is not inline, which equals no value. So a text equal to a
  // value is withheld whole, and the value of such a field is cut wherever it occurs. A value
  // reaches a name with a space or the string's edge on each side, so a name loses it only there
  // and keeps a longer word that holds it, which spares the page's own words. Playwright puts no
  // space around the value of a field whose display computes inline, so that value is cut wherever
  // it occurs too. The longest value goes first, so a shorter one inside it leaves no fragment of
  // it, and the cuts repeat until none applies.
  const cutWords = (text: string, value: string): string => {
    let kept = ''
    let from = 0
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
      const end = at + value.length
      const word = (at === 0 || text[at - 1] === ' ') && (end === text.length || text[end] === ' ')
      if (at >= from && word) {
        kept += text.slice(from, at)
        from = end
      }
    }
    return kept + text.slice(from)
  }
  const clean = (text: string, name: boolean): string | undefined => {
    let shown = text
    let cut = false
    let again = true
    while (again) {
      again = false
      for (const [value, tight] of values) {
        let next = shown
        if (tight) next = shown.split(value).join('')
        else if (name) next = cutWords(shown, value)
        else if (shown === value) next = ''
        if (next !== shown) {
          shown = normal(next)
          cut = true
          again = true
        }
      }
    }
    return cut ? shown : undefined
  }
  const changed = (list: string[], name: boolean): [number, string][] => {
    const pairs: [number, string][] = []
    list.forEach((text, i) => {
      const shown = clean(text, name)
      if (shown !== undefined) pairs.push([i, shown])
    })
    return pairs
  }
  const cleaned = { names: changed(names, true), texts: changed(texts, false) }
  if (cleaned.names.length === 0 && cleaned.texts.length === 0) return { records, generation }
  return { records, generation, cleaned }
}
