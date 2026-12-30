// These helpers are evaluated in Chromium, including when scripts in the app are disabled.
export function atBox({ elements, box }: { elements: Element[], box?: string }) {
  let match = -1
  for (const [i, element] of elements.entries()) {
    const { x, y, width, height } = element.getBoundingClientRect()
    if ([x, y, width, height].map(Math.round).join() !== box) continue
    if (match !== -1) return -1
    match = i
  }
  return match
}

export function saveScroll(element: Element) {
  const positions: { node: Element, top: number, left: number }[] = []
  for (let node: Node | null = element; node; node = node instanceof ShadowRoot ? node.host : node.parentNode) {
    if (node instanceof Element && (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth)) {
      positions.push({ node, top: node.scrollTop, left: node.scrollLeft })
    }
  }
  return () => {
    for (const { node, top, left } of positions) node.scrollTo({ top, left, behavior: 'instant' })
  }
}

// Even on a pinned element, the last pointer move can change what row it acts on.
// Observe from before the final reading until the first actual input reaches the page.
export function guardBinding(element: Element, coveredBy: ReturnType<typeof obstruction>) {
  const entry = element.closest('li, tr, article, [role="listitem"], [role="row"], [role="article"], [role="treeitem"]') ?? element
  const heading = 'h1, h2, h3, h4, h5, h6, [role="heading"]'
  const root = element.getRootNode() as Document | ShadowRoot
  // A class can switch visible headings without touching either one. A label may live outside the row.
  const scope = [element, entry, ...document.querySelectorAll(heading)]
  if (root !== document) scope.push(...root.querySelectorAll(heading))
  function names() {
    return JSON.stringify(scope.map(node => [
      node.checkVisibility({ visibilityProperty: true }),
      node instanceof HTMLElement ? node.innerText : node.textContent,
      node.ariaLabelledByElements?.map(label => label.textContent),
    ]))
  }
  const original = names()
  let changed = false
  const { promise, resolve } = Promise.withResolvers<string | undefined>()
  function checkCover() {
    const cover = coveredBy()
    if (cover) {
      changed = true
      resolve(cover)
    }
  }
  function check(records: MutationRecord[]) {
    if (!records.length) return
    checkCover()
    if (names() !== original) changed = true
    for (const { target, addedNodes, removedNodes, attributeName } of records) {
      if (attributeName === 'style' || attributeName === 'class') continue
      const parent = target instanceof Element ? target : target.parentElement
      if (entry.contains(target) || target.contains(element) || parent?.closest(heading) ||
        [...addedNodes, ...removedNodes].some(node => node instanceof Element && (node.matches(heading) || node.querySelector(heading)))) {
        changed = true
      }
    }
  }
  const watcher = new MutationObserver(check)
  const options = { childList: true, subtree: true, characterData: true,
    attributeFilter: ['aria-label', 'aria-labelledby', 'aria-level', 'role', 'href', 'action', 'formaction', 'disabled', 'hidden',
      'style', 'class'] }
  watcher.observe(document, options)
  if (root !== document) watcher.observe(root, options)
  const events = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
  function stop() {
    resolve(undefined)
    watcher.disconnect()
    globalThis.removeEventListener('mousemove', checkCover)
    for (const event of events) globalThis.removeEventListener(event, guard, true)
  }
  function stale() {
    check(watcher.takeRecords())
    return changed
  }
  function guard(event: Event) {
    if (!event.isTrusted) return
    if (!stale()) return stop()
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  for (const event of events) globalThis.addEventListener(event, guard, true)
  globalThis.addEventListener('mousemove', checkCover)
  return { stale, stop, covered: promise }
}

export function obstruction(element: Element) {
  return function coveredBy() {
    for (const rect of element.getClientRects()) {
      const left = Math.max(rect.left, 0)
      const top = Math.max(rect.top, 0)
      const right = Math.min(rect.right, innerWidth)
      const bottom = Math.min(rect.bottom, innerHeight)
      if (left >= right || top >= bottom) continue
      const x = (left + right) / 2
      const y = (top + bottom) / 2
      let hit = document.elementFromPoint(x, y)
      while (hit?.shadowRoot) {
        const child = hit.shadowRoot.elementFromPoint(x, y)
        if (!child || child === hit) break
        hit = child
      }
      if (!hit) return
      for (let node: Node | null = hit; node; node = node instanceof ShadowRoot ? node.host : node.parentNode) {
        if (node === element) return
      }
      const name = hit.ariaLabel || (hit instanceof HTMLElement ? hit.innerText : '')
      const kind = hit.role || hit.localName
      return name.trim() ? kind + ' “' + name.trim().replaceAll(/\s+/g, ' ').slice(0, 100) + '”' : kind
    }
  }
}

export function optionFor(element: Element, option: string) {
  if (!(element instanceof HTMLSelectElement)) return { because: 'This control is not a list of options.' }
  const options = Array.from(element.options)
  const choices = options.filter(o => o.label === option || o.value === option)
  if (!choices.length) return { because: 'No option has the label or value “' + option + '”.', offered: options.flatMap(o => [o.label, o.value]) }
  if (choices.length !== 1) return { because: 'More than one option matches “' + option + '”.' }
  const choice = choices[0]!
  if (choice.matches(':disabled')) return { because: 'The option is disabled.' }
  if (choice.selected && element.selectedOptions.length === 1) return { because: 'That option is already selected.' }
  return { option: { label: choice.label, value: choice.value } }
}
