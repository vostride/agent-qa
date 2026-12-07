export interface ReadFrameBox {
  x: number
  y: number
  width: number
  height: number
}

export interface ReadFrameNode {
  role: string
  box: ReadFrameBox | null
}

export interface ReadFramePayload {
  nodes: ReadFrameNode[]
}

export interface ReadOption {
  label: string
  value: string
}

export interface FrameRecord {
  tag: string
  inputType: string | null
  autocomplete: string[]
  rect: ReadFrameBox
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
  // A password field's value never leaves the page: only whether it holds one does.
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
}

// One record per payload node, in order, and null for a node the walk could not match.
// Self-contained, because Playwright sends its source into the frame. A locator's evaluate
// hands the element first, so the payload is always the last argument.
export function readFrame(...args: [ReadFramePayload] | [unknown, ReadFramePayload]) {
  const payload = args.length === 2 ? args[1] : args[0]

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
    group: ['DETAILS', 'FIELDSET', 'OPTGROUP'], separator: ['HR'],
  }
  // An element can give a role through its tag or its role attribute; a role with no tag
  // listed fits every element.
  const fits = (role: string, el: Element): boolean => {
    const explicit = (el.getAttribute('role') ?? '').split(/\s+/).filter(Boolean)
    if (explicit.includes(role)) return true
    if (!Object.hasOwn(TAGS, role)) return true
    if (role === 'textbox' && el instanceof HTMLElement && el.isContentEditable) return true
    return TAGS[role].includes(el.tagName.toUpperCase())
  }

  // The order Playwright builds its tree in: light children that are not slotted, then the
  // shadow root's, a slot's assigned nodes in the slot's place, aria-owns targets last.
  const order: Element[] = []
  const visited = new Set<Element>()
  const visit = (el: Element): void => {
    if (visited.has(el)) return
    visited.add(el)
    if (el.hasAttribute('data-agent-qa-internal')) return
    order.push(el)
    const owned: Element[] = []
    const owns = el.getAttribute('aria-owns')
    if (owns !== null) {
      for (const id of owns.split(/\s+/)) {
        const target = id === '' ? null : el.ownerDocument.getElementById(id)
        if (target) owned.push(target)
      }
    }
    const assigned = el instanceof HTMLSlotElement ? el.assignedNodes() : []
    if (assigned.length > 0) {
      for (const child of assigned) if (child instanceof Element) visit(child)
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
  }
  visit(document.body ?? document.documentElement)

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

  // A node takes the next element, at or after the last match, with its box and a fitting tag.
  let pointer = 0
  const matched: (Element | null)[] = []
  for (const node of payload.nodes) {
    let found: Element | null = null
    const box = node.box
    if (box !== null) {
      for (let q = pointer; q < order.length; q++) {
        if (sameBox(q, box) && fits(node.role, order[q])) {
          found = order[q]
          pointer = q + 1
          break
        }
      }
    }
    matched.push(found)
  }

  const active = document.activeElement
  const read = (el: Element): FrameRecord => {
    const attr = (name: string): string | null => el.getAttribute(name)
    const r = el.getBoundingClientRect()
    const style = getComputedStyle(el)
    const hidden = style.visibility === 'hidden' || style.display === 'none'
    const disabled = ('disabled' in el && el.disabled === true)
      || el.hasAttribute('disabled')
      || attr('aria-disabled') === 'true'
    const input = el instanceof HTMLInputElement ? el : null
    const inputType = input ? input.type : null
    const isRange = inputType === 'range'
    const isNumber = inputType === 'number'
    const autocomplete = (attr('autocomplete') ?? '').split(/\s+/).filter(Boolean)
    const tokens = autocomplete.map((token) => token.toLowerCase())
    const password = inputType === 'password'
      || tokens.includes('current-password')
      || tokens.includes('new-password')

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
    }

    const record: FrameRecord = {
      tag: el.tagName.toLowerCase(),
      inputType,
      autocomplete,
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      enabled: !disabled,
      focused: el === active,
      visible: r.width > 0 && r.height > 0 && !hidden,
      testId: attr('data-testid'),
      ariaLabel: attr('aria-label'),
      placeholder: attr('placeholder'),
      title: attr('title'),
      valuenow: attr('aria-valuenow')
        ?? (input && !password && (isRange || isNumber) ? String(input.value) : null),
      valuemin: attr('aria-valuemin')
        ?? (input && isRange ? input.min || '0' : input && isNumber ? input.min || null : null),
      valuemax: attr('aria-valuemax')
        ?? (input && isRange ? input.max || '100' : input && isNumber ? input.max || null : null),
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
    return record
  }

  return matched.map((el) => (el === null ? null : read(el)))
}
