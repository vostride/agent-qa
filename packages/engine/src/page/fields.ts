// The native controls and selected options from agent-qa 0.3.16, packages/web/src/page/read-frame.ts.
// The accessibility tree collapses whitespace and doesn't distinguish an empty value from a missing one.
export function readFields(elements: Element[], privateFields: string) {
  function read(element: Element) {
    if (element.matches(privateFields)) return { private: true }
    if (element instanceof HTMLSelectElement) {
      const selected = Array.from(element.selectedOptions, option => ({ label: option.label, value: option.value }))
      return { value: element.multiple ? selected.map(option => option.label) : selected[0]?.label ?? '', selectedOptions: selected }
    }
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      if (element.type === 'file') return {}
      return { value: element.value }
    }
    const value = element.getAttribute('aria-valuetext') ?? element.getAttribute('aria-valuenow')
    if (value !== null) return { value }
    if (element instanceof HTMLProgressElement && element.hasAttribute('value')) return { value: String(element.value) }
    if (element instanceof HTMLElement && element.isContentEditable) return { value: element.innerText }
    return {}
  }
  return elements.map(element => {
    const { x, y, width, height } = element.getBoundingClientRect()
    const field = read(element)
    const input = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
    const text = input && typeof field.value === 'string'
      ? field.value.replaceAll(/[\u200b\u00ad]/g, '').trim().replaceAll(/\s+/g, ' ')
      : undefined
    return { box: [x, y, width, height].map(Math.round).join(), field, text }
  })
}

export const privateFields = 'input[type="password"], [autocomplete~="current-password" i], [autocomplete~="new-password" i], [autocomplete~="one-time-code" i]'

export function afterTyping(field: Element, privateFields: string) {
  // A length limit can cut the input short. Keep the password itself in the page.
  const length = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field.value.length : undefined
  const visible = field.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !field.matches(privateFields)
  return { visible, length }
}

export function pageDetails(privateInputs: Element[]) {
  // Use innerText except on the paths through shadow roots and their slots.
  const components: ShadowRoot[] = []
  const expand = new Set<Element>()
  function find(root: Document | ShadowRoot) {
    for (const element of root.querySelectorAll('*')) {
      if (!element.shadowRoot && !(root instanceof ShadowRoot && element instanceof HTMLSlotElement)) continue
      for (let parent: Element | null = element; parent && !expand.has(parent); parent = parent.parentElement) expand.add(parent)
      if (element.shadowRoot) {
        components.push(element.shadowRoot)
        find(element.shadowRoot)
      }
    }
  }
  find(document)
  const range = new Range()
  function textOf(node: Node): string {
    if (node instanceof Text) {
      const parent = node.assignedSlot ?? node.parentElement ?? (node.getRootNode() as ShadowRoot).host
      const style = getComputedStyle(parent)
      range.selectNode(node)
      if (style.visibility !== 'visible' || !range.getClientRects().length) return ''
      return style.whiteSpaceCollapse === 'preserve' ? node.data : node.data.replaceAll(/\s+/g, ' ')
    }
    if (!(node instanceof HTMLElement)) return ''
    const { display } = getComputedStyle(node)
    if (display !== 'contents' && !node.getClientRects().length) return ''
    if (node instanceof HTMLBRElement) return '\n'
    if (node instanceof HTMLSlotElement && expand.has(node)) return node.assignedNodes({ flatten: true }).map(textOf).join('')
    const text = expand.has(node) ? Array.from((node.shadowRoot ?? node).childNodes, textOf).join('') : node.innerText
    return display === 'contents' || display.startsWith('inline') ? text : '\n' + text + '\n'
  }
  const text = document.body ? textOf(document.body) : ''
  const things = 'input, textarea, button, select, img, svg, canvas, video, iframe, [contenteditable]'
  return {
    base: document.baseURI,
    privateRoles: privateInputs.flatMap(element => element.getAttribute('role')?.toLowerCase().split(/\s+/) ?? []),
    text,
    empty: !text.trim() && ![document, ...components].some(root => Array.from(root.querySelectorAll(things))
      .some(element => element.checkVisibility({ visibilityProperty: true }))),
  }
}
